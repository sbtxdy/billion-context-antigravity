import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import * as path from "node:path";
import type { MessageContentStore } from "acp-kernel";
import { renameWithRetrySync } from "../fs-retry.js";
import { contentStorePinned } from "../knobs.js";
import { VERSION } from "../version.js";
import {
    LazyBlockContents,
    isDroppedContentStore,
    isDroppedMetadata,
    lazyContentStore,
    lazyMetadata,
} from "../session-lazy.js";
import type { Session } from "../session.js";
import { canonicalJson } from "../cache-ledger-shared.js";
import {
    contentStoreRelPathFor,
    durableWriteFile,
    fileNameMatchesId,
    type PersistHost,
} from "./types.js";
import { boundedFoldedSnapshot } from "./record.js";
import { readBlockSnapshot } from "./load.js";

/** #4788 phase 2: candidate on-disk locations of id's content-store
 *  envelope, in probe order — the winning source's canonical sidecar
 *  (#3399/#3765: first, because adoption rewrites meta.upstreamOrigin to
 *  the requesting route during loadSync, so rels[0] targets that route's
 *  sidecar and a degraded current-route twin with a valid-but-incomplete
 *  CCR would otherwise shadow the winning ledger's originals → DIGEST
 *  DRIFT; a .fb.json fallback source keeps its <base>.content-store.json
 *  name), then the rel-path candidates, then every .json file on disk
 *  whose name matches the id. BOTH consumers must go through this —
 *  readContentStoreRels (parse) and contentStoreLanded (existence proof)
 *  — so the drop gate can never go positive on a path the reader would
 *  not consult. */
function candidateContentStorePaths(host: PersistHost, id: string, rels: string[]): string[] {
    const source = host.sourceFiles.get(id);
    const sourceCcr = source
        ? (source.endsWith(".fb.json")
            ? `${source.slice(0, -".fb.json".length)}.content-store.json`
            : `${source.slice(0, -".json".length)}.content-store.json`)
        : null;
    return [...new Set([
        ...(sourceCcr ? [sourceCcr] : []),
        ...rels.map((rel) => path.join(host.sessionsDir, rel)),
        ...host.diskFiles.filter((file) => fileNameMatchesId(path.basename(file), id))
            .map((file) => file.replace(/\.json$/, ".content-store.json")),
    ])];
}

function readContentStoreRels(host: PersistHost, id: string, rels: string[]): MessageContentStore | null {
    if (!host.enabled) return null;
    for (const file of candidateContentStorePaths(host, id, rels)) {
        let buf: Buffer;
        try {
            buf = readFileSync(file);
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
            if (!host.boundedReads) {
                host.log("warn", `[persist] content store for ${id} unreadable, starting fresh: ${String(err)}`);
                return null;
            }
            throw new Error(`Content store for ${id} cannot be read; refusing to replace its originals`, { cause: err });
        }
        try {
            const text = buf.toString("utf8");
            const parsed = JSON.parse(text) as MessageContentStore;
            if (parsed && typeof parsed === "object" && parsed.version === 1
                && parsed.byHash && typeof parsed.byHash === "object"
                && parsed.byRef && typeof parsed.byRef === "object") {
                return parsed;
            }
            throw new Error(`Content store for ${id} is malformed; refusing to replace its originals`);
        } catch (err) {
            if (!host.boundedReads) {
                host.log("warn", `[persist] content store for ${id} unreadable, starting fresh: ${String(err)}`);
                return null;
            }
            throw new Error(`Content store for ${id} unreadable; refusing to replace its originals`, { cause: err });
        }
    }
    return null;
}

/** #1097: load the session's kernel content-store envelope (namespaced
 *  path first, then the _unknown/ fallback — same probe order as
 *  loadEnvelope). Bounded server startup refuses corrupt originals;
 *  legacy direct callers retain their warned fresh-store fallback. */
export function loadContentStore(host: PersistHost, session: Session): MessageContentStore | null {
    return readContentStoreRels(host, session.id, [
        contentStoreRelPathFor(session.id, session.meta.protocol, session.meta.upstreamOrigin),
        contentStoreRelPathFor(session.id),
    ]);
}

/** Id+meta variant for replica freeze/restore (#2671 review 6): the
 *  checkpoint path has no live Session object, only the frozen record's
 *  meta — same rel-path candidates, same parse-and-degrade semantics. */
export function contentStoreById(
    host: PersistHost,
    id: string,
    meta?: { protocol?: string; upstreamOrigin?: string } | null,
): MessageContentStore | null {
    return readContentStoreRels(host, id, [
        contentStoreRelPathFor(id, meta?.protocol, meta?.upstreamOrigin),
        contentStoreRelPathFor(id),
    ]);
}

/** #1097: persist the content-store envelope when dirty; an emptied store
 *  (rebase reset) deletes the file. Payload-first: runs BEFORE the session
 *  state write so a crash mid-save leaves at worst a retrieve miss, never
 *  a placeholder whose original is gone.
 *
 *  Atomic (#2674): the envelope goes to a unique .tmp-* sibling in the SAME
 *  directory (same volume ⇒ rename is atomic) and is renamed onto the
 *  destination — mirroring the kernel StateStore.writeInner discipline. A
 *  crash mid-write orphans the temp (swept at next boot, #2674) instead of
 *  truncating the live envelope, which loadContentStore would treat as
 *  "malformed, starting fresh" and silently drop every stored original. On
 *  any failure the temp is unlinked and contentStoreDirty re-set so the next
 *  save retries; the previous envelope stays byte-identical. */
export function saveContentStore(host: PersistHost, session: Session): boolean {
    if (!host.enabled || !session.contentStoreDirty) return true;
    const rel = contentStoreRelPathFor(session.id, session.meta.protocol, session.meta.upstreamOrigin);
    const abs = path.join(host.sessionsDir, rel);
    const tmp = path.join(path.dirname(abs), `.tmp-${path.basename(abs, ".json")}-${process.pid}-${host.tmpSeq++}`);
    try {
        if (!session.contentStore || Object.keys(session.contentStore.byRef).length === 0) {
            rmSync(abs, { force: true });
            session.contentStoreDirty = false;
            return true;
        }
        if (host.writerOffActive()) {
            // #2960 Phase 3 extension: the off switch covers the CCR
            // content-store sidecar as well — in effective-full mode
            // the unified ccr mirror (ingested by this same save's
            // builder, which runs right after this gate returns) is the
            // durable copy, and contentStoreOf() reads it first, so the
            // file is never consulted. contentStoreDirty is cleared for
            // the same reason: this save drops the resident store right
            // after the ingest (dropResidentContentStore), and a stale
            // dirty=true with contentStore=null would make a later
            // writer-resume save hit the emptied-store branch and
            // DELETE the sidecar file while the table may be dead.
            // Convergence after a writer-resume comes from the kernel
            // re-adopting its in-memory store on the next turn.
            session.contentStoreDirty = false;
            return true;
        }
        mkdirSync(path.dirname(abs), { recursive: true });
        const text = JSON.stringify(session.contentStore);
        durableWriteFile(tmp, text, 0o600);
        renameWithRetrySync(tmp, abs);
        session.contentStoreDirty = false;
        return true;
    } catch (err) {
        try { rmSync(tmp, { force: true }); } catch { /* best-effort: a stuck temp is swept at next boot */ }
        session.contentStoreDirty = true;
        host.log("warn", `[persist] content-store write failed for ${session.id}: ${err instanceof Error ? err.message : String(err)}`);
        return false;
    }
}

/** #3050 R3 ②a: once a save has captured the raw tail (envelope + the
 *  unified messages table via the ⑤ rawTail override), an idle session
 *  keeps only the bounded folded view resident — the exact shape a
 *  restart restores (buildSession stamps lastMessagesFolded). Mid-turn
 *  saves (inFlight > 0) keep the raw tail: the live turn may still read
 *  it, and snapshotMessages re-arms the raw copy on the next request. */
export function foldResidentTail(session: Session): void {
    if (session.inFlight > 0) return;
    const raw = session.lastMessages;
    if (!raw || raw.length === 0) return;
    session.lastMessages = boundedFoldedSnapshot(session);
    session.lastMessagesFolded = true;
}

/** #5506: the EXACT metadata shape buildRecord persists ({...live,
 *  biliVersion, storageMode}) — the fold gate must compare like-for-like:
 *  the proven disk bytes carry the version/mode stamps the live object
 *  lacks, so fingerprinting the bare live object would never match.
 *  storageMode MUST be this instance's liveStorageStamp — the very value
 *  guardedBuild stamps into every record — not the process-wide
 *  effectiveFileStorageMode(): with several store instances alive (tests,
 *  or a lane switch mid-process) the process peek can point at ANOTHER
 *  instance's mode and the fingerprints could never agree. */
function persistedMetadataView(host: PersistHost, session: Session): Record<string, unknown> {
    return { ...(session.metadata as Record<string, unknown>), biliVersion: VERSION, storageMode: host.liveStorageStamp };
}

/** #5506: stable identity of a persisted-shape metadata view — JSON-normalized
 *  (dates → strings, undefined dropped: mirrors what persistence does) then
 *  key-sorted canonicalized (field order must not matter across a disk
 *  round-trip). An unserializable view yields a unique sentinel so the gate
 *  fails CLOSED (skip the fold), never open. */
function metaFingerprint(view: Record<string, unknown>): string {
    try {
        return createHash("sha256").update(canonicalJson(JSON.parse(JSON.stringify(view))), "utf8").digest("hex");
    } catch {
        return "\u0000unhashable-" + Math.random().toString(36).slice(2);
    }
}

/** #5805: the persisted-shape metadata fingerprint is consumed by exactly
 *  one gate — dropResidentMetadata's #5506 fold proof — and index-only
 *  persistence never folds that field (there is no envelope copy to
 *  re-materialize from). Hashing the whole metadata record with SHA-256 on
 *  every save is therefore dead weight in that lane; both stay in step
 *  here so a lane flip can never leave the fold gate comparing a stale
 *  proof. */
export function noteMetaFp(host: PersistHost, id: string, metadata: Record<string, unknown>): void {
    if (host.writerOffActive()) return;
    host.committedMetaFp.set(id, metaFingerprint(metadata));
}

/** #3050 R3 ②c: after a successful save, an idle session's metadata
 *  record (fold anchors, cache ledger, lineage — the reconciliation
 *  bookkeeping that dominates long sessions) folds to a transparent
 *  lazy proxy; any access re-materializes the persisted shape (the
 *  exact record a restart would restore). Same refusal semantics as
 *  ②b: an unrecoverable drop throws instead of going empty. */
export function dropResidentMetadata(host: PersistHost, session: Session): void {
    // #5805: an index-only save never writes the envelope, so the lazy
    // proxies below can only re-materialize from a copy OLDER than memory
    // (or from the unified index at full cost) — dropping here buys no
    // safety and costs a re-read on every subsequent turn. Stay resident.
    if (host.writerOffActive() || session.inFlight > 0 || !host.enabled) return;
    if (isDroppedMetadata(session.metadata)) return;
    if (Object.keys(session.metadata).length === 0) return;
    // #5506: fold ONLY when the disk copy provably carries these exact
    // bytes — the proxy below re-materializes from disk alone, so any
    // unsaved mutation (a direct write without markDirty, which bumps no
    // revision and defeats the durableRevision equality gate upstream)
    // would be silently orphaned by the fold. Divergence or no local
    // proof yet keeps the record resident until a save carries it.
    const proven = host.committedMetaFp.get(session.id);
    if (proven === undefined || proven !== metaFingerprint(persistedMetadataView(host, session))) return;
    // Hand-built sessions (tests, seeds) may carry no meta — the lazy
    // loader degrades to the id-only lookup, same as a protocol-less file.
    const meta = session.meta ?? undefined;
    // #4739: one narrow read per field instead of a full-session rebuild.
    session.metadata = lazyMetadata(session.id, { protocol: meta?.protocol, upstreamOrigin: meta?.upstreamOrigin }, (id, m) => {
        return host.loadResidentFields(id, m, { metadata: true })?.metadata ?? null;
    });
}

/** #3050 R3 ②b: after a successful save, an idle session's block
 *  contents fold away too — the envelope (or the unified index) is the
 *  authoritative copy, and the next touch re-materializes through the
 *  store-bound loader (one disk read per burst). Mid-turn saves keep the
 *  resident set; sessions that never persisted keep their plain map. */
export function dropResidentBlockContents(host: PersistHost, session: Session): void {
    // #5805: same index-only rule as dropResidentMetadata — the envelope
    // this proxy would read back from is stale by construction.
    if (host.writerOffActive() || session.inFlight > 0 || !host.enabled) return;
    const existing = session.blockContents;
    if (existing instanceof LazyBlockContents) {
        existing.drop();
        return;
    }
    if (existing.size === 0) return;
    // #4739: one narrow read per field instead of a full-session rebuild.
    const id = session.id;
    const meta = { protocol: session.meta.protocol, upstreamOrigin: session.meta.upstreamOrigin };
    const lazy = new LazyBlockContents(
        id, meta,
        (key, route) => host.loadResidentFields(key, route, { blockContents: true })?.blockContents ?? null,
        (blockId) => readBlockSnapshot(host, id, blockId, meta),
        (blockId, signal) => host.enabled && host.shadow?.readsUnified && host.residentFieldsForBuild?.id !== id &&
            host.ownCommit.get(id)?.written && !host.legacyAliases.has(id)
            ? host.shadow.prefetchBlockFor(id, blockId, signal)
            : Promise.resolve(false),
    );
    lazy.drop();
    session.blockContents = lazy;
}

/** #4788 phase 2, landing proof for dropResidentContentStore: mirrors the
 *  lazy loader's candidate set (unified ccr mirror first, then the same
 *  sidecar paths readContentStoreRels probes) and answers "will the next
 *  touch find data?" WITHOUT parsing — the mirror read is one narrow index
 *  fetch, the rest is pure existence checks. Conservative by design: any
 *  uncertainty keeps the store resident. */
export function contentStoreLanded(
    host: PersistHost,
    id: string,
    meta?: { protocol?: string; upstreamOrigin?: string } | null,
): boolean {
    if (host.unifiedCcrFor(id) !== null) return true;
    // Same candidate set the lazy loader probes (candidateContentStorePaths);
    // existence checks only, no parsing.
    for (const p of candidateContentStorePaths(host, id, [
        contentStoreRelPathFor(id, meta?.protocol, meta?.upstreamOrigin),
        contentStoreRelPathFor(id),
    ])) {
        try { if (existsSync(p)) return true; } catch { /* probe only */ }
    }
    return false;
}

/** #4788 phase 2 (owner decision 2026-10-31, discussion #3916-E): the CCR
 *  content store folds away too — by the time this runs its last growth has
 *  provably landed (durableRevision gate above + contentStoreDirty veto,
 *  because adoptContentStore marks dirty exactly when refs appear), so the
 *  non-empty originals live in the unified ccr mirror and/or the
 *  .content-store.json sidecar (payload-first write order, #2674). The proxy
 *  is never undefined while held: saveContentStore, the ingest's ccr_json /
 *  ccr_entries, fork records and publicSnapshotStoredRefs all see the full
 *  set transparently — only RAM goes quiet, one narrow read per burst.
 *  BILI_SESSION_CONTENT_STORE_PIN restores the previous always-resident
 *  behavior for operators who want it. */
export function dropResidentContentStore(host: PersistHost, session: Session): void {
    // #5805: index-only saves leave the envelope stale; the lazy CCR
    // loader would restore from the unified mirror at a full read cost
    // while the resident set is already the freshest copy.
    if (host.writerOffActive() || session.inFlight > 0 || !host.enabled) return;
    if (isDroppedContentStore(session.contentStore)) return;
    if (session.contentStoreDirty) return; // unsaved growth stays resident until its own save settles
    if (contentStorePinned()) return;     // owner escape hatch
    const store = session.contentStore;
    if (!store || Object.keys(store.byRef).length === 0) return; // nothing to fold
    const meta = session.meta ?? undefined;
    if (!host.contentStoreLanded(session.id, meta)) {
        // No provably-landed copy on disk — folding would make the next
        // touch throw where a resident set still exists. Fork children are
        // the canonical case: their store rides in the ENVELOPE's
        // forkContentStore with no sidecar of their own; staying resident
        // costs a few KB at fork time. The lazy loader below has exactly
        // these two sources, so prove one of them before dropping RAM.
        return;
    }
    session.contentStore = lazyContentStore(session.id, (id) =>
        host.unifiedCcrFor(id)
        ?? host.contentStoreById(id, { protocol: meta?.protocol, upstreamOrigin: meta?.upstreamOrigin }));
}
