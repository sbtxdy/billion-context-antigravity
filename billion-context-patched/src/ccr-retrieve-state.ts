import { statSync } from "node:fs";
import type { MessageContentStore } from "acp-kernel";
import type { Session } from "./session.js";

// #1336: per-ref hit counts feed plan-aware search steering (repeat-retrieve
// hint). In-memory only, bounded — an unbounded map would grow with every
// distinct ref across a long session. Map insertion order gives FIFO trim.
const RETRIEVE_COUNT_CAP = 512;
const DEFAULT_RETRIEVE_SLICE_MAX_LINES = 200;

export const EXACT_REPEAT_RETRIEVE_BLOCK_THRESHOLD = 5;

type SliceRetrieveEntry = { hash: string; count: number };
type ExportedRetrieveEntry = { hash: string; path: string };

export const sliceRetrieveCountsBySession = new WeakMap<Session, Map<string, SliceRetrieveEntry>>();
export const exactRetrieveCountsBySession = new WeakMap<Session, Map<string, SliceRetrieveEntry>>();
const exportedPathBySession = new WeakMap<Session, Map<string, ExportedRetrieveEntry>>();
const justDeliveredDeferredRetrieveKeys = new WeakMap<Session, Map<string, string>>();

export function normalizeRetrieveRef(raw: unknown): string {
    if (typeof raw !== "string") return "";
    return raw.trim().replace(/^#+/, "");
}

export function parseRetrieveSliceArgs(args: Record<string, unknown>): {
    lineStart?: number;
    lineEnd?: number;
    pattern?: string;
    maxLines?: number;
} {
    const lineStart = typeof args.lineStart === "number" && Number.isFinite(args.lineStart) ? args.lineStart : undefined;
    const lineEnd = typeof args.lineEnd === "number" && Number.isFinite(args.lineEnd) ? args.lineEnd : undefined;
    const pattern = typeof args.pattern === "string" && args.pattern.length > 0 ? args.pattern : undefined;
    const maxLines = typeof args.maxLines === "number" && Number.isFinite(args.maxLines) ? args.maxLines : undefined;
    return {
        ...(lineStart !== undefined ? { lineStart } : {}),
        ...(lineEnd !== undefined ? { lineEnd } : {}),
        ...(pattern !== undefined ? { pattern } : {}),
        ...(maxLines !== undefined ? { maxLines } : {}),
    };
}

export function retrieveCallKey(
    ref: string,
    sliceArgs: ReturnType<typeof parseRetrieveSliceArgs>,
): string {
    const normRef = normalizeRetrieveRef(ref);
    const hasSlice =
        sliceArgs.lineStart !== undefined
        || sliceArgs.lineEnd !== undefined
        || sliceArgs.pattern !== undefined;
    const normMaxLines =
        !hasSlice
            ? ""
            : sliceArgs.maxLines === undefined || Math.floor(sliceArgs.maxLines) === DEFAULT_RETRIEVE_SLICE_MAX_LINES
                ? ""
                : String(Math.floor(sliceArgs.maxLines));
    return `${normRef}\0${sliceArgs.lineStart ?? ""}\0${sliceArgs.lineEnd ?? ""}\0${sliceArgs.pattern ?? ""}\0${normMaxLines}`;
}

export function recordRetrieveHit(session: Session, ref: string): void {
    const counts = session.retrieveCountsByRef ?? new Map<string, number>();
    counts.set(ref, (counts.get(ref) ?? 0) + 1);
    while (counts.size > RETRIEVE_COUNT_CAP) {
        const oldest = counts.keys().next().value;
        if (oldest === undefined) break;
        counts.delete(oldest);
    }
    session.retrieveCountsByRef = counts;
}

export function getSessionHashCount(
    map: WeakMap<Session, Map<string, SliceRetrieveEntry>>,
    session: Session,
    key: string,
    entryHash: string | undefined,
): number {
    if (entryHash === undefined) return 0;
    const entry = map.get(session)?.get(key);
    return entry && entry.hash === entryHash ? entry.count : 0;
}

export function recordSessionHashCount(
    map: WeakMap<Session, Map<string, SliceRetrieveEntry>>,
    session: Session,
    key: string,
    entryHash: string,
): void {
    let counts = map.get(session);
    if (!counts) {
        counts = new Map<string, SliceRetrieveEntry>();
        map.set(session, counts);
    }
    const prev = counts.get(key);
    const next = prev && prev.hash === entryHash ? prev.count + 1 : 1;
    counts.set(key, { hash: entryHash, count: next });
    while (counts.size > RETRIEVE_COUNT_CAP) {
        const oldest = counts.keys().next().value;
        if (oldest === undefined) break;
        counts.delete(oldest);
    }
}

export function resolveEffectiveRetrieveTargetFromStore(
    session: Session,
    store: MessageContentStore | undefined,
    rawRef: string,
): { effectiveRef: string; hash: string } | undefined {
    const ref = normalizeRetrieveRef(rawRef);
    if (!ref || !store) return undefined;
    let effectiveRef = ref;
    if (!store.byRef[effectiveRef] && session.state.messageRefs?.byRef?.[effectiveRef] === undefined) {
        const rawId = session.restampSuperseded?.get(effectiveRef);
        const liveRef = rawId !== undefined ? session.state.messageRefs?.byRaw?.[rawId] : undefined;
        if (typeof liveRef === "string" && liveRef !== effectiveRef && store.byRef[liveRef]) {
            effectiveRef = liveRef;
        }
    }
    const entry = store.byRef[effectiveRef];
    if (!entry || store.byHash[entry.hash] === undefined) return undefined;
    return { effectiveRef, hash: entry.hash };
}

export function recordSessionExportedPath(
    session: Session,
    effectiveRef: string,
    entryHash: string,
    exportPath: string,
): void {
    let map = exportedPathBySession.get(session);
    if (!map) {
        map = new Map<string, ExportedRetrieveEntry>();
        exportedPathBySession.set(session, map);
    }
    map.set(effectiveRef, { hash: entryHash, path: exportPath });
    while (map.size > RETRIEVE_COUNT_CAP) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) break;
        map.delete(oldest);
    }
}

export function lookupVerifiedExportedPath(
    session: Session,
    resolved: { effectiveRef: string; hash: string } | undefined,
): string | undefined {
    if (!resolved) return undefined;
    const map = exportedPathBySession.get(session);
    const saved = map?.get(resolved.effectiveRef);
    if (!saved || saved.hash !== resolved.hash) return undefined;
    try {
        if (statSync(saved.path).isFile()) return saved.path;
    } catch {
        // Exported file removed externally; drop stale pointer so model can re-export cleanly.
    }
    map?.delete(resolved.effectiveRef);
    return undefined;
}

export function recordJustDeliveredDeferredRetrieveKey(
    session: Session,
    callKey: string,
    entryHash: string,
): void {
    let map = justDeliveredDeferredRetrieveKeys.get(session);
    if (!map) {
        map = new Map<string, string>();
        justDeliveredDeferredRetrieveKeys.set(session, map);
    }
    map.set(callKey, entryHash);
    while (map.size > RETRIEVE_COUNT_CAP) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) break;
        map.delete(oldest);
    }
}

export function rollbackJustDeliveredDeferredRetrieveKeys(
    session: Session,
    entries: ReadonlyArray<{ callKey: string; hash: string }>,
): void {
    if (entries.length === 0) return;
    const pendingKeys = justDeliveredDeferredRetrieveKeys.get(session);
    if (!pendingKeys) return;
    for (const entry of entries) {
        if (pendingKeys.get(entry.callKey) === entry.hash) {
            pendingKeys.delete(entry.callKey);
        }
    }
    if (pendingKeys.size === 0) justDeliveredDeferredRetrieveKeys.delete(session);
}

/** Consume deferred acp_retrieve keys committed to the current request's trailing
 *  user turn (one-shot per turn: deferred carriers are ephemeral and only live in
 *  the immediately following turn). */
export function consumeJustDeliveredDeferredRetrieveKeys(session: Session): Map<string, string> {
    const map = justDeliveredDeferredRetrieveKeys.get(session);
    if (!map || map.size === 0) return new Map<string, string>();
    justDeliveredDeferredRetrieveKeys.delete(session);
    return new Map(map);
}

export function clearSessionRetrieveLoopState(session: Session): void {
    sliceRetrieveCountsBySession.delete(session);
    exactRetrieveCountsBySession.delete(session);
    exportedPathBySession.delete(session);
    justDeliveredDeferredRetrieveKeys.delete(session);
}
