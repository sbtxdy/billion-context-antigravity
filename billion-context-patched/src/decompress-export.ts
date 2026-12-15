import { createHash } from "node:crypto";
import { mkdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve as resolvePath, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { effectiveCcr } from "./ccr-store.js";
import { unlinkWithRetrySync } from "./fs-retry.js";
import { decompressTmpCap as knobDecompressTmpCap } from "./knobs.js";
import { stateDir } from "./paths.js";
import { toolFail, toolOk, type ProxyToolResult } from "./proxy-tool-result.js";
import type { Session } from "./session.js";
import { safePrefix } from "./text-safe.js";

const DECOMPRESS_MIN_INLINE_CHARS = 10_000;
const DECOMPRESS_EXPORT_DEFAULT_TTL_MS = 7 * 86_400_000;
const DECOMPRESS_EXPORT_DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
const DECOMPRESS_FILE_PREFIX = "acp-decompress-";

type TrackedExportFile = { path: string; mtimeMs: number };
const trackedExportFiles: TrackedExportFile[] = [];

/** Preferred spill directory for large decompress payloads: `<stateDir>/retrieve/decompress/`,
 *  falling back to `os.tmpdir()` only when stateDir cannot be resolved. */
export function decompressExportDir(): string {
    try {
        const base = stateDir();
        if (typeof base === "string" && base.trim().length > 0) {
            return join(base, "retrieve", "decompress");
        }
    } catch {
        /* fall back to os.tmpdir() */
    }
    return tmpdir();
}

/** Inline-vs-file char threshold for decompress outputs: aligns with the session's
 *  configured `ccr.retrieveInlineTokens` (~4 chars/token) while preserving a
 *  hard floor of >= 10,000 chars so ~8K small blocks still restore inline. */
export function decompressInlineCharLimit(session: Session | undefined): number {
    const rawTokens = effectiveCcr(session)?.retrieveInlineTokens;
    if (typeof rawTokens === "number" && Number.isFinite(rawTokens) && rawTokens >= 0) {
        return Math.max(DECOMPRESS_MIN_INLINE_CHARS, Math.floor(rawTokens) * 4);
    }
    return DECOMPRESS_MIN_INLINE_CHARS;
}

function normalizePathForCompare(p: string): string {
    const resolved = resolvePath(p);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isPathInsideDir(targetPath: string, dirPath: string): boolean {
    const normTarget = normalizePathForCompare(targetPath);
    const normDir = normalizePathForCompare(dirPath);
    const prefix = normDir.endsWith(sep) ? normDir : normDir + sep;
    return normTarget === normDir || normTarget.startsWith(prefix);
}

function hasGitSegment(filePath: string): boolean {
    const parts = resolvePath(filePath).split(/[\\/]+/);
    return parts.some((part) => part.toLowerCase() === ".git");
}

function nearestExistingRealPath(filePath: string): string | null {
    let cur = resolvePath(filePath);
    const tail: string[] = [];
    for (;;) {
        try {
            const real = realpathSync(cur);
            return tail.length > 0 ? join(real, ...tail.reverse()) : real;
        } catch {
            const parent = dirname(cur);
            if (parent === cur) return null;
            tail.push(basename(cur));
            cur = parent;
        }
    }
}

function reapTrackedExports(): void {
    const cap = knobDecompressTmpCap();
    while (trackedExportFiles.length > cap) {
        trackedExportFiles.sort((a, b) => a.mtimeMs - b.mtimeMs);
        const oldest = trackedExportFiles.shift();
        if (!oldest) break;
        try {
            unlinkWithRetrySync(oldest.path);
        } catch {
            /* best-effort reap */
        }
    }
}

function trackExportFile(filePath: string): void {
    const now = Date.now();
    const norm = normalizePathForCompare(filePath);
    const existing = trackedExportFiles.find((entry) => normalizePathForCompare(entry.path) === norm);
    if (existing) {
        existing.mtimeMs = now;
    } else {
        trackedExportFiles.push({ path: filePath, mtimeMs: now });
    }
    reapTrackedExports();
}

process.on("beforeExit", () => {
    for (const f of trackedExportFiles) {
        try {
            unlinkWithRetrySync(f.path);
        } catch {
            /* best-effort shutdown cleanup */
        }
    }
    trackedExportFiles.length = 0;
});

/** #2204: classify a toFile target BEFORE touching the filesystem. */
function resolveToFileTarget(target: string): { resolved?: string; refusal?: string } {
    const uri = target.match(/^([a-zA-Z][a-zA-Z0-9+.\-]*):\/\//);
    if (uri && uri[1]!.length >= 2) {
        const scheme = uri[1]!.toLowerCase();
        if (scheme === "file") {
            try {
                return { resolved: fileURLToPath(new URL(target)) };
            } catch (e) {
                return { refusal: `malformed file:// URI "${target}" (${String(e)})` };
            }
        }
        return { refusal: `unsupported virtual URI scheme "${scheme}" in toFile "${target}" — bili writes to the local filesystem only; pass an actual filesystem path (absolute, or relative to the proxy cwd) or a file:// URI` };
    }
    return { resolved: resolvePath(target) };
}

function checkToFileSafety(resolved: string): string | null {
    if (hasGitSegment(resolved)) {
        return `refusing to write inside .git directory: "${resolved}"`;
    }
    const realResolved = nearestExistingRealPath(resolved);
    if (realResolved !== null && hasGitSegment(realResolved)) {
        return `refusing to write inside .git directory: "${resolved}"`;
    }
    const st = statSync(resolved, { throwIfNoEntry: false });
    if (st && st.isDirectory()) {
        return `toFile target is a directory, not a file: "${resolved}"`;
    }
    if (st && st.isFile() && st.size > 0) {
        const inManagedDir =
            isPathInsideDir(resolved, decompressExportDir()) ||
            (realResolved !== null && isPathInsideDir(realResolved, decompressExportDir()));
        const isManagedTempName =
            (isPathInsideDir(resolved, tmpdir()) || (realResolved !== null && isPathInsideDir(realResolved, tmpdir()))) &&
            basename(resolved).startsWith(DECOMPRESS_FILE_PREFIX);
        if (!inManagedDir && !isManagedTempName) {
            return `refusing to overwrite existing non-empty file outside the decompress export directory: "${resolved}" — pass a new file path, a path under ${decompressExportDir()}, or omit toFile`;
        }
    }
    return null;
}

/** #2204: shared failure receipt for export paths. */
function exportFailureReceipt(path: string, err: unknown, body: string): ProxyToolResult {
    const preview = safePrefix(body, 4000);
    const scope = preview.length < body.length ? `partial content follows (${preview.length} of ${body.length} chars)` : "full content follows";
    return toolFail(
        `[decompress FAILED: could not write export to ${path}: ${String(err)}]\n` +
        `The export did NOT complete — ${scope}. Retry with a writable filesystem path, or omit toFile to restore inline.\n` +
        preview,
    );
}

/** #1691: honor the documented `toFile` argument with safety guards against
 *  `.git/` writes and overwriting existing non-empty files outside the managed
 *  decompress export directory. */
export function toFilePointer(
    args: Record<string, unknown>,
    log: (msg: string) => void,
    header: string,
    body: string,
): ProxyToolResult | null {
    const raw = args.toFile;
    if (raw === undefined || raw === null) return null;
    if (typeof raw !== "string") {
        log(`[acp-decompress] toFile must be a string (got ${typeof raw}) — using default output`);
        return null;
    }
    const target = raw.trim();
    if (target === "") return null;
    const t = resolveToFileTarget(target);
    if (t.refusal !== undefined) {
        log(`[acp-decompress] toFile refused before any file operation: ${t.refusal}`);
        return toolFail(`[decompress FAILED: ${t.refusal}]`);
    }
    const resolved = t.resolved!;
    const safetyRefusal = checkToFileSafety(resolved);
    if (safetyRefusal !== null) {
        log(`[acp-decompress] toFile refused by safety guard: ${safetyRefusal}`);
        return toolFail(`[decompress FAILED: ${safetyRefusal}]`);
    }
    try {
        mkdirSync(dirname(resolved), { recursive: true });
        writeFileSync(resolved, body, { encoding: "utf8", mode: 0o600 });
        return toolOk(`${header}\nContent (${body.length} chars) written to: ${resolved}\nUse the read tool to access it.`);
    } catch (e) {
        log(`[acp-decompress] toFile write failed: ${resolved} — ${String(e)}`);
        return exportFailureReceipt(resolved, e, body);
    }
}

/** Spill an oversized decompress body into `<stateDir>/retrieve/decompress/`
 *  using SHA-256 content-addressed deduplication so identical restores reuse the
 *  existing file instead of creating duplicate files. */
export function spillDecompressBody(opts: {
    blockId: string;
    spanTag?: string;
    header: string;
    body: string;
}): ProxyToolResult {
    const safeBlockId = opts.blockId.replace(/[^a-zA-Z0-9_-]/g, "-");
    const safeSpan = opts.spanTag ? `-${opts.spanTag.replace(/[^a-zA-Z0-9_-]/g, "-")}` : "";
    const digest = createHash("sha256").update(opts.body, "utf8").digest("hex").slice(0, 16);
    const outPath = join(decompressExportDir(), `${DECOMPRESS_FILE_PREFIX}${safeBlockId}${safeSpan}-${digest}.txt`);
    const expectedBytes = Buffer.byteLength(opts.body, "utf8");
    try {
        const existing = statSync(outPath, { throwIfNoEntry: false });
        if (existing?.isFile() && existing.size === expectedBytes) {
            trackExportFile(outPath);
            return toolOk(`${opts.header}\nContent (${opts.body.length} chars) written to: ${outPath}\nUse the read tool to access it.`);
        }
        mkdirSync(dirname(outPath), { recursive: true });
        try {
            writeFileSync(outPath, opts.body, { encoding: "utf8", mode: 0o600, flag: "wx" });
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "EEXIST") {
                const raced = statSync(outPath, { throwIfNoEntry: false });
                if (!raced?.isFile() || raced.size !== expectedBytes) {
                    writeFileSync(outPath, opts.body, { encoding: "utf8", mode: 0o600 });
                }
            } else {
                throw err;
            }
        }
        trackExportFile(outPath);
        return toolOk(`${opts.header}\nContent (${opts.body.length} chars) written to: ${outPath}\nUse the read tool to access it.`);
    } catch (e) {
        return exportFailureReceipt(outPath, e, opts.body);
    }
}

/** TTL + quota sweeper for `<stateDir>/retrieve/decompress/` invoked by session-gc. */
export async function sweepDecompressExports(opts?: {
    dir?: string;
    now?: number;
    ttlMs?: number;
    maxFiles?: number;
    maxBytes?: number;
}): Promise<{ removed: number; bytesFreed: number }> {
    const dir = opts?.dir ?? decompressExportDir();
    const now = opts?.now ?? Date.now();
    const ttlMs = opts?.ttlMs ?? DECOMPRESS_EXPORT_DEFAULT_TTL_MS;
    const maxFiles = opts?.maxFiles ?? knobDecompressTmpCap();
    const maxBytes = opts?.maxBytes ?? DECOMPRESS_EXPORT_DEFAULT_MAX_BYTES;
    let entries;
    try {
        entries = await readdir(dir, { withFileTypes: true });
    } catch {
        return { removed: 0, bytesFreed: 0 };
    }
    const survivors: Array<{ full: string; mtimeMs: number; size: number }> = [];
    let removed = 0;
    let bytesFreed = 0;
    for (const e of entries) {
        if (!e.isFile() || !e.name.endsWith(".txt")) continue;
        const full = join(dir, e.name);
        let st;
        try {
            st = await stat(full);
        } catch {
            continue;
        }
        if (!st.isFile()) continue;
        if (now - st.mtimeMs >= ttlMs) {
            try {
                await rm(full, { force: true });
                removed++;
                bytesFreed += st.size;
            } catch {
                survivors.push({ full, mtimeMs: st.mtimeMs, size: st.size });
            }
        } else {
            survivors.push({ full, mtimeMs: st.mtimeMs, size: st.size });
        }
    }
    survivors.sort((a, b) => a.mtimeMs - b.mtimeMs);
    let totalBytes = survivors.reduce((acc, item) => acc + item.size, 0);
    while (survivors.length > maxFiles || totalBytes > maxBytes) {
        const oldest = survivors.shift();
        if (!oldest) break;
        try {
            await rm(oldest.full, { force: true });
            removed++;
            bytesFreed += oldest.size;
            totalBytes -= oldest.size;
        } catch {
            totalBytes -= oldest.size;
        }
    }
    return { removed, bytesFreed };
}
