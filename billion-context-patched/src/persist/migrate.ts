import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { forgetSessionState } from "./lifecycle.js";
import * as path from "node:path";
import { flatFileNameFor, type PersistedEnvelope } from "acp-kernel/persist";
import { log as loggerLog } from "../logger.js";
import type { Session } from "../session.js";
import {
    MIGRATION_MARKER,
    fileNameMatchesId,
    isStaleTempName,
    relPathFor,
    walkJsonFiles,
    type PersistedSession,
    type PersistHost,
} from "./types.js";
import { buildSession } from "./record.js";
import { withPreoomSnapshot } from "./envelope-io.js";

/** #708/#1080 review: boot NEVER rewrites session file CONTENT. The first
 *  draft re-encoded every legacy plaintext file in place at boot — a mass
 *  format flip that a downgrade (rollback during incident triage) would
 *  meet with "skipping corrupt file" + empty-session resume + overwrite,
 *  silently destroying history. Legacy plaintext files keep loading via
 *  the codec's magic dispatch and convert organically on their next save;
 *  the only thing boot touches is orphaned `.tmp-*` temps from crashed
 *  writes of previous runs (pure deletion of garbage, never content).
 *  #2674 widened the sweep from `.tmp-enc-*` to EVERY `.tmp-*` name so the
 *  atomic content-store companion temps (and the kernel session-write
 *  temps they now sit beside) leave no accumulating orphans. */
export async function sweepStaleTemps(host: PersistHost): Promise<void> {
    let files: string[];
    try {
        files = await walkJsonFiles(host.sessionsDir);
    } catch {
        return;
    }
    for (const file of files) {
        if (isStaleTempName(path.basename(file))) {
            await rm(file, { force: true }).catch(() => {});
        }
    }
}

function markerPath(host: PersistHost): string {
    return path.join(host.sessionsDir, MIGRATION_MARKER);
}

/** One-time migration for the #286 identity change: sessions persisted
 *  under the old derived hash id are re-keyed to the client-provided
 *  conversation value stored in meta.label (which is now the session id
 *  itself). Collisions on the same label keep the most recently saved
 *  record; the losers, and any label already claimed by a new-format
 *  session, are deleted. Records without a label cannot be mapped and are
 *  left in place (they load under their old id but are never requested
 *  again — the new proxy 400s anonymous requests). Self-terminating:
 *  after one pass no loaded id differs from its label. A completion
 *  marker makes it run ONCE EVER (#401): the old code re-scanned the tree
 *  on every boot because unlabeled files are intentionally kept, so the
 *  "one-time" log line repeated forever. */
export async function migrateLegacyIds(host: PersistHost): Promise<void> {
    if (!host.enabled) return;
    if (existsSync(markerPath(host))) return;
    const loaded = await host.store.loadAll();
    await applyLegacyMigration(host, loaded);
}

/** Every on-disk file belonging to this session id, whatever namespace it
 *  sits in. Explicit candidates first (when meta is known), then a shallow
 *  tree walk with loadEnvelope's lazy hash-suffix predicate: a standalone
 *  opener never ran a directory scan, and legacy lanes carry no index row
 *  revealing the protocol, so the walk is the only complete answer there.
 *  Public for the CLI maintenance surface (`bili sessions ls` sizes walk
 *  the same candidate set rm deletes). */
export async function findSessionFiles(
    host: PersistHost,
    id: string,
    meta?: { protocol?: string; upstreamOrigin?: string },
): Promise<string[]> {
    const rels = new Set<string>();
    for (const rel of [
        relPathFor(id, meta?.protocol, meta?.upstreamOrigin),
        relPathFor(id),
        flatFileNameFor(id),
    ]) {
        if (existsSync(path.join(host.sessionsDir, rel))) rels.add(rel);
    }
    const expected = path.basename(relPathFor(id));
    const matches = (base: string): boolean =>
        fileNameMatchesId(base, id, meta?.protocol, meta?.upstreamOrigin) || base.endsWith(`_${expected}`);
    try {
        for (const entry of await readdir(host.sessionsDir, { withFileTypes: true })) {
            if (entry.isFile()) {
                if (matches(entry.name)) rels.add(entry.name);
                continue;
            }
            if (!entry.isDirectory()) continue;
            try {
                for (const f of await readdir(path.join(host.sessionsDir, entry.name), { withFileTypes: true })) {
                    if (f.isFile() && matches(f.name)) rels.add(path.join(entry.name, f.name));
                }
            } catch { /* unreadable subdir: the explicit candidates still cover it */ }
        }
    } catch { /* missing dir: nothing on disk */ }
    return [...rels];
}

async function removeSessionFiles(
    host: PersistHost,
    id: string,
    meta?: { protocol?: string; upstreamOrigin?: string },
): Promise<void> {
    for (const rel of await findSessionFiles(host, id, meta)) {
        await rm(path.join(host.sessionsDir, rel), { force: true }).catch(() => {});
        if (rel.endsWith(".json") && !rel.endsWith(".fb.json")) {
            await rm(path.join(host.sessionsDir, `${rel.slice(0, -".json".length)}.content-store.json`), { force: true }).catch(() => {});
        }
    }
}

/** Remove a legacy session file. The kernel store never deletes (cleanup
 *  is downstream policy), so the path is recomputed here: the namespaced
 *  layout for v2+/v3 files, the _unknown/ fallback, and the flat default
 *  name for pre-envelope v1 files. */
async function removeLegacyFile(host: PersistHost, id: string, session: Session): Promise<void> {
    // #2671 GC parity: when the legacy file goes, the unified sidecar's
    // rows go with it (deleteSession releases CAS refcounts too).
    host.shadow?.remove(id);
    await removeSessionFiles(host, id, session.meta);
}

export async function applyLegacyMigration(
    host: PersistHost,
    loaded: Map<string, PersistedEnvelope<PersistedSession>>,
): Promise<void> {
    // Marker gate lives HERE (not just in migrateLegacyIds) because boot()
    // invokes this directly — unlabeled files are intentionally kept
    // forever, so without the gate the "one-time" pass would re-run and
    // re-log on every single start (#401 root cause 3).
    if (existsSync(markerPath(host))) return;
    const claimed = new Set<string>();
    const byLabel = new Map<string, { id: string; savedAt: number; session: Session }>();
    let unlabeled = 0;
    for (const [id, envelope] of loaded) {
        // #499: anonymous prefix-affinity sessions (#309) carry the shared
        // display label "prefix-affinity" ≠ their pfa- id — they are
        // CURRENT-format, not legacy derived-hash sessions. Migrating them
        // would rekey every pfa session to the single id "prefix-affinity"
        // and DELETE all but the newest sibling on every boot (silent data
        // loss of saved compression state).
        if (id.startsWith("pfa-")) continue;
        const session = buildSession(envelope.payload);
        const label = session.meta.label;
        if (!label) {
            unlabeled++;
            continue;
        }
        if (label === id) {
            claimed.add(id);
            continue;
        }
        const prev = byLabel.get(label);
        if (!prev || envelope.savedAt >= prev.savedAt) {
            if (prev) {
                await removeLegacyFile(host, prev.id, prev.session);
                loaded.delete(prev.id);
            }
            byLabel.set(label, { id, savedAt: envelope.savedAt, session });
        } else {
            await removeLegacyFile(host, id, session);
            loaded.delete(id);
        }
    }
    let rekeyed = 0;
    for (const [label, { id, session }] of byLabel) {
        if (claimed.has(label)) {
            await removeLegacyFile(host, id, session);
            loaded.delete(id);
            continue;
        }
        session.id = label;
        const rekeyProof = session.revisionEpoch; // #4788 D2
        const rekeyRec: { v: PersistedSession | null } = { v: null };
        await withPreoomSnapshot(host, label, session.meta, () => host.store.writeNow(label, () => { const r = host.buildRecordForSave(session); rekeyRec.v = r; return r; }));
        if (rekeyRec.v) host.noteMetaFp(label, rekeyRec.v.metadata ?? {}); // #5506: rekey rewrite landed
        host.noteDurable(label, rekeyProof); // rekey rewrite landed
        // #3049: direct write bypassing guardedBuild — the boot rekey
        // rewrites envelopes without the sidecar ingest, so any prior
        // ownership token for this id is stale.
        host.ownCommit.delete(label);
        await removeLegacyFile(host, id, session);
        const envelope = loaded.get(id);
        if (envelope) {
            loaded.set(label, { ...envelope, id: label, payload: { ...envelope.payload, id: label } });
        }
        loaded.delete(id);
        claimed.add(label);
        rekeyed++;
    }
    try {
        mkdirSync(host.sessionsDir, { recursive: true });
        writeFileSync(markerPath(host), String(Date.now()), "utf8");
    } catch {
        // Read-only dir — migration re-runs next boot (it is idempotent).
    }
    if (rekeyed || unlabeled) {
        loggerLog("info", `[persist] one-time migration (#286): rekeyed ${rekeyed} legacy session(s), left ${unlabeled} unlabeled legacy file(s) in place`);
    }
}

/** True when the unified SQLite store is authoritative (sqlite/full mode), not shadow-only. */
export function isUnifiedAuthoritative(host: PersistHost): boolean {
    return host.replicasAvailable() && host.storageMode === "full";
}

/** Synchronously remove ONLY the SQLite rows for a session without touching legacy disk files. */
export function unifiedRemoveOnly(host: PersistHost, id: string): boolean {
    if (!host.replicasAvailable()) return false;
    const had = host.liveShadow().sessionUpdatedAt(id) !== null;
    if (!had) return false;
    host.durabilityArms.delete(id);
    host.liveShadow().remove(id);
    forgetSessionState(host, id);
    return true;
}

/** #3928: user-facing single-session deletion (`bili sessions rm`). The
 *  same supported path the boot rekey/dedup uses, exposed standalone:
 *  unified sidecar rows FIRST (deleteSession cascades every table and
 *  releases CAS refcounts incl. media; pinned checkpoints survive by
 *  design), then the legacy files. Safe to call from a process where no
 *  proxy runs and nothing is resident in memory — that is exactly the
 *  point. */
export async function removeSession(host: PersistHost, id: string): Promise<{ envelopeFound: boolean; unifiedHadRows: boolean }> {
    host.durabilityArms.delete(id); // #6780 P0 (review F5): no arm for a dead session
    // Resolve identity from whichever side knows it: the unified row
    // carries protocol+origin even when the JSON tree is already gone,
    // and the envelope carries them when only the tree survives.
    let meta: { protocol?: string; upstreamOrigin?: string } | undefined;
    const unifiedAvailable = host.replicasAvailable();
    if (unifiedAvailable) {
        try {
            const row = host.liveShadow().sessionIdentity(id);
            if (row && (row.protocol || row.origin)) meta = { protocol: row.protocol, upstreamOrigin: row.origin };
        } catch { /* sidecar degraded mid-call: fall back to tree-only probing */ }
    }
    const envelope = host.loadEnvelope(id, meta);
    if (envelope) meta = { ...meta, ...envelope.payload.meta };
    const unifiedHadRows = unifiedAvailable && host.liveShadow().sessionUpdatedAt(id) !== null;
    const files = await findSessionFiles(host, id, meta);
    if (unifiedAvailable) host.liveShadow().remove(id);
    await removeSessionFiles(host, id, meta);
    forgetSessionState(host, id);
    return { envelopeFound: files.length > 0 || envelope !== null, unifiedHadRows };
}
