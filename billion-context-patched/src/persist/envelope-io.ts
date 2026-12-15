import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import * as path from "node:path";
import type { PersistedEnvelope } from "acp-kernel/persist";
import { renameWithRetrySync } from "../fs-retry.js";
import type { Session } from "../session.js";
import {
    CORRUPT_SIBLING_CAP,
    errText,
    isAllocationFailureError,
    pruneCorruptSiblings,
    relPathFor,
    type PersistedSession,
    type PersistHost,
} from "./types.js";
import { buildSession, isValidRecord } from "./record.js";

/** #3157 self-heal: rename an undecodable/malformed session state file out
 *  of the way so it stops poisoning the lane, preserving it beside the
 *  original for forensics. Mirrors loadConversations' corrupt-file handling
 *  (plugin.ts). Best-effort: if the rename fails (Windows AV/indexer lock),
 *  the caller still treats the file as a miss — the session starts fresh and
 *  the next boot retries the isolation. The `.corrupt-<ts>` suffix does not
 *  end in `.json`, so the directory walkers skip it next boot. Retention is
 *  bounded (#5779): pruneCorruptSiblings keeps only the newest
 *  CORRUPT_SIBLING_CAP copy per base file — the forensic value lives in the
 *  latest failure, and unbounded copies once filled user disks (~0.6 GiB
 *  each, hundreds per tree). */
function quarantineCorruptState(host: PersistHost, file: string, id: string, cause: unknown): void {
    const causeText = errText(cause);
    const quarantinePath = `${file}.corrupt-${Date.now()}`;
    try {
        renameWithRetrySync(file, quarantinePath);
        const pruned = pruneCorruptSiblings(file, quarantinePath);
        const capNote = pruned.removed > 0 ? `; removed ${pruned.removed} older forensic cop${pruned.removed === 1 ? "y" : "ies"} (cap ${CORRUPT_SIBLING_CAP})` : "";
        host.log("warn", `[persist] quarantined undecodable session state ${path.basename(file)} → ${path.basename(quarantinePath)}; starting ${id} fresh (${causeText})${capNote}`);
    } catch (renameErr) {
        host.log("error", `[persist] failed to quarantine corrupt session state ${path.basename(file)}; resuming ${id} empty this load (${causeText}; rename: ${errText(renameErr)})`);
    }
}

export function readEnvelopeFile(host: PersistHost, file: string, id: string): PersistedEnvelope<PersistedSession> | null {
    let bytes: Buffer;
    try {
        bytes = readFileSync(file);
    } catch (err) {
        // Probes gate on existsSync first; the GC sweep (#1082) or an
        // operator archiving files can delete between gate and read.
        // Absence is absence — any other error stays fail-closed.
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw err;
    }
    let raw: unknown;
    try { raw = JSON.parse(bytes.toString("utf8")); }
    catch (decodeError) {
        if (isAllocationFailureError(decodeError)) {
            host.log("error", `[persist] session state ${path.basename(file)} unreadable this round — decode ran out of memory, NOT corruption; file left in place for retry (${errText(decodeError)})`);
            host.preoomPending.add(file);
            return null;
        }
        quarantineCorruptState(host, file, id, decodeError);
        return null;
    }
    const payload = raw && typeof raw === "object" && "payload" in raw ? raw.payload : raw;
    if (!isValidRecord(payload)) {
        quarantineCorruptState(host, file, id, new Error(`record for ${id} failed validation`));
        return null;
    }
    if (raw && typeof raw === "object" && "payload" in raw && "id" in raw && raw.id !== id) return null;
    if (payload.id !== id) return null;
    host.preoomPending.delete(file);
    return { id, payload, version: payload.version, savedAt: payload.savedAt };
}

/** #5865-P2 (PR #5865 review): a session whose envelope OOM'd on decode was
 *  resumed FRESH — its first save would then atomically replace the healthy
 *  (but this round unreadable) bytes with the small fresh state: silent
 *  permanent loss with no forensic copy. When `id` is in `preoomPending`,
 *  snapshot the pre-existing file to `<file>.corrupt-preoom-<ts>` (same
 *  `.corrupt-` family ⇒ same cap-1 pruning by pruneCorruptSiblings)
 *  immediately before the overwriting write. If the write fails, the
 *  snapshot is renamed back (best effort) so a failed save never strands
 *  the healthy bytes behind a forensic name. No-op for every id that has
 *  not OOM'd (one Set lookup). */
export function withPreoomSnapshot<T>(
    host: PersistHost,
    id: string,
    meta: { protocol?: string; upstreamOrigin?: string } | undefined,
    write: () => T,
): T {
    const file = path.join(host.sessionsDir, relPathFor(id, meta?.protocol, meta?.upstreamOrigin));
    if (!host.preoomPending.has(file)) return write();
    host.preoomPending.delete(file);
    let snapshotPath: string | null = null;
    try {
        if (existsSync(file)) {
            snapshotPath = `${file}.corrupt-preoom-${Date.now()}`;
            renameWithRetrySync(file, snapshotPath);
            const pruned = pruneCorruptSiblings(file, snapshotPath);
            const capNote = pruned.removed > 0 ? `; removed ${pruned.removed} older forensic cop${pruned.removed === 1 ? "y" : "ies"} (cap ${CORRUPT_SIBLING_CAP})` : "";
            host.log("warn", `[persist] preserved pre-OOM session state ${path.basename(file)} → ${path.basename(snapshotPath)} before overwriting it with fresh state (the old envelope was healthy but unreadable under memory pressure)${capNote}`);
        }
    } catch (err) {
        host.log("error", `[persist] failed to preserve pre-OOM session state ${path.basename(file)} before overwrite; proceeding as pre-fix (${errText(err)})`);
        snapshotPath = null;
    }
    if (!snapshotPath) return write();
    const restore = (): void => {
        try {
            if (existsSync(snapshotPath) && !existsSync(file)) renameWithRetrySync(snapshotPath, file);
        } catch { /* best effort: the forensic copy stays put */ }
    };
    try {
        const result = write();
        const asPromise = result as unknown as Promise<unknown> | undefined;
        if (result && typeof asPromise?.then === "function") {
            return asPromise.then(
                (value) => value,
                (error) => { restore(); throw error; },
            ) as unknown as T;
        }
        if (typeof result === "boolean" && !result) restore();
        return result;
    } catch (err) {
        restore();
        throw err;
    }
}

/** #2803: readRawFile plus the DECODED text length — the boot warm-set
 *  budget counts decoded bytes (a RAM proxy), not compressed on-disk size. */
export async function readRawFileWithBytes(file: string): Promise<{ value: unknown; bytes: number } | null> {
    try {
        const raw = await readFile(file);
        return { value: JSON.parse(raw.toString("utf8")), bytes: raw.byteLength };
    } catch {
        return null;
    }
}

/** #1082 GC: read+decode a single session file by PATH (not session id),
 *  returning the parsed record (envelope or legacy flat) or null when the
 *  file is missing, undecodable, or not JSON. The codec-aware twin of the
 *  kernel store's id-keyed loaders: the GC walks the directory itself
 *  (mtime pre-filter) and only decodes age-eligible candidates. */
export async function readRawFile(host: PersistHost, file: string): Promise<unknown | null> {
    const parsed = await host.readRawFileWithBytes(file);
    return parsed?.value ?? null;
}

/** #3928: decoded byte size of one session file for `bili sessions ls` —
 *  the #2803 idiom (post-decode length, not compressed on-disk size).
 *  Null when the file is missing or undecodable. */
export async function decodedBytesOf(host: PersistHost, file: string): Promise<number | null> {
    const parsed = await host.readRawFileWithBytes(file);
    return parsed === null ? null : parsed.bytes;
}

/** #1937: decode ONE session file by PATH into a full Session for the web
 *  detail view (lazy single-file load — no full-directory scan). Returns
 *  null when absent/undecodable/invalid, or when the body id does not
 *  match `expectId` (renamed-file race; mirrors kernel loadSync's
 *  envelope.id === id guard). Read-only: no #408 clamp-rewrite side
 *  effect, like loadStateForSearch. */
export async function loadSessionFromFile(host: PersistHost, file: string, expectId?: string): Promise<Session | null> {
    const parsed = await host.readRawFile(file);
    if (!parsed || typeof parsed !== "object") return null;
    const p = parsed as Record<string, unknown>;
    const rec = p.payload && typeof p.payload === "object" ? p.payload : parsed;
    if (!isValidRecord(rec)) return null;
    if (expectId !== undefined && rec.id !== expectId) return null;
    return buildSession(rec);
}
