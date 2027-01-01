import { isAbsolute } from "node:path";
import { Worker } from "node:worker_threads";
import { CONTENT_ALGO_DEFLATE } from "./store-codec.js";
import type { StoreHost } from "./store-types.js";

const MAX_BYTES = 256 * 1024;
const MAX_WORKERS = 2;
const MAX_READY = 8;
const TTL_MS = 15_000;
const TIMEOUT_MS = 2_000;

// Never send the session, its credentials or the proxy environment to a
// worker. A miss must not fall through to the bulk loader or normal logging.
// Compare BOTH stored and decoded sizes before moving a BLOB into JS. The
// decoder additionally limits output for corrupt byte_len metadata.
const SOURCE = `
const { workerData: args, parentPort } = require("node:worker_threads");
const sqlite = "node:sqlite";
const { DatabaseSync } = require(sqlite);
const { createHash } = require("node:crypto");
const { inflateRawSync } = require("node:zlib");
function decode(bytes, length, algo, hash) {
    const raw = algo === args.deflate
        ? inflateRawSync(bytes, { maxOutputLength: length })
        : Buffer.from(bytes);
    if (raw.length !== length || createHash("sha256").update(raw).digest("hex") !== hash) {
        throw new Error("invalid block");
    }
    const text = raw.toString("utf8");
    const view = JSON.parse(text);
    if (typeof view?.text !== "string" || !Number.isSafeInteger(view.count) || view.count < 1) {
        throw new Error("missing block");
    }
    return text;
}

function read() {
    const db = new DatabaseSync(args.dbPath, { readOnly: true });
    try {
        db.exec("PRAGMA query_only = ON; PRAGMA busy_timeout = 0;");
        const row = db.prepare(\`
            SELECT b.summary_hash, b.one_hash, s.bytes, s.byte_len, s.algo,
                   o.bytes AS one_bytes, o.byte_len AS one_len, o.algo AS one_algo
            FROM blocks b JOIN sessions h ON h.session_id = b.session_id
            JOIN content s ON s.hash = b.summary_hash
            LEFT JOIN content o ON o.hash = b.one_hash
            WHERE b.session_id = ? AND b.block_id = ? AND h.status <> 'archived'
              AND b.summary_bytes IS NULL AND length(s.hash) = 64
              AND typeof(s.bytes) = 'blob' AND s.algo IN ('sha256', ?) AND s.byte_len > 0 AND length(s.bytes) > 0
              AND (b.one_hash IS NULL OR (length(o.hash) = 64 AND o.algo IN ('sha256', ?)
                   AND typeof(o.bytes) = 'blob' AND o.byte_len > 0 AND length(o.bytes) > 0))
              AND s.byte_len + coalesce(o.byte_len, 0) <= ?
              AND length(s.bytes) + coalesce(length(o.bytes), 0) <= ?
        \`).get(args.sessionId, args.blockId, args.deflate, args.deflate, args.cap, args.cap);
        if (!row) return;
        return {
            summaryHash: row.summary_hash, oneHash: row.one_hash,
            summary: decode(row.bytes, row.byte_len, row.algo, row.summary_hash),
            one: row.one_hash === null ? null : decode(row.one_bytes, row.one_len, row.one_algo, row.one_hash),
            bytes: row.byte_len, oneBytes: row.one_len,
        };
    } finally {
        db.close();
    }
}
try { parentPort.postMessage(read()); } catch { /* discard unsafe or unavailable snapshots */ }
`;

interface Views {
    summaryHash: string;
    oneHash: string | null;
    summary: string;
    one: string | null;
    bytes: number;
    oneBytes: number | null;
}

interface Key {
    host: StoreHost;
    sessionId: string;
    blockId: string;
}

interface Ready extends Key {
    views: Views;
    expiry: NodeJS.Timeout;
    deadline: number;
}

const active = new Set<Key & { cancel(): void }>();
const ready = new Set<Ready>();
const closed = new WeakSet<StoreHost>();

// The pool is capped at eight entries. Count only live candidates even if
// a busy event loop has delayed their expiry callbacks. bytes is the UTF-8
// size of decoded views, not heap size or compressed storage length.
const totals = { completed: 0, hits: 0, peakBytes: 0, avoidedBytes: 0 };

function livePool() {
    const now = performance.now();
    let pending = 0, bytes = 0;
    for (const { views, deadline } of ready) {
        if (deadline <= now) continue;
        pending++;
        bytes += views.bytes + (views.oneBytes ?? 0);
    }
    return { pending, bytes };
}

/** Process lifetime, successful fills only. A consumed candidate that
 *  fails version or replica validation is unused, just like an expiry. */
export function coldPrefetchSnapshot() {
    const { completed, hits, peakBytes, avoidedBytes } = totals;
    const { pending, bytes } = livePool();
    return { completed, hits, pending, unused: completed - hits - pending, bytes, peakBytes, avoidedBytes, ttlMs: TTL_MS };
}

// A fresh CAS match is provisional until persistence has ruled out a newer
// envelope and validated the decoded block. Weak keys leave the row shape
// unchanged and never retain unconfirmed views or session identifiers.
const provisional = new WeakMap<object, number>();

export function provisionalColdRead<T extends object>(row: T, blobBytes: number): T {
    provisional.set(row, blobBytes);
    return row;
}

export function confirmColdRead(row: object): void {
    const blobBytes = provisional.get(row);
    if (blobBytes === undefined) return;
    provisional.delete(row);
    totals.hits++;
    totals.avoidedBytes += blobBytes;
}

function discard(item: Ready): void {
    clearTimeout(item.expiry);
    ready.delete(item);
}

function remember(host: StoreHost, sessionId: string, blockId: string, views: Views): void {
    if (ready.size >= MAX_READY) discard(ready.values().next().value!);
    const item: Ready = {
        host, sessionId, blockId, views, deadline: performance.now() + TTL_MS,
        expiry: setTimeout(() => ready.delete(item), TTL_MS).unref(),
    };
    ready.add(item);
    totals.completed++;
    totals.peakBytes = Math.max(totals.peakBytes, livePool().bytes);
}

export function cancelBlockPrefetches(host: StoreHost): void {
    closed.add(host);
    for (const job of active) if (job.host === host) job.cancel();
    for (const item of ready) if (item.host === host) discard(item);
}

/** One worker per selected cold block, no queue. Hold the process-wide
 *  slot through 'exit' even if cancellation races SQLite or decompression. */
export function prefetchBlock(host: StoreHost, sessionId: string, blockId: string, signal: AbortSignal): Promise<boolean> {
    const matches = (item: Key) => item.host === host && item.sessionId === sessionId && item.blockId === blockId;
    if (signal.aborted || !isAbsolute(host.state.dbPath) || closed.has(host) || active.size >= MAX_WORKERS || [...active].some(matches)
        || [...ready].some(matches) || !sessionId || !blockId || sessionId.length > 512 || blockId.length > 128) {
        return Promise.resolve(false);
    }
    return new Promise(resolve => {
        let worker: Worker;
        try {
            worker = new Worker(SOURCE, {
                eval: true, execArgv: [], env: {}, stderr: true, stdout: true,
                workerData: { dbPath: host.state.dbPath, sessionId, blockId, cap: MAX_BYTES, deflate: CONTENT_ALGO_DEFLATE },
            });
        } catch {
            resolve(false);
            return;
        }
        worker.stderr.resume();
        worker.stdout.resume();
        let result: Views | undefined;
        let cancelled = false;
        const cancel = () => {
            if (cancelled) return;
            cancelled = true;
            void worker.terminate().catch(() => { /* the exit handler releases the slot */ });
        };
        const job = { host, sessionId, blockId, cancel };
        active.add(job);
        const timer = setTimeout(cancel, TIMEOUT_MS);
        signal.addEventListener("abort", cancel, { once: true });
        worker.once("message", (views: Views | undefined) => { result = views; });
        worker.once("error", cancel);
        worker.once("exit", code => {
            active.delete(job);
            clearTimeout(timer);
            signal.removeEventListener("abort", cancel);
            if (!result || cancelled || code !== 0 || signal.aborted || closed.has(host)) return resolve(false);
            remember(host, sessionId, blockId, result);
            resolve(true);
        });
    });
}

/** One-shot candidate only. Callers must check the current CAS references
 *  and session in a fresh authoritative read before using either view. */
export function takePrefetchedBlock(host: StoreHost, sessionId: string, blockId: string): Views | undefined {
    for (const item of ready) {
        if (item.host !== host || item.sessionId !== sessionId || item.blockId !== blockId) continue;
        discard(item);
        if (performance.now() < item.deadline) return item.views;
    }
    return undefined;
}
