import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import * as path from "node:path";
import { flatFileNameFor } from "acp-kernel/persist";
import { log as loggerLog } from "../logger.js";
import type { Session } from "../session.js";
import {
    BOOT_WINDOW_DECODES_PER_SESSION,
    BOOT_WINDOW_MAX_DECODES,
    BOOT_WINDOW_MIN_DECODES,
    fileNameMatchesId,
    relPathFor,
    walkJsonFiles,
    type PersistedSession,
    type PersistHost,
} from "./types.js";
import {
    buildSession,
    hasNegativePersistedTokens,
    isValidRecord,
    viewToRecord,
} from "./record.js";
import { withPreoomSnapshot } from "./envelope-io.js";

/** #2671: per-id session build for the directory walks (loadAll/boot).
 *  In full mode this imports the just-parsed envelope into the unified
 *  index and serves the view from there when possible (organic import at
 *  boot); otherwise it is the plain legacy build. Never throws — an
 *  import/view failure falls back to the legacy build. */
function buildForLoadAll(host: PersistHost, id: string, payload: PersistedSession): Session {
    if (host.shadow?.readsUnified) {
        // Staleness guard: the unified row is refreshed by EVERY runtime
        // build (guardedBuild ingests before the write chain flushes the
        // JSON), so an on-disk payload can only be equal (idempotent) or
        // STALE (this load raced a newer in-flight write — e.g. the #286
        // rekey re-serializes an older envelope on first boot). Re-ingesting
        // the stale payload would revert newer fold state — the load-side
        // face of #2401. Import only when the index has never seen the id
        // (organic first open) or the payload is strictly newer than the
        // row (a JSON write that bypassed the ingest: #408 clamp rewrite,
        // #286 rekey, restoreReplica's direct writeNow — all stamp a fresh
        // savedAt at build time).
        const dbAt = host.shadow.sessionUpdatedAt(id);
        let importedNewer = false;
        if (dbAt === null) host.shadow.importRecord(payload); // organic first open
        else if (payload.savedAt > dbAt) importedNewer = host.shadow.importRecord(payload) !== null;
        const view = host.shadow.viewFor(id);
        if (view) {
            // #5755: a strictly-newer envelope whose import could not run
            // (ingest failure) must not lose to the older unified row the
            // index still holds — serve the envelope we are holding
            // instead of a rollback through viewFor.
            if (!importedNewer && dbAt !== null && payload.savedAt > dbAt) {
                host.log("warn", `[persist] newer envelope for ${id} (savedAt ${payload.savedAt}) could not be imported — serving the envelope view, unified row kept at ${dbAt}`);
                return buildSession(payload);
            }
            return buildSession(viewToRecord(view));
        }
        return buildSession(payload);
    }
    return buildSession(payload);
}

/** Bulk-load every persisted session from disk into a map keyed by the
 *  REAL session id (read from the file body, not the filename). Called once
 *  at startup before the server accepts traffic. Corrupt individual files
 *  are skipped (logged) — one bad file never blocks boot. */
export async function loadAll(host: PersistHost): Promise<Map<string, Session>> {
    const out = new Map<string, Session>();
    if (!host.enabled) return out;
    let clamped = 0;
    for (const [id, envelope] of await host.store.loadAll()) {
        // #2671 full mode: prefer the unified view (importing from the
        // envelope we already parsed); the file stays the enumeration
        // base and the fallback when the index has nothing better.
        const session = buildForLoadAll(host, id, envelope.payload);
        if (hasNegativePersistedTokens(envelope.payload)) {
            // #408 one-time migration: the in-memory value is already
            // clamped by buildSession — rewrite the stale file so the
            // negative value is gone from disk.
            const warmProof = session.revisionEpoch; // #4788 D2
            const warmRec: { v: PersistedSession | null } = { v: null };
            await withPreoomSnapshot(host, id, session.meta, () => host.store.writeNow(id, () => { const r = host.buildRecordForSave(session); warmRec.v = r; return r; }));
            if (warmRec.v) host.noteMetaFp(id, warmRec.v.metadata ?? {}); // #5506: clamp rewrite landed
            host.noteDurable(id, warmProof); // clamp rewrite landed
            clamped++;
            // #3049: the clamp rewrite writes a DIFFERENT payload than any
            // ingested record (clamped stats) without a sidecar ingest —
            // drop any stale token; boot-time loads have none, but keep
            // this correct for future callers.
            host.ownCommit.delete(id);
        }
        out.set(id, session);
    }
    // #2960 R2.1 boot union (full mode): rows whose legacy file is gone
    // (deleted, or written by a Phase 3 future that stops writing JSON)
    // remain enumerable — the index is self-sufficient. Shadow stays
    // file-walk: there JSON is the truth base. #4942: on network backends
    // the sidecar attaches asynchronously and the sync facade misses by
    // design — enumerate through the async twins instead.
    if (host.shadow?.readsUnified) {
        for (const id of host.shadow.listSessionIds()) {
            if (out.has(id)) continue;
            const session = host.loadSync(id);
            if (session) out.set(id, session);
        }
    }
    if (clamped > 0) {
        loggerLog("info", `[persist] one-time migration (#408): clamped negative lastInputTokens/contextTokens in ${clamped} session(s) to 0`);
    }
    return out;
}

/** True when a state file for `id` exists on disk (hot or cold root,
 *  canonical or flat name) — the same path shapes loadEnvelope probes. */
function stateFileOnDisk(host: PersistHost, id: string): boolean {
    for (const root of [host.sessionsDir, `${host.sessionsDir}-cold`]) {
        if (existsSync(path.join(root, relPathFor(id)))) return true;
        if (existsSync(path.join(root, flatFileNameFor(id)))) return true;
    }
    return false;
}

/** Shared envelope→(record, meta) extraction for the boot passes; null on
 *  any parse/validation failure (same gates as before the split). Meta is
 *  resolved to the flat fallbacks so callers never see undefined. */
function parseBootPayload(raw: unknown): { payload: PersistedSession; meta: NonNullable<PersistedSession["meta"]> } | null {
    const payload = raw && typeof raw === "object" && "payload" in raw ? raw.payload : raw;
    if (!isValidRecord(payload)) return null;
    const meta = payload.meta ?? { protocol: payload.protocol, upstreamOrigin: payload.upstreamOrigin, label: payload.label };
    return { payload, meta };
}

/** Incremental canonical registration: adding an id to the canonical set
 *  voids any alias under the same name NOW instead of at end-of-scan —
 *  the incremental result equals the old final "delete all canonical
 *  labels from the alias map" pass. */
function noteCanonical(host: PersistHost, id: string, canonical: Set<string>): void {
    canonical.add(id);
    host.legacyAliases.delete(id);
}

/** Alias upsert with the newest-savedAt-wins rule; refuses names that are
 *  (or became) canonical ids. Returns whether the map changed. */
function upsertLegacyAlias(
    host: PersistHost,
    label: string,
    entry: { file: string; id: string; savedAt: number },
    canonical: Set<string>,
): boolean {
    if (canonical.has(label)) return false;
    const previous = host.legacyAliases.get(label);
    if (previous && entry.savedAt < previous.savedAt) return false;
    host.legacyAliases.set(label, entry);
    return true;
}

/** #3199: locate a recorded session's JSON file by its id alone — the same
 *  three rel-path candidates the live probes use, across both roots; first
 *  existing regular file wins (stat-only, no decode). */
function resolveIndexedFile(host: PersistHost, id: string, protocol?: string, origin?: string): string | null {
    const candidates = [relPathFor(id, protocol, origin), relPathFor(id), flatFileNameFor(id)];
    for (const root of [host.sessionsDir, `${host.sessionsDir}-cold`]) {
        for (const rel of candidates) {
            const file = path.join(root, rel);
            try {
                if (statSync(file).isFile()) return file;
            } catch {
                // missing candidate: next
            }
        }
    }
    return null;
}

/** #3199: pre-seed label aliases from the unified index rows so label-based
 *  resume of recorded sessions works WITHOUT parsing their files during
 *  boot. Unrecorded files get their aliases from the background scan. */
function seedIndexedAliases(host: PersistHost, canonical: Set<string>): void {
    const shadow = host.shadow;
    if (!shadow) return;
    let rows;
    try {
        rows = shadow.sessionSummaries();
    } catch {
        return; // sidecar degraded mid-boot: background scan still covers it
    }
    for (const r of rows) {
        if (!r.label || r.label === r.sessionId || r.sessionId.startsWith("pfa-")) continue;
        const file = resolveIndexedFile(host, r.sessionId, r.protocol, r.origin);
        if (!file) continue;
        upsertLegacyAlias(host, r.label, { file, id: r.sessionId, savedAt: r.updatedAt }, canonical);
    }
}

/** #3199: finish alias/canonical bookkeeping over the corpus AFTER boot
 *  returned, so the listener is not held by files outside the warm window.
 *  Idempotent with the synchronous part (same upsert rules); yields the
 *  event loop between files like the web disk index does. */
async function scanRemainderInBackground(host: PersistHost, parsedFiles: Set<string>, canonical: Set<string>): Promise<void> {
    let scanned = 0;
    let aliased = 0;
    for (const file of host.diskFiles) {
        if (parsedFiles.has(file)) continue;
        scanned++;
        const parsed = await host.readRawFileWithBytes(file);
        if (parsed) {
            const rec = parseBootPayload(parsed.value);
            if (rec && fileNameMatchesId(path.basename(file), rec.payload.id, rec.meta.protocol, rec.meta.upstreamOrigin)) {
                const savedAt = rec.payload.savedAt ?? 0;
                if (rec.payload.id === rec.meta.label || rec.payload.id.startsWith("pfa-")) noteCanonical(host, rec.payload.id, canonical);
                else if (rec.meta.label) aliased += upsertLegacyAlias(host, rec.meta.label, { file, id: rec.payload.id, savedAt }, canonical) ? 1 : 0;
            }
        }
        await new Promise<void>((resolve) => setImmediate(resolve));
    }
    if (scanned > 0) {
        host.log("info", `[persist] background index scan finished after boot: ${scanned} file(s) scanned, ${aliased} alias(es) recorded`);
    }
}

const PURE_SQLITE_MAINT_DIRS = new Set(["backups", "archive"]);

/** Fast shallow top-level check: true when sessionsDir (or its -cold sibling)
 *  contains any legacy .json / .tmp-* file or non-maintenance subdirectory that
 *  still needs recursive scanning or migration. */
function hasPotentialLegacyJsonFiles(sessionsDir: string, checkCold: boolean): boolean {
    if (checkCold && existsSync(`${sessionsDir}-cold`)) return true;
    try {
        for (const entry of readdirSync(sessionsDir, { withFileTypes: true })) {
            if (entry.isDirectory()) {
                if (!entry.name.startsWith(".") && !PURE_SQLITE_MAINT_DIRS.has(entry.name)) return true;
            } else if (entry.name.endsWith(".json") || entry.name.startsWith(".tmp-")) {
                return true;
            }
        }
    } catch {
        return false;
    }
    return false;
}

/** Keep only file metadata while indexing. Legacy aliases are adopted on
 *  resume without deleting their historical state or original companions. */
async function bootBounded(host: PersistHost, limits: { maxSessions: number; maxBytes: number }, skipLegacyScan = false): Promise<Map<string, Session>> {
    if (!Number.isFinite(limits.maxSessions) || limits.maxSessions < 0 || !Number.isFinite(limits.maxBytes) || limits.maxBytes < 0) {
        throw new Error("Invalid session boot limits");
    }
    host.boundedReads = true;
    mkdirSync(host.sessionsDir, { recursive: true });
    host.diskFiles = [];
    host.diskFilesSeeded = true;
    host.legacyAliases.clear();
    const warm: Array<{ file: string; id: string; meta: PersistedSession["meta"]; savedAt: number; bytes: number }> = [];
    const canonical = new Set<string>();
    const filesByRoot = new Map<string, string[]>();
    if (!skipLegacyScan) {
        for (const root of [host.sessionsDir, `${host.sessionsDir}-cold`]) {
            const files = existsSync(root) ? await walkJsonFiles(root) : [];
            const rootFiles: string[] = [];
            filesByRoot.set(root, rootFiles);
            for (const file of files) {
                if (path.basename(file).endsWith(".content-store.json")) continue;
                host.diskFiles.push(file);
                rootFiles.push(file);
            }
        }
    }
    // #3199: unified mode (shadow or full) — the listener must not wait
    // for the whole corpus to parse. Two stages: (1) parse a bounded
    // WINDOW of the newest files (mtime desc, stopped once the window
    // holds a full budget's worth of candidates), (2) arbitrate the final
    // warm set by savedAt desc with the original while-pop trim (#404 —
    // mtime only orders the parse window, never the survivor choice).
    // Seed label aliases from the index rows first (no decode); the rest
    // of the bookkeeping finishes in the background. Gate is
    // replicasAvailable() — a live non-degraded sidecar EXISTS (shadow OR
    // full) — NOT readsUnified, which is the full-mode-only "rows are
    // authoritative" predicate.
    if (skipLegacyScan) {
        host.remainderScan = null;
    } else if (host.replicasAvailable()) {
        seedIndexedAliases(host, canonical);
        const hot = (filesByRoot.get(host.sessionsDir) ?? [])
            .map((file) => {
                try {
                    const st = statSync(file);
                    return { file, mtimeMs: st.mtimeMs, size: st.size };
                } catch {
                    return null; // raced deletion between walk and stat
                }
            })
            .filter((c): c is { file: string; mtimeMs: number; size: number } => c !== null)
            .sort((a, b) => b.mtimeMs - a.mtimeMs);
        const parsedFiles = new Set<string>();
        const parsedCands: Array<{ file: string; id: string; meta: PersistedSession["meta"]; savedAt: number; bytes: number }> = [];
        let windowBytes = 0;
        const decodeCap = limits.maxSessions === 0
            ? 0
            : Math.min(BOOT_WINDOW_MAX_DECODES, Math.max(BOOT_WINDOW_MIN_DECODES, limits.maxSessions * BOOT_WINDOW_DECODES_PER_SESSION));
        let decoded = 0;
        for (const cand of hot) {
            if (decoded >= decodeCap) break;
            if (parsedCands.length >= limits.maxSessions && windowBytes >= limits.maxBytes) break;
            // on-disk size lower-bounds decoded size (#2803) — cheap pre-filter
            if (cand.size > limits.maxBytes) continue;
            const parsed = await host.readRawFileWithBytes(cand.file);
            decoded++;
            parsedFiles.add(cand.file);
            if (!parsed) continue;
            const rec = parseBootPayload(parsed.value);
            if (!rec || !fileNameMatchesId(path.basename(cand.file), rec.payload.id, rec.meta.protocol, rec.meta.upstreamOrigin)) continue;
            const savedAt = rec.payload.savedAt ?? 0;
            if (rec.payload.id === rec.meta.label || rec.payload.id.startsWith("pfa-")) noteCanonical(host, rec.payload.id, canonical);
            else if (rec.meta.label) upsertLegacyAlias(host, rec.meta.label, { file: cand.file, id: rec.payload.id, savedAt }, canonical);
            const bytes = parsed.bytes;
            if (bytes > limits.maxBytes) continue;
            windowBytes += bytes;
            parsedCands.push({ file: cand.file, id: rec.payload.id, meta: rec.meta, savedAt, bytes });
        }
        parsedCands.sort((a, b) => b.savedAt - a.savedAt);
        while (parsedCands.length > limits.maxSessions || parsedCands.reduce((sum, item) => sum + item.bytes, 0) > limits.maxBytes) parsedCands.pop();
        warm.push(...parsedCands);
        host.remainderScan = scanRemainderInBackground(host, parsedFiles, canonical);
        void host.remainderScan;
    } else {
        // legacy mode: keep the synchronous full parse exactly as before —
        // there is no index to lean on, so nothing can be deferred.
        for (const root of [host.sessionsDir, `${host.sessionsDir}-cold`]) {
            for (const file of filesByRoot.get(root) ?? []) {
                const parsed = await host.readRawFileWithBytes(file);
                if (!parsed) continue;
                const rec = parseBootPayload(parsed.value);
                if (!rec || !fileNameMatchesId(path.basename(file), rec.payload.id, rec.meta.protocol, rec.meta.upstreamOrigin)) continue;
                const savedAt = rec.payload.savedAt ?? 0;
                if (rec.payload.id === rec.meta.label || rec.payload.id.startsWith("pfa-")) canonical.add(rec.payload.id);
                else if (rec.meta.label) {
                    const previous = host.legacyAliases.get(rec.meta.label);
                    if (!previous || savedAt >= previous.savedAt) host.legacyAliases.set(rec.meta.label, { file, id: rec.payload.id, savedAt });
                }
                if (root !== host.sessionsDir) continue;
                const bytes = parsed.bytes;
                if (bytes > limits.maxBytes) continue;
                warm.push({ file, id: rec.payload.id, meta: rec.meta, savedAt, bytes });
                warm.sort((a, b) => b.savedAt - a.savedAt);
                while (warm.length > limits.maxSessions || warm.reduce((sum, item) => sum + item.bytes, 0) > limits.maxBytes) warm.pop();
            }
        }
    }
    for (const id of canonical) host.legacyAliases.delete(id);
    const out = new Map<string, Session>();
    for (const item of warm) {
        const alias = item.meta?.label && host.legacyAliases.get(item.meta.label);
        if (alias && alias.file !== item.file) continue;
        const id = alias ? item.meta!.label! : item.id;
        const session = host.loadSync(id, item.meta);
        if (session) out.set(id, session);
    }
    // #3135 ⑥/#3818: full mode's bounded boot warms only what the FILE
    // scan saw — but with the JSON writer off (full's Phase 3 posture)
    // pure-index sessions have no file at all. Union in PURE-INDEX ids
    // so a jsonWriter=off user's fresh sessions stay enumerable after a
    // restart; loadSync routes them to the index view directly.
    // An id with a state file on disk was ALREADY offered to the file
    // scan under the decoded-byte budget (#2803) — loading it again here
    // would bypass maxBytes and over-warm the heap (bounded-boot scale
    // test). File-backed ids stay lazy-loadable through loadSync either
    // way, so skipping them loses nothing.
    // The pure-index ids that do enter are measured by their SERIALIZED
    // record — the same proxy readRawFileWithBytes gives the file path
    // (#2803: the budget is a RAM proxy, not a disk one).
    // #4942: network backends pre-warm through the async twins under the
    // SAME budget (the sync facade misses by design there); newest-first
    // ordering comes from unionIds.
    if (host.shadow?.readsUnified) {
        let warmBytes = 0;
        for (const item of warm) warmBytes += item.bytes;
        for (const id of host.shadow.listSessionIds()) {
            if (out.size >= limits.maxSessions) break;
            if (warmBytes >= limits.maxBytes) break;
            if (out.has(id)) continue;
            if (!skipLegacyScan && stateFileOnDisk(host, id)) continue;
            const session = host.loadSync(id);
            if (!session) continue;
            const bytes = host.estimateDecodedBytes(session);
            if (warmBytes + bytes > limits.maxBytes) continue;
            warmBytes += bytes;
            out.set(id, session);
        }
    }
    host.log("info", `[persist] indexed ${host.diskFiles.length} state files; warmed ${out.size} sessions within ${limits.maxBytes} decoded bytes; older states load on demand`);
    return out;
}

/** Single-pass boot (#401): ONE loadAll walk+parse, then the #286
 *  identity migration over the SAME parsed map (no extra directory
 *  walk), then hydration into Sessions. initSessions calls this instead
 *  of migrateLegacyIds()+loadAll(), which walked and parsed the whole
 *  tree twice per start. */
export async function boot(host: PersistHost, limits?: { maxSessions: number; maxBytes: number }): Promise<Map<string, Session>> {
    if (!host.enabled) return new Map();
    const skipLegacyScan =
        host.writerOffActive() &&
        host.shadow?.readsUnified === true &&
        !hasPotentialLegacyJsonFiles(host.sessionsDir, true);
    if (!skipLegacyScan) await host.sweepStaleTemps();
    if (limits) return bootBounded(host, limits, skipLegacyScan);
    if (skipLegacyScan && host.shadow) {
        const out = new Map<string, Session>();
        for (const id of host.shadow.listSessionIds()) {
            if (out.has(id)) continue;
            const session = host.loadSync(id);
            if (session) out.set(id, session);
        }
        return out;
    }
    const loaded = await host.store.loadAll();
    await host.applyLegacyMigration(loaded);
    const out = new Map<string, Session>();
    for (const [id, envelope] of loaded) {
        out.set(id, buildForLoadAll(host, id, envelope.payload));
    }
    // #2960 R2.1 boot union (full mode) — mirrors loadAll: index rows
    // without a legacy file stay enumerable (the index is
    // self-sufficient). bootBounded (limits path) intentionally stays
    // file-based: bounded boot is the cold-start triage path for huge
    // legacy trees. #4942: network backends enumerate through the async
    // twins (the sync facade misses by design there).
    if (host.shadow?.readsUnified) {
        for (const id of host.shadow.listSessionIds()) {
            if (out.has(id)) continue;
            const session = host.loadSync(id);
            if (session) out.set(id, session);
        }
    }
    return out;
}
