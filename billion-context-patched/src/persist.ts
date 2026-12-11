/**
 * On-disk persistence for proxy sessions.
 *
 * Public singleton facade and re-export surface. Domain implementations live
 * in acyclic `src/persist/*.ts` modules; `SessionStore` lives in
 * `src/persist/session-store.ts`.
 */

import type { BiliMessage } from "acp-kernel/wire";
import { SessionStore } from "./persist/session-store.js";
import {
    defaultLogger,
    persistEnabled,
    resolveStorageModeForProcess,
} from "./persist/types.js";

export { SessionStore } from "./persist/session-store.js";
export {
    setShadowReopenCooldownMsForTests,
    setShadowReopenReadCheckMsForTests,
    relPathFor,
    contentStoreRelPathFor,
    fileNameMatchesId,
    storageStatusLabel,
    _defaultDirForTest,
} from "./persist/types.js";
export { isValidRecord } from "./persist/record.js";

/** Singleton store for the running proxy. */
let _store: SessionStore | null = null;

/** #3923: process-global commit listener — registered by the standalone
 *  server BEFORE the lazy singleton exists; applied at construction (and to
 *  any store injected later via _setStoreForTest). */
let globalSessionCommitListener: ((sessionId: string) => void) | undefined;

export function setGlobalSessionCommitListener(fn: ((sessionId: string) => void) | undefined): void {
    globalSessionCommitListener = fn;
    _store?.setSessionCommitListener(fn);
}

/** #3135 ③/#3818: stamp-resolution helper — observe the singleton store if it
 *  exists, never construct one (see effectiveFileStorageMode). */
function peekStoreForStamp(): SessionStore | null {
    return _store;
}

/** Effective storage mode under which a session file is being written (#2671).
 *  Mirrors the SessionStore constructor's resolution and is stamped into
 *  metadata on every save so the web UI can show, per session, whether an
 *  index.db copy exists — lanes with different BILI_STORAGE_UNIFIED settings
 *  share one sessions dir. Also the stamp source for live (never-persisted)
 *  sessions at creation time (#3093) so the detail panel never falls back to a
 *  bogus legacy dash while a session is still running. */
export function effectiveFileStorageMode(): "legacy" | "shadow" | "full" {
    // #3135 ③/#3818: a live store instance is the authority — the knob tier
    // below cannot see a dead sidecar (missing engine, 3-strike disable,
    // unwritable index.db path), and with full as the default that gap would
    // stamp "full" onto records that only ever exist on the JSON envelope.
    // Peek the singleton WITHOUT creating it (getStore has constructor side
    // effects; pre-store callers keep the pure knob resolution).
    const live = peekStoreForStamp();
    if (live) return live.liveStorageStamp;
    return resolveStorageModeForProcess();
}

/** #3982 compress-from-store: recover the raw client view for an evicted
 *  session from the unified transcript. Read-only and peek-only — the module
 *  singleton must already exist (never construct a store on a compress path);
 *  a disabled/unavailable sidecar, zero rows, or ANY unparsable row returns
 *  null so callers keep their honest refusal instead of folding against a
 *  half-readable view. Rows are the raw client view caliber (#2627 — what a
 *  live model request would have re-sent), persisted on every save via the
 *  raw-tail ingest. */
export function peekStoredTailView(sessionId: string): BiliMessage[] | null {
    const store = peekStoreForStamp();
    if (!store) return null;
    const rows = store.unifiedTailViewRows(sessionId);
    if (!rows || rows.length === 0) return null;
    const messages: BiliMessage[] = [];
    for (const row of rows) {
        try {
            const parsed = JSON.parse(row.content) as BiliMessage;
            if (typeof parsed?.id !== "string" || typeof parsed?.role !== "string") return null;
            messages.push(parsed);
        } catch {
            return null;
        }
    }
    return messages;
}

export function getStore(): SessionStore {
    if (!_store) {
        _store = new SessionStore({ enabled: persistEnabled(), log: defaultLogger });
        if (globalSessionCommitListener !== undefined) _store.setSessionCommitListener(globalSessionCommitListener);
    }
    return _store;
}

/** Wire SessionStore.flushOrSkip without introducing a runtime import cycle. */
SessionStore._setSingletonResolver(getStore);

/** Test hook: inject a store with a temp dir. */
export function _setStoreForTest(store: SessionStore): void {
    _store = store;
    if (globalSessionCommitListener !== undefined) store.setSessionCommitListener(globalSessionCommitListener);
}

/** Test hook: close and drop the singleton so the next getStore() re-resolves
 *  env/config (BILI_SESSIONS_DIR, storage mode, persist.enabled). Closes first
 *  — in unified modes the store holds an index.db handle that would leak past
 *  rmSync on Windows (the #2690 review-4 class). #4990: the web read surface
 *  now rides this singleton, so its test reset funnels through here. */
export function _resetStoreForTest(): void {
    _store?.closeQuietly();
    _store = null;
}

/** #5548: advisory probe for the notice-receipt surface — does the EXISTING
 *  singleton (if any) offer a usable unified KV (shadow/full sidecar)?
 *  Never creates the store, never throws: false ⇒ callers keep the legacy
 *  file path (a legacy-only instance has no KV rows to read or write). */
export function unifiedKvActive(): boolean {
    try {
        if (_store === null) return false;
        return _store.liveStorageStamp !== "legacy";
    } catch {
        return false;
    }
}

/** #5753/#5757: same probe as unifiedKvActive(), but returns the store ONLY
 *  when it actually exposes the KV methods the migration surfaces use.
 *  Suites (and future adapters) may install a PARTIAL stub via
 *  _setStoreForTest — e.g. snapshot-render-chain fakes only the unifiedTail*
 *  view methods — and those must fall back to the legacy file paths silently
 *  instead of crashing a hot path on a missing method. */
export function kvStore(): SessionStore | null {
    try {
        const s = _store;
        if (!s || s.liveStorageStamp === "legacy") return null;
        if (
            typeof s.getKvAsync !== "function"
            || typeof s.setKvAsync !== "function"
            || typeof s.listKvAsync !== "function"
        ) return null;
        return s;
    } catch {
        return null;
    }
}
