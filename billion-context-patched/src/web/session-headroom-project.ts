import os from "node:os";
import path from "node:path";
import {
    estimateGeminiLongContextObservation,
    isGeminiLongContextModel,
    type GeminiLongContextAggregate,
    type GeminiLongContextTierObservation,
} from "../billing.js";
import { redactForPublish } from "../log-mask.js";
import { redactSecretsInText } from "../secret-redact.js";

/** Antigravity native checkpoint / hard-compaction cliff thresholds (decimal tokens),
 *  matching bili-antigravity.json & tests/antigravity-checkpoint-and-limits.test.ts:
 *  - Gemini 4 (gemini-4-*, gemini-pro-orchestrator-neon) & provider default: 512,000
 *  - Vertex Claude (claude-*): 840,000 */
const ANTIGRAVITY_GEMINI4_CLIFF_TOKENS = 512_000;
const ANTIGRAVITY_CLAUDE_CLIFF_TOKENS = 840_000;
const HIGH_TIER_WINDOW_FLOOR = 800_000;
const WARN_PCT = 75;
const CRITICAL_PCT = 90;

type NativeHeadroomLevel = "ok" | "warn" | "critical";
type NativeHeadroomTier = "512k" | "840k";

export interface NativeHeadroom {
    currentTokens: number;
    cliffTokens: number;
    remainingTokens: number;
    overflowTokens: number;
    utilizationPct: number;
    level: NativeHeadroomLevel;
    tier: NativeHeadroomTier;
    longContextTier?: GeminiLongContextTierObservation;
}

interface NativeHeadroomInput {
    currentTokens: number;
    model?: string;
    contextWindow?: number;
    ledgerLines?: ReadonlyArray<{ input?: number; cached?: number; model?: string }>;
    longContextAggregate?: GeminiLongContextAggregate;
    price?: { input: number; cacheRead: number };
}

function resolveNativeCliff(model?: string, contextWindow?: number): { cliffTokens: number; tier: NativeHeadroomTier } {
    const m = typeof model === "string" ? model.trim().toLowerCase() : "";
    if (m) {
        if (/(?:^|[/:_-])claude(?:$|[-_/.])/i.test(m) || m.startsWith("claude")) {
            return { cliffTokens: ANTIGRAVITY_CLAUDE_CLIFF_TOKENS, tier: "840k" };
        }
        if (isGeminiLongContextModel(m)) {
            return { cliffTokens: ANTIGRAVITY_GEMINI4_CLIFF_TOKENS, tier: "512k" };
        }
    }
    if (typeof contextWindow === "number" && Number.isFinite(contextWindow) && contextWindow >= HIGH_TIER_WINDOW_FLOOR) {
        return { cliffTokens: ANTIGRAVITY_CLAUDE_CLIFF_TOKENS, tier: "840k" };
    }
    return { cliffTokens: ANTIGRAVITY_GEMINI4_CLIFF_TOKENS, tier: "512k" };
}

export function computeNativeHeadroom(input: NativeHeadroomInput): NativeHeadroom {
    const rawTokens = typeof input.currentTokens === "number" && Number.isFinite(input.currentTokens)
        ? Math.max(0, Math.round(input.currentTokens))
        : 0;
    const { cliffTokens, tier } = resolveNativeCliff(input.model, input.contextWindow);
    const remainingTokens = Math.max(0, cliffTokens - rawTokens);
    const overflowTokens = Math.max(0, rawTokens - cliffTokens);

    // Use exact integer cross-multiplication so boundary thresholds (75% / 90%) never drift from IEEE-754 rounding.
    let level: NativeHeadroomLevel = "ok";
    if (rawTokens * 100 >= cliffTokens * CRITICAL_PCT) level = "critical";
    else if (rawTokens * 100 >= cliffTokens * WARN_PCT) level = "warn";

    let utilizationPct = rawTokens === 0 ? 0 : Math.round((rawTokens / cliffTokens) * 1000) / 10;
    // Keep displayed percentage consistent with severity badge (never display "75.0%" with "ok" or "90.0%" with "warn").
    if (level === "ok" && utilizationPct >= WARN_PCT) utilizationPct = WARN_PCT - 0.1;
    if (level === "warn" && utilizationPct >= CRITICAL_PCT) utilizationPct = CRITICAL_PCT - 0.1;

    const longContextTier = tier === "512k" && isGeminiLongContextModel(input.model)
        ? estimateGeminiLongContextObservation({
              currentTokens: rawTokens,
              model: input.model,
              ledgerLines: input.ledgerLines,
              aggregate: input.longContextAggregate,
              price: input.price,
          })
        : undefined;

    return {
        currentTokens: rawTokens,
        cliffTokens,
        remainingTokens,
        overflowTokens,
        utilizationPct,
        level,
        tier,
        ...(longContextTier ? { longContextTier } : {}),
    };
}

// ---------------------------------------------------------------------------
// Redacted project short-name extraction (RED LINE #3: zero PII / usernames /
// drive letters / full local paths / secrets in API payloads or DOM).
// ---------------------------------------------------------------------------

const MAX_PROJECT_NAME_LEN = 64;

const EXPLICIT_PATH_KEYS = [
    "workspaceRoot",
    "workspacePath",
    "workspaceDir",
    "workspace",
    "projectPath",
    "projectDir",
    "cwd",
    "workingDirectory",
    "repoPath",
    "rootDir",
] as const;

const EXPLICIT_ARRAY_PATH_KEYS = ["activeWorkspaces", "workspaces"] as const;

const EXPLICIT_NAME_KEYS = ["projectName", "project", "repoName", "repo"] as const;

const USER_HOME_CONTAINERS = new Set([
    "desktop",
    "documents",
    "downloads",
    "my documents",
    "onedrive",
    "dropbox",
    "icloud",
    "icloud drive",
    "projects",
    "project",
    "work",
    "workspace",
    "workspaces",
    "code",
    "dev",
    "repos",
    "repo",
    "src",
    "source",
    "github",
    "git",
    "gitlab",
    "personal",
    "local",
    "roaming",
    "public",
    "pictures",
    "videos",
    "music",
]);

const GENERIC_ROOT_CONTAINERS = new Set([
    "projects",
    "project",
    "work",
    "workspace",
    "workspaces",
    "code",
    "dev",
    "repos",
    "repo",
    "github",
    "git",
    "gitlab",
    "src",
    "source",
    "data",
    "apps",
    "packages",
]);

const SYSTEM_ROOT_DIRS = new Set([
    "windows",
    "program files",
    "program files (x86)",
    "programdata",
    "system32",
    "syswow64",
    "perflogs",
    "recovery",
    "$recycle.bin",
    "appdata",
    "etc",
    "var",
    "usr",
    "bin",
    "sbin",
    "lib",
    "lib64",
    "proc",
    "sys",
    "dev",
    "tmp",
    "temp",
    "private",
    "library",
    "system",
    "applications",
    "root",
    "opt",
    "boot",
    "run",
    "mnt",
    "media",
]);

const DISALLOWED_SHORT_NAMES = new Set([
    ...USER_HOME_CONTAINERS,
    ...GENERIC_ROOT_CONTAINERS,
    ...SYSTEM_ROOT_DIRS,
    "users",
    "user",
    "home",
    "administrator",
    "admin",
    "default",
    "all users",
    "guest",
]);

const KNOWN_FILE_EXT_RE = /\.(?:[cm]?[jt]sx?|json|jsonl|md|txt|log|ya?ml|toml|ini|cfg|conf|env|py|rs|go|java|kt|cs|cpp|cc|cxx|c|h|hpp|rb|php|sh|bash|zsh|ps1|psm1|psd1|bat|cmd|html?|css|scss|less|svg|png|jpe?g|gif|webp|ico|pdf|sql|db|sqlite3?|lock|xml|csv|tsv|exe|dll|so|dylib|wasm|zip|tar|gz|7z|map|d\.ts)$/i;
const KNOWN_EXTENSIONLESS_FILES = new Set(["dockerfile", "makefile", "rakefile", "gemfile", "procfile", "license", "readme", "changelog", "agents", "claude"]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PURE_HEX_RE = /^[0-9a-f]{16,}$/i;
const IPV4_RE = /\b(?:\d{1,3}\.){3}\d{1,3}\b/;
const SECRET_HINT_RE = /(?:^|[^a-z0-9])(?:sk-[a-z0-9]|gh[pousr]_|github_pat_|glpat-|akia[0-9a-z]|asia[0-9a-z]|aiza[0-9a-z]|xox[baprs]-|eyj[a-z0-9_-]{8,}|bearer\s+|basic\s+|-----begin\b)/i;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/g;

// Free-text path extractors (stop before whitespace, quotes, brackets, or CJK punctuation).
const FILE_URI_RE = /file:\/\/\/([A-Za-z]:\/[^\s"'<>()[\]{}，。；：、！？（）【】《》]+|\/[^\s"'<>()[\]{}，。；：、！？（）【】《》]+)/gi;
const WSL_UNC_RE = /\\\\wsl(?:\$|\.localhost)\\[^\\/\s"'<>]+\\[^\s"'<>()[\]{}，。；：、！？（）【】《》]+/gi;
const WIN_DRIVE_RE = /(?<![A-Za-z0-9_])[A-Za-z]:[\\/][^\s"'<>|*?\t()[\]{}，。；：、！？（）【】《》]+/g;
const WSL_MNT_RE = /(?<![A-Za-z0-9_])\/mnt\/[A-Za-z]\/[^\s"'<>()[\]{}，。；：、！？（）【】《》]+/g;
const POSIX_HOME_RE = /(?<![A-Za-z0-9_])\/(?:Users|home|workspace|workspaces|projects|repos|work|dev|code)\/[^\s"'<>()[\]{}，。；：、！？（）【】《》]+/g;
// Free-text Git Bash / MSYS2 paths require a known Windows/dev root container so
// HTTP/API routes like "/v/api/users" or "/r/sessions" are never misread as projects.
const MSYS_DRIVE_RE = /(?<![A-Za-z0-9_.:/])\/[A-Za-z]\/(?:Users|home|workspace|workspaces|projects|repos|work|dev|code)\/[^\s"'<>()[\]{}，。；：、！？（）【】《》]+/gi;

function normalizeSegments(rawSegments: string[]): string[] {
    const stack: string[] = [];
    for (const seg of rawSegments) {
        const cleaned = seg.replace(CONTROL_CHARS_RE, "").trim();
        if (!cleaned || cleaned === ".") continue;
        if (cleaned === "..") {
            if (stack.length > 0) stack.pop();
            continue;
        }
        stack.push(cleaned);
    }
    return stack;
}

function collectUsernamesFromText(text: string, out: Set<string>): void {
    // Capture Windows/POSIX/Git-Bash/WSL user segments so no username can ever survive into a project short name.
    const re = /(?:[A-Za-z]:[\\/]|\/mnt\/[A-Za-z]\/|mnt[\\/][A-Za-z][\\/]|\/[A-Za-z]\/|\\\\wsl(?:\$|\.localhost)\\[^\\/]+\\|^|[\s("'[/\\])(?:Users|home)[\\/]([^\\/\s"'<>()[\]{}，。；：、！？]+)/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
        const u = m[1]?.trim().toLowerCase();
        if (u && u.length > 0 && u !== "." && u !== "..") out.add(u);
    }
}

function containsSensitiveOrRedacted(value: string): boolean {
    if (!value) return true;
    if (SECRET_HINT_RE.test(value)) return true;
    if (IPV4_RE.test(value)) return true;
    if (value.includes("@") || value.includes("://")) return true;
    const sec = redactSecretsInText(value);
    if (sec.changed || sec.redactedCount > 0 || sec.text.includes("[REDACTED")) return true;
    const pub = redactForPublish(value);
    if (pub !== value || pub.includes("<path>") || pub.includes("<ip>") || pub.includes("<email>") || pub.includes("[REDACTED")) {
        return true;
    }
    return false;
}

function sanitizeShortName(candidate: string, blockedUsers: Set<string>): string | undefined {
    const cleaned = candidate.replace(CONTROL_CHARS_RE, "").trim().replace(/[.,;:!?]+$/, "");
    if (!cleaned || cleaned.length > MAX_PROJECT_NAME_LEN) return undefined;
    if (cleaned.startsWith(".") || /[\\/:<>|?*]/.test(cleaned) || cleaned.includes("..")) {
        return undefined;
    }
    const lower = cleaned.toLowerCase();
    if (blockedUsers.has(lower) || DISALLOWED_SHORT_NAMES.has(lower)) return undefined;
    if (UUID_RE.test(cleaned) || PURE_HEX_RE.test(cleaned)) return undefined;
    if (containsSensitiveOrRedacted(cleaned)) return undefined;
    return cleaned;
}

function isLikelyFileName(segment: string): boolean {
    if (KNOWN_FILE_EXT_RE.test(segment)) return true;
    if (KNOWN_EXTENSIONLESS_FILES.has(segment.toLowerCase())) return true;
    return false;
}

function extractFromSinglePath(rawPath: string, blockedUsers: Set<string>): string | undefined {
    let p = rawPath.replace(CONTROL_CHARS_RE, "").trim();
    if (!p) return undefined;

    // Decode file:/// URI prefix safely.
    if (/^file:\/\//i.test(p)) {
        p = p.replace(/^file:\/\//i, "");
        try { p = decodeURIComponent(p); } catch { /* keep raw if malformed escape */ }
        if (/^\/[A-Za-z]:\//.test(p)) p = p.slice(1);
    }

    // Fail-closed if the raw path itself embeds secrets (tokens, keys, bearer JWTs).
    const secCheck = redactSecretsInText(p);
    if (secCheck.changed || secCheck.redactedCount > 0 || SECRET_HINT_RE.test(p)) return undefined;

    // Reject non-WSL UNC network shares (\\192.168.1.5\share, \\corp-host\users\...) to prevent host/IP/user leaks.
    let hadWslUnc = false;
    if (/^\\\\/.test(p)) {
        const wslMatch = /^\\\\wsl(?:\$|\.localhost)\\[^\\/]+\\(.+)$/i.exec(p);
        if (!wslMatch) return undefined;
        p = wslMatch[1] ?? "";
        hadWslUnc = true;
    }

    // Strip WSL /mnt/<drive>/ (including post-WSL UNC mnt\<drive>\) and Cygwin /cygdrive/<drive>/ prefixes.
    p = p.replace(/^[/\\]?(?:mnt|cygdrive)[/\\][A-Za-z](?:[/\\]|$)/i, "/");
    // Strip Git Bash / MSYS2 drive prefix (/c/..., /d/...) when not inside a WSL UNC distro root.
    if (!hadWslUnc) p = p.replace(/^\/[A-Za-z](?:\/|$)/, "/");
    // Strip Windows drive letter (e.g. C:\ or D:/).
    p = p.replace(/^[A-Za-z]:/, "");

    const rawSegs = p.split(/[\\/]+/);
    // Fail closed on explicit parent-directory traversal segments.
    if (rawSegs.some((seg) => seg.trim() === "..")) return undefined;
    const segs = normalizeSegments(rawSegs);
    if (segs.length === 0) return undefined;

    let idx = 0;
    const firstLower = segs[0]!.toLowerCase();

    // Strip Users/<username> or home/<username> (never allow <username> to leak).
    if (firstLower === "users" || firstLower === "home") {
        if (segs.length < 2) return undefined;
        blockedUsers.add(segs[1]!.toLowerCase());
        idx = 2;
        if (idx >= segs.length) return undefined;

        // Antigravity worktree layout: Users/<user>/.gemini/antigravity/worktrees/<uuid>/<worktree-name>/...
        if (
            segs[idx]!.toLowerCase() === ".gemini"
            && segs[idx + 1]?.toLowerCase() === "antigravity"
            && segs[idx + 2]?.toLowerCase() === "worktrees"
        ) {
            idx += 3;
            if (idx < segs.length && (UUID_RE.test(segs[idx]!) || PURE_HEX_RE.test(segs[idx]!))) idx += 1;
            if (idx >= segs.length) return undefined;
        } else {
            if (segs[idx]!.startsWith(".") || segs[idx]!.toLowerCase() === "appdata") return undefined;
            // Peel up to 3 generic user container folders (e.g. OneDrive\Documents\Projects or source\repos).
            let peeled = 0;
            while (idx < segs.length && peeled < 3 && USER_HOME_CONTAINERS.has(segs[idx]!.toLowerCase())) {
                idx += 1;
                peeled += 1;
            }
            if (idx >= segs.length) return undefined;
        }
    } else if (SYSTEM_ROOT_DIRS.has(firstLower)) {
        return undefined;
    } else {
        // Non-home drive or mount root (e.g. D:\work\my-app or /workspace/my-app): peel generic containers if followed by a project dir.
        let peeled = 0;
        while (idx < segs.length - 1 && peeled < 2 && GENERIC_ROOT_CONTAINERS.has(segs[idx]!.toLowerCase())) {
            idx += 1;
            peeled += 1;
        }
    }

    const remaining = segs.slice(idx);
    if (remaining.length === 0) return undefined;
    // Drop trailing filename so "C:\Users\alice\Desktop\notes.txt" never treats notes.txt as a project.
    if (isLikelyFileName(remaining[remaining.length - 1]!)) {
        remaining.pop();
    }
    if (remaining.length === 0) return undefined;

    return sanitizeShortName(remaining[0]!, blockedUsers);
}

function extractPathCandidatesFromText(text: string): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    const push = (m: string) => {
        const trimmed = m.replace(/[.,;:!?'"`]+$/, "");
        if (trimmed && !seen.has(trimmed)) {
            seen.add(trimmed);
            out.push(trimmed);
        }
    };
    for (const re of [FILE_URI_RE, WSL_UNC_RE, WIN_DRIVE_RE, WSL_MNT_RE, POSIX_HOME_RE, MSYS_DRIVE_RE]) {
        re.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = re.exec(text)) !== null) {
            push(match[0]);
            if (out.length >= 8) return out;
        }
    }
    return out;
}

interface ProjectNameSource {
    metadata?: Record<string, unknown>;
    hostTitle?: string;
    title?: string;
    label?: string;
    firstBlockHint?: string;
}

function collectRuntimeUsernames(out: Set<string>): void {
    const addUser = (raw: string | undefined) => {
        if (typeof raw !== "string") return;
        const trimmed = raw.trim().toLowerCase();
        if (trimmed.length >= 2 && trimmed !== "." && trimmed !== "..") {
            out.add(trimmed);
        }
    };
    const addPathLeaf = (rawPath: string | undefined) => {
        if (typeof rawPath !== "string" || !rawPath.trim()) return;
        const stripped = rawPath.trim().replace(/[/\\]+$/, "");
        if (!stripped) return;
        addUser(path.basename(stripped));
    };
    try {
        addUser(os.userInfo().username);
    } catch { /* container / restricted passwd lookup */ }
    try {
        addPathLeaf(os.homedir());
    } catch { /* ignore */ }
    addUser(process.env.USERNAME);
    addUser(process.env.USER);
    addPathLeaf(process.env.USERPROFILE);
    addPathLeaf(process.env.HOME);
}

export function extractRedactedProjectName(source: ProjectNameSource): string | undefined {
    const blockedUsers = new Set<string>();
    collectRuntimeUsernames(blockedUsers);
    const meta = source.metadata ?? {};

    // First pass: collect any usernames appearing anywhere in metadata or title hints so they can never leak via another field.
    const rawStrings: string[] = [];
    for (const key of [...EXPLICIT_PATH_KEYS, ...EXPLICIT_NAME_KEYS]) {
        const v = meta[key];
        if (typeof v === "string" && v.trim()) rawStrings.push(v);
    }
    for (const key of EXPLICIT_ARRAY_PATH_KEYS) {
        const arr = meta[key];
        if (Array.isArray(arr)) {
            for (const item of arr) {
                if (typeof item === "string" && item.trim()) rawStrings.push(item);
            }
        }
    }
    for (const text of [source.hostTitle, source.title, source.label, source.firstBlockHint]) {
        if (typeof text === "string" && text.trim()) rawStrings.push(text);
    }
    for (const s of rawStrings) collectUsernamesFromText(s, blockedUsers);

    // Priority 1: explicit path metadata keys (whole string treated as a path, preserving spaces inside Windows directory names).
    for (const key of EXPLICIT_PATH_KEYS) {
        const v = meta[key];
        if (typeof v !== "string" || !v.trim()) continue;
        const found = extractFromSinglePath(v, blockedUsers);
        if (found) return found;
    }
    for (const key of EXPLICIT_ARRAY_PATH_KEYS) {
        const arr = meta[key];
        if (!Array.isArray(arr)) continue;
        for (const item of arr) {
            if (typeof item !== "string" || !item.trim()) continue;
            const found = extractFromSinglePath(item, blockedUsers);
            if (found) return found;
        }
    }

    // Priority 2: explicit project-name metadata keys (if path-like, redact as path; otherwise sanitize short name directly).
    for (const key of EXPLICIT_NAME_KEYS) {
        const v = meta[key];
        if (typeof v !== "string" || !v.trim()) continue;
        const trimmed = v.trim();
        if (/[\\/]|^[A-Za-z]:|^file:\/\//i.test(trimmed)) {
            const found = extractFromSinglePath(trimmed, blockedUsers);
            if (found) return found;
        } else {
            const found = sanitizeShortName(trimmed, blockedUsers);
            if (found) return found;
        }
    }

    // Priority 3: path hints embedded in session titles / labels / first compression block hint.
    for (const text of [source.hostTitle, source.title, source.label, source.firstBlockHint]) {
        if (typeof text !== "string" || !text.trim()) continue;
        for (const candidate of extractPathCandidatesFromText(text)) {
            const found = extractFromSinglePath(candidate, blockedUsers);
            if (found) return found;
        }
    }

    return undefined;
}
