import { existsSync, statSync } from "node:fs";
import * as path from "node:path";
import { flatFileNameFor, type PersistedEnvelope } from "acp-kernel/persist";
import { restampContentStore, restampRefsToLedger, type CompressionState } from "acp-kernel";
import { mergeState } from "../state-hydration.js";
import { LazyBlockContents, blockContentSnapshot, isDroppedMetadata, type BlockContent } from "../session-lazy.js";
import type { Session } from "../session.js";
import { confirmColdRead } from "../storage/block-prefetch.js";
import { orphanContents } from "../storage/shadow.js";
import { toLegacyLike, type LegacySessionLike } from "../storage/ingest.js";
import {
    STALE_COLD_LOAD_WARN_MIN,
    fileNameMatchesId,
    hostLabel,
    relPathFor,
    walkJsonFilesSync,
    type PersistedSession,
    type PersistHost,
} from "./types.js";
import {
    buildRecord,
    buildSession,
    hasNegativePersistedTokens,
    restoreBlockContents,
    viewToRecord,
} from "./record.js";
import { readEnvelopeFile } from "./envelope-io.js";

// A canonical file may be locked when a later save lands. Neither the
// boot-time directory index nor an unchanged canonical stat sees that spill.
function envelopePair(file: string): [string, string] {
    const base = file.replace(/(?:\.fb)?\.json$/, "");
    return [base + ".json", base + ".fb.json"];
}

function indexedRoute(protocol: unknown, origin: unknown) {
    if (protocol !== "google" && protocol !== "anthropic" && protocol !== "openai" && protocol !== "responses") return;
    return { protocol, upstreamOrigin: typeof origin === "string" ? origin : undefined };
}

/** #3399: cross-route ledger recovery. The conversation id is the identity;
 *  the host prefix in the filename is display metadata derived from the
 *  request's upstream origin (#280/#286 — those mutate mid-conversation).
 *  A provider switch therefore leaves the fold ledger under its OLD route
 *  name while the probes below target only the NEW one — the cold load
 *  returns empty state and the client re-sends the full unfolded history
 *  (refold from scratch, or a local 413 once the core text exceeds the
 *  doomed-probe gate). Collect every same-protocol file whose name carries
 *  this id's sha suffix — the computed exact-route name always (covers
 *  files created after boot, which the walked index lacks), plus the
 *  walked siblings — and pick the winner by fold progress: requests, then
 *  nextBlockId, mirroring staleDiskPayload's clobber guard. Counters
 *  measure how much folded history a copy carries; savedAt only records
 *  who last touched disk and would crown a fresh-but-empty twin, so it is
 *  tie-break material at best. Canonical/spill (.fb.json) pairs reconcile
 *  to their freshest copy first (kernel loadAll convention); corrupt
 *  members still quarantine per #3157; a pool with no surviving member is
 *  a miss and falls through to the legacy probes below. */
function loadNamespacedPool(
    host: PersistHost,
    id: string,
    meta: { protocol: string; upstreamOrigin?: string },
): PersistedEnvelope<PersistedSession> | null {
    const proto = meta.protocol;
    const dir = path.join(host.sessionsDir, proto);
    const exact = path.join(dir, path.basename(relPathFor(id, proto, meta.upstreamOrigin)));
    const candidates = new Set<string>(envelopePair(exact));
    const suffix = `_${path.basename(relPathFor(id))}`;
    for (const file of host.diskFiles) {
        const base = path.basename(file);
        if (base.endsWith(".content-store.json")) continue;
        if (path.dirname(file) !== dir || !envelopePair(base)[0].endsWith(suffix)) continue;
        for (const paired of envelopePair(file)) candidates.add(paired);
    }
    const valid = new Map<string, { file: string; env: PersistedEnvelope<PersistedSession> }>();
    for (const file of candidates) {
        if (!existsSync(file)) continue;
        const env = readEnvelopeFile(host, file, id);
        if (!env) continue;
        const savedProtocol = env.payload.meta?.protocol ?? env.payload.protocol;
        if (savedProtocol && savedProtocol !== proto) continue;
        const key = envelopePair(file)[0];
        const prior = valid.get(key);
        if (!prior || (env.savedAt ?? 0) > (prior.env.savedAt ?? 0)) valid.set(key, { file, env });
    }
    if (valid.size === 0) return null;
    const winner = [...valid.values()].sort((a, b) => {
        const ra = a.env.payload.stats?.requests ?? a.env.payload.requests ?? 0;
        const rb = b.env.payload.stats?.requests ?? b.env.payload.requests ?? 0;
        if (ra !== rb) return rb - ra;
        const na = a.env.payload.state?.nextBlockId ?? 0;
        const nb = b.env.payload.state?.nextBlockId ?? 0;
        if (na !== nb) return nb - na;
        if (a.file === exact) return -1;
        if (b.file === exact) return 1;
        return (b.env.savedAt ?? 0) - (a.env.savedAt ?? 0);
    })[0];
    host.sourceFiles.set(id, winner.file);
    if (winner.file !== exact) {
        host.log("info", `[persist] restored ${id} from another upstream route (${path.basename(winner.file)}; ${winner.env.payload.stats?.requests ?? winner.env.payload.requests ?? 0} requests) under protocol ${proto} (#3399)`);
    }
    return winner.env;
}

/** Share the envelope candidate index, including cold and namespaced files,
 *  between ordinary loads and read-only block probes. */
function ensureEnvelopePaths(host: PersistHost): void {
    if (!host.diskFilesSeeded && host.shadow) {
        host.diskFiles = [
            ...walkJsonFilesSync(host.sessionsDir),
            ...(existsSync(`${host.sessionsDir}-cold`) ? walkJsonFilesSync(`${host.sessionsDir}-cold`) : []),
        ].filter((f) => !path.basename(f).endsWith(".content-store.json"));
        host.diskFilesSeeded = true;
    }
}

/** Shared envelope probe for the sync read paths. When the request names
 *  a protocol, the namespaced files for this id form ONE candidate pool
 *  (#3399 — see loadNamespacedPool); on pool miss (or without protocol
 *  meta) the probes fall back to the _unknown/ location, letting the
 *  kernel store layer also check its discovered map and the flat legacy
 *  name. */
export function loadEnvelope(
    host: PersistHost,
    id: string,
    meta?: { protocol?: string; upstreamOrigin?: string },
): PersistedEnvelope<PersistedSession> | null {
    if (meta?.protocol) {
        const pooled = loadNamespacedPool(host, id, { protocol: meta.protocol, upstreamOrigin: meta.upstreamOrigin });
        if (pooled) return pooled;
    }
    const livePaths = new Set([
        path.join(host.sessionsDir, relPathFor(id, meta?.protocol, meta?.upstreamOrigin)),
        path.join(host.sessionsDir, relPathFor(id)),
        path.join(host.sessionsDir, flatFileNameFor(id)),
    ]);
    for (const name of livePaths) {
        const [canonical, spill] = envelopePair(name);
        const main = existsSync(canonical) ? readEnvelopeFile(host, canonical, id) : null;
        const extra = existsSync(spill) ? readEnvelopeFile(host, spill, id) : null;
        if (extra && (!main || extra.savedAt > main.savedAt)) {
            host.sourceFiles.set(id, spill);
            return extra;
        }
        if (main) {
            host.sourceFiles.set(id, canonical);
            return main;
        }
    }
    // #3931 step 3: network backends make the envelope the sync read
    // path — their viewFor/importRecord sync facades always miss, so
    // bare-id loads must find namespaced files without a bootBounded
    // walk. Seeded once, sync. ANY unified mode (#3769 flake): on the
    // sqlite path viewFor usually hits, but a bare-id load whose index
    // row is not there yet (fresh store over an existing dir, row still
    // in an in-flight chain) must still hydrate the pooled envelope off
    // disk — without this the legacy fallback silently returns null and
    // the session looks nonexistent until a full boot walk.
    ensureEnvelopePaths(host);
    // A bounded boot does not seed the kernel's discovered-path map.
    // Probe indexed paths lazily, live before cold, and reject corrupt
    // matching files instead of silently resuming with empty fold state.
    const expected = path.basename(relPathFor(id, meta?.protocol, meta?.upstreamOrigin));
    const candidates = host.diskFiles.filter((file) => fileNameMatchesId(path.basename(file), id, meta?.protocol, meta?.upstreamOrigin)
        || (!meta?.protocol && path.basename(file).endsWith(`_${expected}`)));
    for (const file of candidates) {
        if (!existsSync(file)) continue;
        const envelope = readEnvelopeFile(host, file, id);
        if (envelope) {
            host.sourceFiles.set(id, file);
            return envelope;
        }
    }
    const alias = host.legacyAliases.get(id);
    if (alias) {
        const envelope = readEnvelopeFile(host, alias.file, alias.id);
        if (envelope && (!meta?.protocol || envelope.payload.meta?.protocol === meta.protocol)) {
            host.sourceFiles.set(id, alias.file);
            return { ...envelope, id, payload: { ...envelope.payload, id } };
        }
    }
    // Writes and the legacy bulk boot also maintain the kernel's compact
    // discovered-path index. Preserve those lookups without bulk loading.
    return host.store.loadSync(id, relPathFor(id, meta?.protocol, meta?.upstreamOrigin));
}

/** #3399: a cold load that recovered a session from a file NOT on the
 *  requested route must adopt the requesting route's upstream origin —
 *  getSession's fill-if-absent merge cannot override a stale-but-present
 *  origin, and without adoption every subsequent save re-forks under the
 *  old host name (the degraded twin survives, the restored ledger never
 *  converges onto the live route). Adopting makes the next save rewrite
 *  the current-route file with the full content. Only the origin is
 *  adopted: the protocol of a surviving candidate already equals the
 *  request's (pool isolation / alias re-check), and label/title stay put
 *  — they are identity, not route. */
function adoptRequestedRoute(
    host: PersistHost,
    id: string,
    session: Session,
    meta?: { protocol?: string; upstreamOrigin?: string },
): void {
    if (!meta?.protocol || !meta.upstreamOrigin) return;
    const src = host.sourceFiles.get(id);
    if (!src || src === path.join(host.sessionsDir, relPathFor(id, meta.protocol, meta.upstreamOrigin))) return;
    if (session.meta.upstreamOrigin === meta.upstreamOrigin) return;
    session.meta.upstreamOrigin = meta.upstreamOrigin;
    host.log("info", `[persist] adopted route ${hostLabel(meta.upstreamOrigin)} for ${id} restored from ${path.basename(src)} (#3399)`);
    host.scheduleSave(session);
}

/** #3573: make the lazy-load moment observable. This is where persisted
 *  state re-enters memory after a restart or eviction; logging what it
 *  actually carried turns "the session came back raw" from a post-mortem
 *  guess into a one-line diagnosis. refs>0 with zero blocks is the
 *  incident signature (#3573): identity loaded but every fold missing, so
 *  the full history replays and preflight must rebuild from scratch.
 *  compressions (state.stats.compressionCount) disambiguates that
 *  signature in one grep: >0 proves compression ran in this session's
 *  lifetime, so zero blocks means folds existed and are now missing
 *  (investigate); 0 means the session was likely never folded (raw replay
 *  is its normal shape). (#2734 removed the last writer of the legacy
 *  stats.tokensSaved counter — reading it here logged a dead 0 and broke
 *  exactly this disambiguation, so the diagnostic now reads the kernel's
 *  live counter instead.) The warn stays broad on purpose — a loss mode
 *  that erases stats must not be able to go silent again. */
function logColdLoad(host: PersistHost, id: string, source: string, session: Session, savedAt?: number): void {
    const refs = Object.keys(session.state.messageRefs.byRef ?? {}).length;
    const blocks = session.state.blocks.length;
    const active = session.state.blocks.filter((b) => b.active).length;
    const compressions = session.state.stats?.compressionCount ?? 0;
    const ageMin = savedAt ? Math.round(Math.max(0, Date.now() - savedAt) / 60000) : undefined;
    host.log("info", `[persist] cold-loaded ${id} from ${source}: ${refs} ref(s), ${blocks} block(s) (${active} active), baseline ${session.stats.lastInputTokens} tok, compressions ${compressions}${ageMin !== undefined ? `, savedAt ~${ageMin} min ago` : ""}`);
    if (refs > 0 && blocks === 0) {
        if (compressions > 0) {
            host.log("warn", `[persist] ${id} loaded with ${refs} mapped ref(s) but NO persisted blocks (compressions=${compressions}) — the folded history will replay raw and preflight must rebuild from scratch (#3573)`);
        } else {
            host.log("info", `[persist] ${id} loaded with ${refs} mapped ref(s) and 0 blocks (compressions=0, never folded)`);
        }
    }
    // #5408: a STALE view on a session that DID compress is the incident
    // signature — its fold state predates turns that happened while the
    // session was invisible to the proxy, so preflight judges against a
    // baseline far behind the live surface (123K persisted vs 542K
    // measured in the incident). Warn once per cold load.
    if (savedAt !== undefined && ageMin !== undefined && ageMin > STALE_COLD_LOAD_WARN_MIN && compressions > 0) {
        host.log("warn", `[persist] ${id} cold-loaded view is ~${ageMin} min old (savedAt ${new Date(savedAt).toISOString()}) with ${compressions} prior compression(s) — the served fold state predates unseen turns; expect preflight pressure to catch up sharply when traffic resumes (#5408)`);
    }
}

/** Shared post-load fixups for the unified read path: rebuilds the
 *  Session from a store view (viewToRecord → buildSession, the same
 *  forward-compat pass as a legacy load) and applies the #408 clamp
 *  rewrite. */
function afterLoad(host: PersistHost, id: string, view: LegacySessionLike, readOnly = false): Session {
    const record = viewToRecord(view);
    const session = buildSession(record);
    if (readOnly) return session;
    // #4788 D2: a cold load IS a disk proof of this live revision.
    host.noteDurable(id, session.revisionEpoch);
    if (hasNegativePersistedTokens(record)) {
        host.scheduleSave(session);
        host.log("info", `[persist] clamped negative token stats on reload for ${id} (#408)`);
    }
    // #4316 layer 3 PR3/3 + #5608-D (owner ruling 2026-11-06): the
    // citation-space alignment NO LONGER runs here. Aligning at cold
    // load renumbered every ref at every restart and made the FIRST
    // post-restart round re-bill the whole cached prefix (the A-shape of
    // #5608, e.g. "restamped=1156"). Alignment now DEFERS to the next
    // successful fold of this session — its history rewrite already
    // breaks the prefix once, so the renumbering rides that boundary
    // free, and sessions that never fold pay nothing ever. The commit
    // site (stream.ts fold path) sets session.pendingLedgerAlign;
    // scheduleSave consumes it and calls maybeRestampToLedger BEFORE any
    // build/write serializes state. Until then the outbound bytes stay
    // byte-identical to what the provider already cached. Post-fold
    // arrivals keep minting counter refs until alignment (fresh numbers,
    // no collision), exactly like pre-alignment master. Envelope-only
    // loads (no rows) skip honestly via the guard inside.
    logColdLoad(host, id, "unified store", session, record.savedAt);
    return session;
}

/** Unified-first view load (full mode). Null on miss. */
export function loadUnified(host: PersistHost, id: string): LegacySessionLike | null {
    return host.shadow ? host.shadow.viewFor(id) : null;
}

/** Synchronous reload of a single session. Used on a memory miss (after
 *  LRU eviction). Sync fs is acceptable here because a miss is rare and
 *  reads a single small file (~1ms). Returns null if missing/corrupt or the
 *  body id does not match what we asked for. */
export function loadSync(
    host: PersistHost,
    id: string,
    meta?: { protocol?: string; upstreamOrigin?: string },
    opts?: { readOnly?: boolean },
): Session | null {
    if (!host.enabled) return null;
    const readOnly = opts?.readOnly === true;
    // #4788 D2: retire any durable-revision stamp belonging to a PREVIOUS
    // object generation of this id — a fresh cold load re-proves its own
    // copy below (stamps must never vouch across generations). Read-only
    // dashboard/report queries never replace the live generation.
    if (!readOnly) host.durableRevision.delete(id);
    if (host.shadow?.readsUnified) {
        const unified = loadUnified(host, id);
        if (unified) {
            // #4216/#4370 defensive cold-load sync: the freeze shapes are
            // wider than the orphan fingerprint — a journal-write failure
            // or an async-backend importRecord miss freezes the index with
            // NO retained orphan contents in the view. Probe the envelope
            // once per cold load and let PROGRESS, not shape, decide
            // (requests strictly greater, or equal with a greater fold
            // cursor — the freshness proxy owner-ruled for cross-writer
            // generations, #4323): a strictly-ahead envelope can only be
            // the newer generation, never a rollback; equal/behind keeps
            // the index authoritative. Cold loads are rare (process
            // restart) — the one read+parse buys complete recovery
            // (#3128 availability over performance).
            const route = meta?.protocol ? meta : indexedRoute(unified.meta.protocol, unified.meta.upstreamOrigin);
            const envelope = host.loadEnvelope(id, route ?? meta);
            if (envelope) {
                const indexedRequests = Number(unified.stats.requests ?? 0);
                const envRequests = Number(envelope.payload.stats?.requests ?? 0);
                const ahead = envRequests > indexedRequests ||
                    (envRequests === indexedRequests && Number(envelope.payload.state?.nextBlockId ?? 0) > unified.state.nextBlockId);
                if (ahead) {
                    const recovered = buildSession(envelope.payload);
                    if (readOnly) return recovered;
                    host.log("info", `[persist] recovering ${id} from a strictly-ahead envelope on cold load (index requests ${indexedRequests}, envelope ${envRequests}${orphanContents(unified) ? ", orphan-frozen index" : ""})`);
                    return afterLoad(host, id, host.shadow.importRecord(envelope.payload) ?? toLegacyLike(recovered));
                }
            }
            return afterLoad(host, id, unified, readOnly);
        }
        if (host.shadow.isArchived(id)) return null;
        // Miss (or sidecar failure): organic import from the legacy file,
        // then serve from the index; fall back to the plain legacy load
        // when even the import cannot run.
        const envelope = host.loadEnvelope(id, meta);
        if (!envelope) return null;
        if (readOnly) return buildSession(envelope.payload);
        const imported = host.shadow.importRecord(envelope.payload);
        if (imported) {
            // #3818: serve the freshly PARSED view, not the index rebuild.
            // The full file was already read to import it, so this is both
            // cheaper and LOSSLESS: the index represents blockContents for
            // blocks in state.blocks only — records carrying contents
            // with no block entry (hand-built archives, web seeds) would
            // silently lose them through a viewFor rebuild on first load.
            // Later loads take viewFor and keep whatever the index can
            // represent; the envelope stays the superset on disk.
            return afterLoad(host, id, imported);
        }
        // Legacy fallback — same single-build semantics as plain legacy
        // mode (see the note below on why no adapter round-trip here).
        const session = buildSession(envelope.payload);
        if (hasNegativePersistedTokens(envelope.payload)) {
            host.scheduleSave(session);
            host.log("info", `[persist] clamped negative token stats on reload for ${id} (#408)`);
        }
        logColdLoad(host, id, "legacy file", session, envelope.payload.savedAt);
        adoptRequestedRoute(host, id, session, meta);
        host.noteDurable(id, session.revisionEpoch); // #4788 D2
        return session;
    }
    const envelope = host.loadEnvelope(id, meta);
    if (!envelope) return null;
    // Legacy path — intentionally the ORIGINAL single buildSession(payload):
    // wrapping this in the toLegacyLike/viewToRecord adapter (like the
    // unified branch above) would run the record through a second
    // normalization round-trip and reshape persisted-state bytes (the
    // storage-render goldens catch exactly that).
    const session = buildSession(envelope.payload);
    if (readOnly) return session;
    if (hasNegativePersistedTokens(envelope.payload)) {
        // #408: sync context — debounce the stale-file rewrite
        // (buildSession already clamped the in-memory value).
        host.scheduleSave(session);
        host.log("info", `[persist] clamped negative token stats on reload for ${id} (#408)`);
    }
    logColdLoad(host, id, "legacy file", session, envelope.payload.savedAt);
    adoptRequestedRoute(host, id, session, meta);
    host.noteDurable(id, session.revisionEpoch); // #4788 D2
    return session;
}

/** #4942: async reload seam for network backends. */
export async function loadAsync(
    host: PersistHost,
    id: string,
    meta?: { protocol?: string; upstreamOrigin?: string },
    opts?: { readOnly?: boolean },
): Promise<Session | null> {
    return host.loadSync(id, meta, opts);
}

/** #4316 PR3/3 (timing changed by #5608-D): one-time ref/ledger
 *  alignment, now invoked NOT at cold load but from scheduleSave after
 *  the session's next successful fold (session.pendingLedgerAlign
 *  marker). The body is unchanged in intent: aligns refs onto store-row
 *  seq+1 in one atomic pass, re-keys the CCR store and token snapshot in
 *  the SAME pass (#4733/#4599), publishes the superseded map so stale
 *  citations are refused rather than misattributed. Guards:
 *  state already aligned, no ref map, unified store unavailable, or no
 *  rows for this session → no-op. Multi-generation ids (edits) are
 *  excluded by seqByRaw itself — their legacy refs stay put. */
export function maybeRestampToLedger(host: PersistHost, session: Session): void {
    const state = session.state as (CompressionState & { refLedgerAligned?: boolean });
    if (state.refLedgerAligned === true) return;
    if (!state.messageRefs || Object.keys(state.messageRefs.byRaw).length === 0) return;
    try {
        const seqByRawId = host.unifiedSeqByRaw(session.id);
        if (seqByRawId === null || seqByRawId.size === 0) return;
        const outcome = restampRefsToLedger(state, seqByRawId);
        // #4733: the ref restamp alone leaves the CCR content store keyed by
        // store-time refs — a stored original would sit under a number the
        // ref map now vends to a DIFFERENT message (misattribution on
        // retrieve) and consistency gates (plugin fork snapshot) reject the
        // session. Re-key the store onto the same map, same pass.
        // #4599: guarded — contentStoreOf MATERIALIZES an empty envelope
        // for storeless sessions; touching it speculatively here changed
        // the persisted shape of every full-mode cold load (legacy keeps
        // undefined) and broke the storage-unified parity pin. Storeless
        // sessions have nothing to re-key.
        if (session.contentStore) {
            const store = session.contentStore;
            const restampedStore = restampContentStore(store, state.messageRefs.byRaw);
            if (restampedStore !== store) session.contentStore = restampedStore;
        }
        if (outcome.superseded.size > 0) {
            session.restampSuperseded = outcome.superseded;
        } else {
            // #4797: a converged pass (everything already aligned) must
            // CLEAR any stale map — the guard keeps consulting the
            // process-lifetime map, and an empty outcome that leaves an
            // old map in place keeps refusing live refs forever.
            delete session.restampSuperseded;
        }
        // The token snapshot is keyed by ref (#3488 render-refs): renumbered
        // refs would otherwise inherit the stale count of whichever message
        // held the new number pre-alignment — the wire tag then disagrees
        // with the legacy-restart leg beyond citation renumbering (storage
        // engine-proofs wire-parity, #4599). Two-pass moves: stage all
        // (oldRef → newRef → count) first, then delete, then write — a
        // single-pass swap would lose entries whose newRef is another
        // move's oldRef.
        const snap = (state as { tokenSnapshot?: Record<string, number> }).tokenSnapshot;
        if (snap && outcome.superseded.size > 0) {
            const byRawNow = state.messageRefs.byRaw;
            const moves: Array<[oldRef: string, newRef: string, count: number]> = [];
            for (const [oldRef, rawId] of outcome.superseded) {
                const count = snap[oldRef];
                const newRef = byRawNow[rawId];
                if (count === undefined || newRef === undefined || newRef === oldRef) continue;
                moves.push([oldRef, newRef, count]);
            }
            if (moves.length > 0) {
                for (const [oldRef] of moves) delete snap[oldRef];
                for (const [, newRef, count] of moves) snap[newRef] = count;
                host.log("info", `[persist] remapped ${moves.length} token-snapshot entries onto ledger-aligned refs for ${session.id} (#4599)`);
            }
        }
        if (session.incomingImageIndex && outcome.superseded.size > 0) {
            const byRawNow = state.messageRefs.byRaw;
            const imgMoves: Array<[oldRef: string, newRef: string, entries: NonNullable<Session["incomingImageIndex"]> extends Map<string, infer V> ? V : never]> = [];
            for (const [oldRef, rawId] of outcome.superseded) {
                const entries = session.incomingImageIndex.get(oldRef);
                const newRef = byRawNow[rawId];
                if (!entries || entries.length === 0 || newRef === undefined || newRef === oldRef) continue;
                imgMoves.push([oldRef, newRef, entries]);
            }
            if (imgMoves.length > 0) {
                for (const [oldRef] of imgMoves) session.incomingImageIndex.delete(oldRef);
                for (const [, newRef, entries] of imgMoves) session.incomingImageIndex.set(newRef, entries);
                host.log("info", `[persist] remapped ${imgMoves.length} incoming-image index entries onto ledger-aligned refs for ${session.id}`);
            }
        }
        if (outcome.superseded.size > 0 && Array.isArray(state.blocks) && state.blocks.length > 0) {
            const oldToNew = new Map<string, string>();
            const byRawNow = state.messageRefs.byRaw;
            for (const [oldRef, rawId] of outcome.superseded) {
                const nextRef = byRawNow[rawId];
                if (typeof nextRef === "string" && nextRef !== oldRef && nextRef !== "m?????") {
                    oldToNew.set(oldRef, nextRef);
                }
            }
            if (oldToNew.size > 0) {
                for (const b of state.blocks) {
                    if (typeof b.summary !== "string" || !b.summary.includes("[folded images:")) continue;
                    b.summary = b.summary.replace(/\[folded images:[^\r\n]*/g, (line) =>
                        line.replace(/\b(m\d{5,})(-\d+)?\b/g, (full, base: string, suffix = "") => {
                            const mapped = oldToNew.get(base);
                            return mapped ? `${mapped}${suffix}` : full;
                        }),
                    );
                }
            }
        }
        state.refLedgerAligned = true;
        host.log("info", `[persist] ledger-aligned refs for ${session.id}: kept=${outcome.kept} restamped=${outcome.restamped} rehomed=${outcome.rehomed} blocked=${outcome.blocked} superseded=${outcome.superseded.size} (#4316 PR3/3)`);
        host.scheduleSave(session);
    } catch (err) {
        // Alignment is an optimization of the citation space, never a
        // load blocker — a failed stamp leaves the legacy refs intact.
        host.log("warn", `[persist] ref/ledger alignment skipped for ${session.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
}

/** #5608-D: consume the deferred #4316 alignment exactly once at the
 *  first SAVE boundary after a fold commit. Every write entry point
 *  (scheduleSave / flushSync / writeNow) calls this BEFORE
 *  saveContentStore / guardedBuild, so the aligned state and the
 *  re-keyed CCR store land in the SAME serialized record (the invariant
 *  #4733 exists for). No fold ⇒ marker never set ⇒ pure legacy no-op. */
export function consumePendingLedgerAlign(host: PersistHost, session: Session): void {
    if (!session.pendingLedgerAlign) return;
    delete session.pendingLedgerAlign;
    // #6780 P0 (review F1): the restamp below mutates state that this tick's
    // pre-forward durability ingest (ingestRowsNow) already made durable —
    // it renumbers refs and re-keys the CCR store AFTER that ingest. Consuming
    // the arm here forces the restamp turn's coalesced build to run in full
    // (once per session lifetime — maybeRestampToLedger no-ops once aligned),
    // keeping the #4733 invariant: aligned state and re-keyed CCR land in the
    // SAME serialized record. Without this, pendingLedgerAlign is already
    // deleted by the time the writer-off gate reads it, so the gate's own
    // align check would be a dead signal and the restamped bytes would ride
    // one ingestRowsNow late.
    host.durabilityArms.delete(session.id);
    host.maybeRestampToLedger(session);
}

/** SQLite wins a tie (#4323). Skip envelope decoding only when there is
 *  no competing file, or the sole candidate is our exact landed write and
 *  its progress matches the same SQLite statement that returned the views.
 *  Aliases, spills and route twins leave arbitration to the normal loader. */
function blockSourceProven(
    host: PersistHost,
    id: string,
    row: { requests: number; nextBlockId: number; protocol: string | null; origin: string | null },
    meta?: { protocol?: string; upstreamOrigin?: string },
): boolean {
    if (host.legacyAliases.has(id)) return false;
    ensureEnvelopePaths(host);
    const own = host.ownCommit.get(id);
    const dbRoute = indexedRoute(row.protocol, row.origin);
    const route = meta?.protocol ? meta : own?.meta ?? dbRoute;
    const exact = path.join(host.sessionsDir, relPathFor(id, route?.protocol, route?.upstreamOrigin));
    const unknown = relPathFor(id);
    const flat = flatFileNameFor(id);
    const candidates = new Set([exact, path.join(host.sessionsDir, unknown), path.join(host.sessionsDir, flat)]);
    if (dbRoute) candidates.add(path.join(host.sessionsDir, relPathFor(id, dbRoute.protocol, dbRoute.upstreamOrigin)));
    const known = host.sourceFiles.get(id);
    if (known) candidates.add(known);
    const base = path.basename(unknown);
    for (const file of host.diskFiles) {
        const name = envelopePair(path.basename(file))[0];
        if (name === base || name === flat || name.endsWith(`_${base}`)) candidates.add(file);
    }
    let matched = false;
    for (const file of new Set([...candidates].flatMap(envelopePair))) {
        const stat = statSync(file, { throwIfNoEntry: false });
        if (!stat) continue;
        if (file !== exact || !own?.written || own.requests !== row.requests || own.nextBlockId !== row.nextBlockId ||
            stat.size !== own.written.size || stat.mtimeMs !== own.written.mtimeMs) return false;
        matched = true;
    }
    // The kernel can remember a post-boot spill not present in diskFiles.
    return matched || host.store.loadSync(id) === null;
}

/** Optional read-only fast path. A miss always delegates to the caller's
 *  original loader, including archived, orphan-only and legacy records. */
export function readBlockSnapshot(
    host: PersistHost,
    id: string,
    blockId: string,
    meta?: { protocol?: string; upstreamOrigin?: string },
): BlockContent | undefined {
    if (!host.enabled || !host.shadow?.readsUnified || host.residentFieldsForBuild?.id === id) return undefined;
    try {
        const row = host.shadow.readBlockSnapshotFor(id, blockId);
        if (!row || row.blockId !== blockId || !blockSourceProven(host, id, row, meta)) return undefined;
        const block = JSON.parse(row.payloadJson) as { blockId: string; summary?: string };
        if (block?.blockId !== blockId) return undefined;
        const views = restoreBlockContents([[blockId, {
            one: row.one === null ? null : JSON.parse(row.one),
            full: JSON.parse(row.summary),
        }]]);
        const content = blockContentSnapshot(views, block);
        if (content) confirmColdRead(row);
        return content;
    } catch {
        // Parse errors can contain raw originals. Keep them out of logs.
        host.log("warn", "[persist] single-block read failed, falling back to the normal loader");
        return undefined;
    }
}

/** Restore only the dropped fields, with the same source preference as loadSync.
 * A field read must not restamp refs, import rows, or schedule another save. */
export function loadResidentFields(
    host: PersistHost,
    id: string,
    meta: { protocol?: string; upstreamOrigin?: string },
    fields: { metadata?: boolean; blockContents?: boolean },
): { metadata?: Record<string, unknown>; blockContents?: Record<string, BlockContent> } | null {
    if (host.residentFieldsForBuild?.id === id) return host.residentFieldsForBuild.fields;
    if (!host.enabled) return null;
    const indexed = host.shadow?.readsUnified ? host.shadow.readResidentFieldsFor(id, fields) : null;
    const envelope = host.loadEnvelope(id, meta);
    let useEnvelope = indexed === null;
    if (indexed && envelope) {
        const requests = Number(envelope.payload.stats?.requests ?? 0);
        useEnvelope = requests > indexed.header.requests ||
            (requests === indexed.header.requests && Number(envelope.payload.state?.nextBlockId ?? 0) > indexed.header.nextBlockId);
    }
    if (useEnvelope) {
        if (!envelope) return null;
        return {
            ...(fields.metadata ? { metadata: envelope.payload.metadata ?? {} } : {}),
            ...(fields.blockContents ? { blockContents: Object.fromEntries(restoreBlockContents(Object.entries(envelope.payload.blockContents ?? {}))) } : {}),
        };
    }
    if (!indexed) return null;
    return {
        ...(fields.metadata ? { metadata: indexed.metadata } : {}),
        ...(fields.blockContents ? { blockContents: Object.fromEntries(restoreBlockContents(indexed.blockContents ?? [])) } : {}),
    };
}

export function buildRecordForSave(
    host: PersistHost,
    session: Session,
    storageMode: "legacy" | "shadow" | "full" = host.liveStorageStamp,
): PersistedSession {
    const bothDropped = isDroppedMetadata(session.metadata) &&
        session.blockContents instanceof LazyBlockContents && session.blockContents.isDropped;
    if (!bothDropped) return buildRecord(session, storageMode);
    // Metadata and contents used to each rebuild a whole Session here. Share
    // one projection and envelope arbitration for this build, never a cache
    // that keeps another session alive after the synchronous build returns.
    const previous = host.residentFieldsForBuild;
    const fields = loadResidentFields(host, session.id, session.meta ?? {}, { metadata: true, blockContents: true });
    host.residentFieldsForBuild = { id: session.id, fields };
    try {
        return buildRecord(session, storageMode);
    } finally {
        host.residentFieldsForBuild = previous;
    }
}

/** Read-only state load for cross-session search (#841): unlike loadSync,
 *  never schedules a save (no #408 clamp-rewrite side effect). */
export function loadStateForSearch(host: PersistHost, id: string): CompressionState | null {
    if (!host.enabled) return null;
    if (host.shadow?.readsUnified) {
        const view = loadUnified(host, id);
        if (view) return mergeState(view.state as unknown as Parameters<typeof mergeState>[0]);
    }
    const envelope = host.loadEnvelope(id);
    if (!envelope) return null;
    return mergeState(envelope.payload.state);
}
