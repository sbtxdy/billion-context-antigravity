import { randomUUID } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { closeSync, existsSync, fchmodSync, fsyncSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { renameWithRetrySync, unlinkWithRetrySync } from "../fs-retry.js";
import { sessionsDir } from "../paths.js";
import { openSqliteDatabase } from "./driver.js";
import type { GcCandidateRow, UnifiedGcCandidate } from "./store-types.js";

const CONTENT_ALGO_RAW = "sha256";
export const CONTENT_ALGO_DEFLATE = "sha256+deflate";
export const CONTENT_COMPRESS_MIN_BYTES = 256;
/** 4-byte NUL-prefixed magic framing compressed inline blocks.summary_bytes BLOBs.
 *  Leading NUL cannot occur at byte 0 of valid UTF-8 JSON/text, guaranteeing zero
 *  collision with legacy uncompressed rows or external plaintext drift tampers. */
const INLINE_BLOCK_DEFLATE_MAGIC = Buffer.from([0x00, 0x42, 0x43, 0x5a]); // "\0BCZ"

export function rewriteArchiveLog(file: string, text: string): void {
    const target = realpathSync(file);
    const tmp = `${target}.${randomUUID()}.tmp`;
    let fd: number | undefined;
    try {
        const mode = statSync(target).mode & 0o777;
        fd = openSync(tmp, "wx", mode);
        fchmodSync(fd, mode);
        writeFileSync(fd, text);
        fsyncSync(fd);
        closeSync(fd);
        fd = undefined;
        renameWithRetrySync(tmp, target);
    } finally {
        if (fd !== undefined) closeSync(fd);
        try { unlinkWithRetrySync(tmp); } catch { /* rename already consumed the temporary file */ }
    }
}

/** Verify a SQLite backup file via a dedicated read-only query_only handle
 *  running `PRAGMA quick_check(1)` on native node:sqlite via openSqliteDatabase.
 *  Never creates a missing file. */
export function verifySqliteBackupQuickCheck(filePath: string): { ok: boolean; detail: string } {
    if (!existsSync(filePath)) return { ok: false, detail: "backup file does not exist" };
    let size = 0;
    try {
        size = statSync(filePath).size;
    } catch (err) {
        return { ok: false, detail: String(err) };
    }
    if (size <= 0) return { ok: false, detail: "backup file is empty" };
    let opened: ReturnType<typeof openSqliteDatabase> | null = null;
    try {
        opened = openSqliteDatabase(filePath, undefined, { readOnly: true });
        opened.db.exec("PRAGMA query_only = ON");
        opened.db.exec("PRAGMA busy_timeout = 5000");
        const rows = opened.db.prepare("PRAGMA quick_check(1)").all() as Array<Record<string, unknown>>;
        const values = rows
            .map((row) => (row && typeof row === "object" ? String(Object.values(row)[0] ?? "") : String(row ?? "")))
            .map((v) => v.trim())
            .filter((v) => v.length > 0);
        const detail = values.join("; ");
        if (values.length === 1 && values[0]!.toLowerCase() === "ok") {
            return { ok: true, detail: "ok" };
        }
        return { ok: false, detail: detail || "empty quick_check verdict" };
    } catch (err) {
        return { ok: false, detail: String((err as Error)?.message ?? err) };
    } finally {
        try {
            opened?.db.close();
        } catch { /* already closed */ }
    }
}

export function encodeContentBytes(bytes: Buffer): { algo: string; stored: Buffer } {
    if (bytes.byteLength >= CONTENT_COMPRESS_MIN_BYTES) {
        const compressed = deflateRawSync(bytes, { level: 3 });
        if (compressed.byteLength * 10 < bytes.byteLength * 9) {
            return { algo: CONTENT_ALGO_DEFLATE, stored: compressed };
        }
    }
    return { algo: CONTENT_ALGO_RAW, stored: bytes };
}

/** Transparently decode a CAS blob back to its original UTF-8 byte sequence.
 *  Legacy 'sha256' rows return verbatim; 'sha256+deflate' rows inflate via node:zlib. */
export function decodeContentBytes(bytes: Buffer | Uint8Array, algo?: string | null): Buffer {
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    if (algo !== CONTENT_ALGO_DEFLATE) return buf;
    try {
        return inflateRawSync(buf);
    } catch {
        // Fallback to raw bytes if a row was externally tampered or corrupted
        // without updating algo, allowing downstream integrity/drift checks to catch it.
        return buf;
    }
}

export function hasInlineBlockMagic(buf: Buffer): boolean {
    return buf.byteLength >= INLINE_BLOCK_DEFLATE_MAGIC.byteLength
        && buf[0] === INLINE_BLOCK_DEFLATE_MAGIC[0]
        && buf[1] === INLINE_BLOCK_DEFLATE_MAGIC[1]
        && buf[2] === INLINE_BLOCK_DEFLATE_MAGIC[2]
        && buf[3] === INLINE_BLOCK_DEFLATE_MAGIC[3];
}

export function encodeInlineBlockBytes(text: string): Buffer {
    const raw = Buffer.from(text, "utf8");
    if (raw.byteLength >= CONTENT_COMPRESS_MIN_BYTES) {
        const compressed = deflateRawSync(raw, { level: 3 });
        if ((compressed.byteLength + INLINE_BLOCK_DEFLATE_MAGIC.byteLength) * 10 < raw.byteLength * 9) {
            return Buffer.concat([INLINE_BLOCK_DEFLATE_MAGIC, compressed]);
        }
    }
    return raw;
}

export function decodeInlineBlockBytes(bytes: Buffer | Uint8Array | string): string {
    const buf = typeof bytes === "string"
        ? Buffer.from(bytes, "utf8")
        : Buffer.isBuffer(bytes)
            ? bytes
            : Buffer.from(bytes);
    if (!hasInlineBlockMagic(buf)) return buf.toString("utf8");
    try {
        return inflateRawSync(buf.subarray(INLINE_BLOCK_DEFLATE_MAGIC.byteLength)).toString("utf8");
    } catch {
        return buf.toString("utf8");
    }
}

export function mapGcCandidateRow(r: GcCandidateRow): UnifiedGcCandidate {
    return {
        sessionId: r.session_id,
        updatedAt: r.updated_at,
        statsJson: r.stats_json,
        metadataJson: r.metadata_json,
        blockCount: r.block_count,
        orphanCount: r.orphan_count,
        ccrBytes: r.ccr_bytes,
    };
}

/** Extension-namespace guards (#3069): keys/namespaces are non-empty
 *  printable ASCII-range strings up to 256 chars — loose by design (callers
 *  namespace by convention like "r3:" / "web:" / "lane:"), hostile by
 *  accident is what we guard, not hostile by design. */
const EXT_KEY_MAX = 256;
const EXT_VALUE_MAX_BYTES = 4 * 1024 * 1024;

export function validateExtKey(value: string, what: string): void {
    if (typeof value !== "string" || value.length === 0 || value.length > EXT_KEY_MAX) {
        throw new Error(`[storage] extension ${what} must be a non-empty string of at most ${EXT_KEY_MAX} characters`);
    }
    for (let i = 0; i < value.length; i++) {
        const c = value.charCodeAt(i);
        if (c < 0x20 || c === 0x7f) {
            throw new Error(`[storage] extension ${what} must not contain control characters`);
        }
    }
}

export function serializeExtValue(value: unknown): string {
    const json = JSON.stringify(value);
    if (json === undefined) {
        throw new Error("[storage] extension values must be JSON-serializable (undefined/functions are not)");
    }
    if (Buffer.byteLength(json, "utf8") > EXT_VALUE_MAX_BYTES) {
        throw new Error(`[storage] extension value exceeds ${EXT_VALUE_MAX_BYTES} bytes — store large payloads in the content CAS instead`);
    }
    return json;
}

/** Escapes LIKE metacharacters for the ESCAPE '\\' clause used by listKv. */
export function likeEscape(prefix: string): string {
    return prefix.replace(/[\\%_]/g, (ch) => "\\" + ch);
}

/** #4612: human-readable byte sizing for vacuum start/finish logs. */
export function formatDbSize(bytes: number): string {
    if (bytes < 0) return "?";
    const units = ["B", "KiB", "MiB", "GiB"];
    let v = bytes;
    let i = 0;
    while (v >= 1024 && i < units.length - 1) {
        v /= 1024;
        i++;
    }
    return i === 0 ? `${v} B` : `${v.toFixed(1)} ${units[i]}`;
}

export function dbFileSize(dbPath: string): number {
    try {
        return statSync(dbPath).size;
    } catch {
        return -1;
    }
}

/** #4175: true when a pid belongs to a live process (EPERM = alive, foreign user). */
export function processAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        return (err as NodeJS.ErrnoException).code === "EPERM";
    }
}

export function readLockPid(lockFilePath: string): { pid: number | null; alive: boolean } {
    try {
        if (!existsSync(lockFilePath)) return { pid: null, alive: false };
        const parsed = JSON.parse(readFileSync(lockFilePath, "utf8")) as { pid?: unknown };
        const pid = typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0 ? parsed.pid : null;
        if (pid === null) return { pid: null, alive: false };
        return { pid, alive: processAlive(pid) };
    } catch {
        return { pid: null, alive: false };
    }
}

/** #4175/#8167: scan primary `<db>.lock` AND per-PID sibling `<db>.lock.<pid>`
 *  peer lockfiles so a second writer remains visible even after the first writer
 *  exits and unlinks the primary lock. Self-cleans dead/corrupt peer files. */
export function findLiveForeignWriterPid(dbPath: string, excludePid: number = process.pid): number | null {
    const lockPath = `${dbPath}.lock`;
    const primary = readLockPid(lockPath);
    if (primary.alive && primary.pid !== null && primary.pid !== excludePid) {
        return primary.pid;
    }
    const dir = dirname(dbPath);
    const peerPrefix = `${basename(dbPath)}.lock.`;
    let entries: string[];
    try {
        entries = readdirSync(dir);
    } catch {
        return null;
    }
    for (const name of entries) {
        if (!name.startsWith(peerPrefix)) continue;
        const suffix = name.slice(peerPrefix.length);
        if (!/^\d+$/.test(suffix)) continue;
        const peerPath = join(dir, name);
        const res = readLockPid(peerPath);
        if (res.alive && res.pid !== null) {
            if (res.pid !== excludePid) return res.pid;
        } else {
            try {
                unlinkWithRetrySync(peerPath);
            } catch {
                /* best-effort cleanup of stale peer lock */
            }
        }
    }
    return null;
}

const SQLITE_HEADER_MAGIC = Buffer.from("SQLite format 3\0", "ascii");

/**
 * #2195 release-gate fix (e2e-fake-codex failure, 2026-11-13_release-v0.1.214):
 * true when the SQLite file header already declares WAL (magic + header bytes
 * 18-19 == 0x02, 0x02). Reads only the 100-byte SQLite header with no database
 * lock — safe under concurrent writers and immune to large-file OOM/2 GiB cap.
 */
export function dbFileIsAlreadyWal(dbPath: string): boolean {
    let fd: number | undefined;
    try {
        fd = openSync(dbPath, "r");
        const head = Buffer.allocUnsafe(100);
        const bytesRead = readSync(fd, head, 0, 100, 0);
        if (bytesRead < 100) return false;
        if (!head.subarray(0, 16).equals(SQLITE_HEADER_MAGIC)) return false;
        return head[18] === 0x02 && head[19] === 0x02;
    } catch {
        return false; // file absent/unreadable → not WAL → let the pragma decide
    } finally {
        if (fd !== undefined) {
            try {
                closeSync(fd);
            } catch {
                // ignore close errors on read probe
            }
        }
    }
}

function isSameFilesystemPath(a: string, b: string): boolean {
    const ra = resolve(a);
    const rb = resolve(b);
    return process.platform === "win32" ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

function isPathUnderTemp(targetPath: string): boolean {
    const normTarget = resolve(targetPath);
    const normTmp = resolve(tmpdir());
    if (process.platform === "win32") {
        const lt = normTarget.toLowerCase();
        const lb = normTmp.toLowerCase();
        const prefix = lb.endsWith(sep) ? lb : lb + sep;
        return lt === lb || lt.startsWith(prefix);
    }
    const prefix = normTmp.endsWith(sep) ? normTmp : normTmp + sep;
    return normTarget === normTmp || normTarget.startsWith(prefix);
}

export function isSharedTopologyPath(dbPath: string): boolean {
    if (!isSameFilesystemPath(dbPath, join(sessionsDir(), "index.db"))) return false;
    if (
        process.env.NODE_TEST_CONTEXT !== undefined &&
        process.env.BILI_TEST_FORCE_SHARED_TOPOLOGY !== "1" &&
        isPathUnderTemp(dbPath)
    ) {
        return false;
    }
    return true;
}
