import { readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Read-only probe for Antigravity native conversation archive markers
 * (`~/.gemini/antigravity/annotations/<uuid>.pbtxt`).
 *
 * Strictly fail-closed and read-only:
 * - Never writes, mutates, or logs annotation paths/contents.
 * - Accepts only canonical 36-char UUIDs to prevent path traversal.
 * - Caps single-file reads at 64 KiB and rejects truncated/invalid UTF-8/pbtxt.
 * - Defaults to disabled under NODE_ENV === "test" unless explicitly directed.
 */

const ANTIGRAVITY_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ARCHIVED_TRUE_RE = /\barchived\s*:\s*true\b/i;
const ARCHIVED_FALSE_RE = /\barchived\s*:\s*false\b/i;
const MAX_PBTXT_BYTES = 64 * 1024;
const DISABLED_DIR_VALUES = new Set(["0", "off", "false", "none"]);
const UTF8_FATAL = new TextDecoder("utf-8", { fatal: true });

export interface AntigravityArchivedLookup {
    isArchived(sessionId: string | null | undefined): boolean;
}

const NOOP_LOOKUP: AntigravityArchivedLookup = {
    isArchived: () => false,
};

function resolveAntigravityAnnotationsDir(
    explicitDir?: string,
    env: NodeJS.ProcessEnv = process.env,
): string | null {
    if (typeof explicitDir === "string") {
        const trimmed = explicitDir.trim();
        if (trimmed.length > 0) return trimmed;
    }
    const envRaw = env.BILI_ANTIGRAVITY_ANNOTATIONS_DIR;
    if (typeof envRaw === "string") {
        const trimmed = envRaw.trim();
        if (trimmed.length > 0) {
            return DISABLED_DIR_VALUES.has(trimmed.toLowerCase()) ? null : trimmed;
        }
    }
    if (env.NODE_ENV === "test") return null;
    const home = os.homedir();
    return home ? path.join(home, ".gemini", "antigravity", "annotations") : null;
}

/** Extract top-level pbtxt tokens outside string literals, comments, and nested
 *  message blocks so quoted titles mentioning "archived:true" cannot false-match.
 *  Returns null on unterminated strings or unbalanced message delimiters. */
function extractTopLevelPbtxt(text: string): string | null {
    const stack: string[] = [];
    let out = "";
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (ch === "\"" || ch === "'") {
            const quote = ch;
            let closed = false;
            for (i++; i < text.length; i++) {
                const c = text[i];
                if (c === "\\") {
                    i++;
                    if (i >= text.length) return null;
                    continue;
                }
                if (c === "\n" || c === "\r") return null;
                if (c === quote) {
                    closed = true;
                    break;
                }
            }
            if (!closed) return null;
            if (stack.length === 0) out += " ";
            continue;
        }
        if (ch === "#") {
            while (i < text.length && text[i] !== "\n") i++;
            if (stack.length === 0) out += " ";
            continue;
        }
        if (ch === "{" || ch === "<") {
            if (stack.length === 0) out += " ";
            stack.push(ch === "{" ? "}" : ">");
            continue;
        }
        if (ch === "}" || ch === ">") {
            if (stack.length === 0 || stack[stack.length - 1] !== ch) return null;
            stack.pop();
            if (stack.length === 0) out += " ";
            continue;
        }
        if (stack.length === 0) out += ch;
    }
    return stack.length === 0 ? out : null;
}

function isPbtxtArchived(text: string): boolean {
    const topLevel = extractTopLevelPbtxt(text);
    if (topLevel === null) return false;
    if (ARCHIVED_FALSE_RE.test(topLevel)) return false;
    return ARCHIVED_TRUE_RE.test(topLevel);
}

function probeAnnotationFile(filePath: string): { found: boolean; archived: boolean } {
    let st;
    try {
        st = statSync(filePath);
    } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        return { found: code !== "ENOENT", archived: false };
    }
    if (!st.isFile() || st.size <= 0 || st.size > MAX_PBTXT_BYTES) {
        return { found: true, archived: false };
    }
    try {
        const buf = readFileSync(filePath);
        if (buf.length <= 0 || buf.length > MAX_PBTXT_BYTES) {
            return { found: true, archived: false };
        }
        const text = UTF8_FATAL.decode(buf);
        return { found: true, archived: isPbtxtArchived(text) };
    } catch {
        return { found: true, archived: false };
    }
}

export function createAntigravityArchivedLookup(opts?: {
    annotationsDir?: string;
    enabled?: boolean;
    env?: NodeJS.ProcessEnv;
}): AntigravityArchivedLookup {
    if (opts?.enabled === false) return NOOP_LOOKUP;
    const dir = resolveAntigravityAnnotationsDir(opts?.annotationsDir, opts?.env);
    if (!dir) return NOOP_LOOKUP;
    try {
        if (!statSync(dir).isDirectory()) return NOOP_LOOKUP;
    } catch {
        return NOOP_LOOKUP;
    }
    const cache = new Map<string, boolean>();
    return {
        isArchived(sessionId: string | null | undefined): boolean {
            if (!sessionId || !ANTIGRAVITY_UUID_RE.test(sessionId)) return false;
            const key = sessionId.toLowerCase();
            const cached = cache.get(key);
            if (cached !== undefined) return cached;
            const primary = probeAnnotationFile(path.join(dir, `${sessionId}.pbtxt`));
            let archived = primary.archived;
            if (!primary.found && key !== sessionId) {
                archived = probeAnnotationFile(path.join(dir, `${key}.pbtxt`)).archived;
            }
            cache.set(key, archived);
            return archived;
        },
    };
}
