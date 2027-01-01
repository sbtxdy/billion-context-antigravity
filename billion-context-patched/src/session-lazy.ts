import type { MessageContentStore } from "acp-kernel";
import type { Session } from "./session.js";

export type BlockView = { text: string; count: number };

/** Original content of a compressed block, captured at compress time. `full`
 *  (all original messages) is always stored. `one` (one-level: direct messages
 *  + nested child summaries) is `null` when it is byte-identical to `full` —
 *  always the case for leaf blocks, since nested children are deactivated at
 *  creation and the one-level view skips inactive children — and is persisted
 *  as a single copy in that case (#401: the duplicated copy was 50% of
 *  blockContents bytes on disk). */
export type BlockContent = {
    one: BlockView | null;
    full: BlockView;
};

/** The compression-time snapshot of a block, or undefined when there is none.
 *  The unified index stores a placeholder for blocks whose legacy record had no
 *  snapshot ({ one: null, full: { text: block.summary, count: 0 } }, see
 *  completeBlockContents in src/storage/ingest.ts) so every block row has a view;
 *  replay serves it back. It is not a snapshot: readers must treat it like a
 *  missing entry (decompress collects from the live messages, the web view says
 *  "no snapshot") or a migrated session returns the summary as the block's content. */
export function blockContentSnapshot(
    contents: { get(blockId: string): BlockContent | undefined },
    block: { blockId: string; summary?: string },
    mode: "single" | "bulk" = "single",
): BlockContent | undefined {
    // A bulk walk pays once for materialization instead of one query per block.
    const content = mode === "single" && contents instanceof LazyBlockContents
        ? contents.peekSnapshot(block.blockId)
        : contents.get(block.blockId);
    if (content !== undefined && content.one === null && content.full.count === 0 && content.full.text === block.summary) return undefined;
    return content;
}

/** #3050 R3 ②b: block-contents map that folds away to (almost) nothing once
 *  a save has captured it. Explicit snapshot reads can stay cold. Ordinary
 *  Map operations (including writes and iteration) still restore the whole
 *  set on first access. The loader closure is bound to the SessionStore
 *  instance that dropped the map, so multi-store processes (tests) never
 *  cross-wire directories. */
export class LazyBlockContents extends Map<string, BlockContent> {
    private readonly sessionId: string;
    private readonly sessionMeta: { protocol?: string; upstreamOrigin?: string };
    private readonly load: (id: string, meta: { protocol?: string; upstreamOrigin?: string }) => Record<string, BlockContent> | null;
    private readonly readOne?: (blockId: string) => BlockContent | undefined;
    private readonly preload?: (blockId: string, signal: AbortSignal) => Promise<boolean>;
    private dropped = false;

    constructor(
        sessionId: string,
        meta: { protocol?: string; upstreamOrigin?: string },
        loader: (id: string, meta: { protocol?: string; upstreamOrigin?: string }) => Record<string, BlockContent> | null,
        readOne?: (blockId: string) => BlockContent | undefined,
        preload?: (blockId: string, signal: AbortSignal) => Promise<boolean>,
    ) {
        super();
        this.sessionId = sessionId;
        this.sessionMeta = meta;
        this.load = loader;
        this.readOne = readOne;
        this.preload = preload;
    }

    /** Speculation cannot materialize a dropped map or modify its contents. */
    async prefetchSnapshot(blockId: string, signal: AbortSignal): Promise<boolean> {
        if (!this.dropped || !this.readOne || !this.preload || signal.aborted) return false;
        return await this.preload(blockId, signal) && this.dropped && !signal.aborted;
    }

    /** Fold the resident contents away. No-op without a wired loader — a map
     *  that cannot be re-materialized must never drop. */
    drop(): void {
        if (this.dropped || !this.load) return;
        super.clear();
        this.dropped = true;
    }

    get isDropped(): boolean {
        return this.dropped;
    }

    private ensure(): void {
        if (!this.dropped) return;
        const record = this.load(this.sessionId, this.sessionMeta);
        if (!record) {
            // Refuse to silently become an empty map: a save iterating this
            // set would otherwise ERASE the block contents from disk.
            throw new Error(`[persist] resident block contents for ${this.sessionId} could not be re-materialized from the store — refusing the thinned view`);
        }
        for (const [id, content] of Object.entries(record)) super.set(id, content);
        this.dropped = false;
    }

    /** A successful point read is never inserted into the backing Map.
     *  Missing rows (including orphans) and uncertain sources use the
     *  complete loader, preserving its refusal to serve a thinned record. */
    peekSnapshot(key: string): BlockContent | undefined {
        if (this.dropped) {
            const snapshot = this.readOne?.(key);
            if (snapshot !== undefined) return snapshot;
        }
        return this.get(key);
    }

    override get(key: string): BlockContent | undefined {
        this.ensure();
        return super.get(key);
    }

    override has(key: string): boolean {
        this.ensure();
        return super.has(key);
    }

    override set(key: string, value: BlockContent): this {
        this.ensure();
        return super.set(key, value);
    }

    override delete(key: string): boolean {
        this.ensure();
        return super.delete(key);
    }

    /** An explicit clear is a real clear (caller semantics), not a drop. */
    override clear(): void {
        this.dropped = false;
        super.clear();
    }

    override get size(): number {
        this.ensure();
        return super.size;
    }

    override *entries(): MapIterator<[string, BlockContent]> {
        this.ensure();
        yield* super.entries();
    }

    override *keys(): MapIterator<string> {
        this.ensure();
        yield* super.keys();
    }

    override *values(): MapIterator<BlockContent> {
        this.ensure();
        yield* super.values();
    }

    override forEach(callbackfn: (value: BlockContent, key: string, map: Map<string, BlockContent>) => void, thisArg?: unknown): void {
        this.ensure();
        super.forEach(callbackfn, thisArg);
    }

    override [Symbol.iterator](): MapIterator<[string, BlockContent]> {
        this.ensure();
        return super[Symbol.iterator]();
    }
}

/** #3050 R3 ②c: dropped lazy-metadata proxies (see lazyMetadata). */
const droppedMetadataProxies = new WeakSet<object>();

/** True when the record is a lazy metadata proxy currently folded away. */
export function isDroppedMetadata(value: unknown): boolean {
    return typeof value === "object" && value !== null && droppedMetadataProxies.has(value);
}

/** #3050 R3 ②c: a metadata record that folds away after a save captures it
 *  and re-materializes from the store on the first access — the exact shape
 *  a restart restores (parsed JSON). Transparent Proxy: no call-site
 *  changes; persistence walks it like any record and materializes the full
 *  set. An unrecoverable drop throws on access instead of ever letting a
 *  save write a thinned metadata record. */
export function lazyMetadata(
    sessionId: string,
    meta: { protocol?: string; upstreamOrigin?: string },
    loader: (id: string, meta: { protocol?: string; upstreamOrigin?: string }) => Record<string, unknown> | null,
): Record<string, unknown> {
    const target: Record<string, unknown> = {};
    let dropped = true;
    const ensure = (): void => {
        if (!dropped) return;
        const record = loader(sessionId, meta);
        if (!record) {
            throw new Error(`[persist] resident metadata for ${sessionId} could not be re-materialized from the store — refusing the thinned view`);
        }
        Object.assign(target, record);
        dropped = false;
        droppedMetadataProxies.delete(proxy);
    };
    const proxy = new Proxy(target, {
        get(t, prop, receiver) {
            ensure();
            return Reflect.get(t, prop, receiver);
        },
        has(t, prop) {
            ensure();
            return Reflect.has(t, prop);
        },
        ownKeys(t) {
            ensure();
            return Reflect.ownKeys(t);
        },
        getOwnPropertyDescriptor(t, prop) {
            ensure();
            return Reflect.getOwnPropertyDescriptor(t, prop);
        },
        set(t, prop, value, receiver) {
            ensure();
            return Reflect.set(t, prop, value, receiver);
        },
        deleteProperty(t, prop) {
            ensure();
            return Reflect.deleteProperty(t, prop);
        },
        defineProperty(t, prop, desc) {
            ensure();
            return Reflect.defineProperty(t, prop, desc);
        },
    });
    droppedMetadataProxies.add(proxy);
    return proxy;
}

/** #4788 phase 2: proxies for CCR content stores currently folded away. */
const droppedContentStoreProxies = new WeakSet<object>();

/** True when the record is a lazy content-store proxy currently folded away. */
export function isDroppedContentStore(value: unknown): boolean {
    return typeof value === "object" && value !== null && droppedContentStoreProxies.has(value);
}

/** #4788 phase 2 (owner decision 2026-10-31, discussion #3916-E): a session's
 *  MessageContentStore that folded away after its save landed and re-materializes
 *  on first touch — the exact shape contentStoreOf restores on a cold load.
 *  Transparent Proxy over the plain-store shape ({version, byHash, byRef}): no
 *  call-site changes; saveContentStore / ingest ccr_json+ccr_entries / fork /
 *  publicSnapshotStoredRefs all walk it like any store and pay ONE narrow read
 *  per burst. An unrecoverable drop throws on access instead of ever letting a
 *  save write an EMPTY record where a non-empty one was proven durable (#2674
 *  payload-first discipline, applied to discharge). */
export function lazyContentStore(
    sessionId: string,
    loader: (id: string) => MessageContentStore | null,
): MessageContentStore {
    const target: Record<string, unknown> = {};
    let dropped = true;
    const ensure = (): void => {
        if (!dropped) return;
        const record = loader(sessionId);
        if (!record || typeof record !== "object" || !("byRef" in record) || Object.keys(record.byRef as Record<string, unknown>).length === 0) {
            throw new Error(`[persist] resident content store for ${sessionId} could not be re-materialized from the store — refusing the thinned view`);
        }
        Object.assign(target, record);
        dropped = false;
        droppedContentStoreProxies.delete(proxy);
    };
    const proxy = new Proxy(target, {
        get(t, prop, receiver) {
            ensure();
            return Reflect.get(t, prop, receiver);
        },
        has(t, prop) {
            ensure();
            return Reflect.has(t, prop);
        },
        ownKeys(t) {
            ensure();
            return Reflect.ownKeys(t);
        },
        getOwnPropertyDescriptor(t, prop) {
            ensure();
            return Reflect.getOwnPropertyDescriptor(t, prop);
        },
        set(t, prop, value, receiver) {
            ensure();
            return Reflect.set(t, prop, value, receiver);
        },
        deleteProperty(t, prop) {
            ensure();
            return Reflect.deleteProperty(t, prop);
        },
        defineProperty(t, prop, desc) {
            ensure();
            return Reflect.defineProperty(t, prop, desc);
        },
    });
    droppedContentStoreProxies.add(proxy);
    return proxy as unknown as MessageContentStore;
}

const residentWeights = new WeakMap<Session, { revision: number; bytes: number }>();
const lastMessagesWeights = new WeakMap<readonly unknown[], { len: number; first: unknown; last: unknown; bytes: number }>();

/** Drop cached resident byte weight for a session (called on releaseInFlight). */
export function clearResidentWeight(session: Session): void {
    residentWeights.delete(session);
}

/** Cached byte estimate for a session's lastMessages array — avoids walking
 *  every message subtree on metadata-only releaseInFlight cycles when the
 *  array reference and boundary items did not change. */
export function measureLastMessages(msgs: readonly unknown[] | undefined): number {
    if (!msgs) return 0;
    const len = msgs.length;
    const first = len > 0 ? msgs[0] : undefined;
    const last = len > 0 ? msgs[len - 1] : undefined;
    const cached = lastMessagesWeights.get(msgs);
    if (cached && cached.len === len && cached.first === first && cached.last === last) {
        return cached.bytes;
    }
    const bytes = deepSizeOf(msgs);
    lastMessagesWeights.set(msgs, { len, first, last, bytes });
    return bytes;
}

/** Estimate retained objects without serializing a second giant copy. Include
 * originals and last-message caches; counting files alone misses both. */
export function deepSizeOf(value: unknown, skipRef?: object): number {
    const seen = new WeakSet<object>();
    if (skipRef) seen.add(skipRef);
    const size = (v: unknown): number => {
        if (typeof v === "string") return 32 + v.length * 2;
        if (!v || typeof v !== "object") return 8;
        if (seen.has(v)) return 0;
        seen.add(v);
        if (Buffer.isBuffer(v)) return 64 + v.byteLength;
        if (v instanceof LazyBlockContents && v.isDropped) return 64; // #3050 R3 ②b: folded away — measuring must not re-materialize it
        if (droppedMetadataProxies.has(v) || droppedContentStoreProxies.has(v)) return 64; // #3050 R3 ②c: same for folded metadata records
        let bytes = 64;
        if (v instanceof Map) {
            for (const [key, item] of v) bytes += size(key) + size(item) + 32;
        } else if (v instanceof Set) {
            for (const item of v) bytes += size(item) + 16;
        } else if (Array.isArray(v)) {
            for (const item of v) bytes += size(item) + 8;
        } else {
            for (const key of Object.keys(v)) bytes += size(key) + size((v as Record<string, unknown>)[key]) + 16;
        }
        return bytes;
    };
    return size(value);
}

/** #4788 D1-A: exported so SessionStore's per-session hard-cap gate can reuse
 * the SAME estimate as __bili/memory (single source of truth for "how heavy
 * is this resident session right now"). */
export function sessionWeight(session: Session): number {
    const revision = session.revisionEpoch ?? 0;
    const cached = residentWeights.get(session);
    if (cached?.revision === revision) return cached.bytes;
    const lm = session.lastMessages;
    const bytes = lm
        ? deepSizeOf(session, lm) + measureLastMessages(lm)
        : deepSizeOf(session);
    residentWeights.set(session, { revision, bytes });
    return bytes;
}
