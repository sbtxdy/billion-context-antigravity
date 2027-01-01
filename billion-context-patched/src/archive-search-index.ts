import type { SearchDoc } from "acp-kernel";
import { rankSearchCandidates } from "./search-ranking.js";

// Remove protocol chrome before forming grams, including matches spanning a
// removed tag. Preserve the inner mNNNNN anchor needed by range decompress.
const ACP_TAG_RE = /\x3cacp\s[^\x3e]*\x3e([^\x3c]*)\x3c\/acp\x3e/g;
function stripAcpTags(text: string): string {
    return text.replace(ACP_TAG_RE, "$1");
}

interface Signature {
    raw: string;
    empty: boolean;
    bits: Uint32Array;
    forecast?: Forecast;
}

// Weak owners are the actual BlockView / CCR entry, never reusable bN / mN
// ids. Dropping a session or the resident contents releases the index too.
// Two generations cap the process-wide bitsets, even across many sessions.
const GENERATION_BYTES = 4 * 1024 * 1024;
const BUILD_CHARS = 512 * 1024;
const MAX_ITEM_CHARS = 256 * 1024;
// The prediction window limits attribution only. A useful index stays live
// under the normal two-generation policy after its prediction has expired.
const PREDICTION_MS = 120_000;
type Forecast = { until: number };
let completed = 0;
let hits = 0;

class Generation {
    readonly entries = new WeakMap<object, Signature>();
    readonly pending = new Set<Forecast>();
    allocated = 0;
    estimatedBytes = 0;
    // Numeric accounting only. Never retain the owner, original or bitmap
    // through a metric. The estimate can lag until the next GC.
    readonly released = new FinalizationRegistry<{ bytes: number; forecast?: Forecast }>(({ bytes, forecast }) => {
        this.estimatedBytes -= bytes;
        if (forecast) this.pending.delete(forecast);
    });
}
let active = new Generation();
let previous = new Generation();

function settle(forecast: Forecast): boolean {
    return active.pending.delete(forecast) || previous.pending.delete(forecast);
}

function signature(owner: object, raw: string): Signature | undefined {
    const hit = active.entries.get(owner) ?? previous.entries.get(owner);
    if (hit?.raw === raw) return hit;
    if (hit?.forecast) settle(hit.forecast);
    return undefined;
}

export function archiveIndexSnapshot() {
    const now = performance.now();
    for (const generation of [active, previous]) {
        // Predictions are inserted in deadline order. Demand-built rows
        // never enter this set, and the dashboard never walks user data.
        for (const item of generation.pending) {
            if (item.until > now) break;
            generation.pending.delete(item);
        }
    }
    const pending = active.pending.size + previous.pending.size;
    return {
        completed, hits, pending, unused: completed - hits - pending,
        estimatedBytes: active.estimatedBytes + previous.estimatedBytes, ttlMs: PREDICTION_MS,
    };
}

// Use the same UTF-16 code units and whole-string lowercasing as substring.
// Adjacent pairs keep two-character CJK terms indexable. Hash collisions
// can only include extra rows. The kernel verifies every positive match.
function pair(text: string, i: number): number {
    const key = (text.charCodeAt(i - 1) << 16) | text.charCodeAt(i);
    return Math.imul(key, 0x9e3779b1) >>> 0;
}

function build(owner: object, raw: string, text: string, forecast?: Forecast): Signature {
    const lower = text.toLowerCase();
    const words = 1 << Math.ceil(Math.log2(Math.max(8, Math.min(4096, lower.length / 8))));
    const bits = new Uint32Array(words);
    for (let i = 1; i < lower.length; i++) {
        const hash = pair(lower, i);
        bits[(hash >>> 15) & (words - 1)] |= 1 << (hash >>> 27);
    }
    const bytes = bits.byteLength + 128;
    if (active.allocated + bytes > GENERATION_BYTES) {
        previous = active;
        active = new Generation();
    }
    active.allocated += bytes;
    active.estimatedBytes += bytes;
    const entry = { raw, empty: text.length === 0, bits, forecast };
    active.entries.set(owner, entry);
    active.released.register(entry, { bytes, forecast });
    if (forecast) {
        active.pending.add(forecast);
        completed++;
    }
    return entry;
}

// A resident prediction needs no database read. Warm the same signature
// consulted by demand search and keep no second copy of the source text.
export function warmArchiveIndex(owner: object, raw: string): boolean {
    if (raw.length < 128 || raw.length > MAX_ITEM_CHARS || signature(owner, raw) ||
        Buffer.byteLength(raw, "utf8") > MAX_ITEM_CHARS) return false;
    build(owner, raw, stripAcpTags(raw), { until: performance.now() + PREDICTION_MS });
    return true;
}

function possible(bits: Uint32Array, term: string): boolean {
    for (let i = 1; i < term.length; i++) {
        const hash = pair(term, i);
        if (!(bits[(hash >>> 15) & (bits.length - 1)] & (1 << (hash >>> 27)))) return false;
    }
    return true;
}

interface ArchiveRow {
    text: string;
    command?: string;
    /** Only session-backed rows need wrapper stripping and indexing. */
    owner?: object;
}

export function rankArchive<T extends ArchiveRow>(
    rows: T[], query: string, terms: string[], toDoc: (entry: T) => SearchDoc,
) {
    // Keep enumeration authoritative for deletes and tie order. Bound new
    // indexing work per call. Excess, tiny and one-character queries scan
    // normally and never trade recall for the memory or CPU ceiling.
    let remaining = BUILD_CHARS;
    const filter = query.length <= 256 && terms.length > 0 && terms.every(term => term.length >= 2);
    let entries: T[] = [];
    let skipped = 0;
    // Every indexed row can be probed. Credit a prediction only when the
    // caller actually returns that original/CCR result after applying top-k.
    let probed: Map<object, Forecast> | undefined;
    function returned(row: T | undefined): void {
        const forecast = row?.owner && probed?.get(row.owner);
        if (forecast && settle(forecast) && forecast.until > performance.now()) hits++;
    }
    const unpack = (row: T, text = row.owner ? stripAcpTags(row.text) : row.text) => {
        if (text) entries.push(text === row.text ? row : { ...row, text });
    };
    for (const row of rows) {
        const { owner, text: raw, command } = row;
        if (!filter || !owner || raw.length < 128 || raw.length > MAX_ITEM_CHARS) {
            unpack(row);
            continue;
        }
        let index = signature(owner, raw);
        let clean: string | undefined;
        if (!index && raw.length <= remaining) {
            remaining -= raw.length;
            clean = stripAcpTags(raw);
            index = build(owner, raw, clean);
        }
        if (index?.empty) continue;
        const cmd = command?.toLowerCase();
        // Command matches bypass the bitmap. A row rejected here may also
        // return through the full-corpus BM25 fallback, without using a warm hit.
        if (index && !(cmd && terms.some(term => cmd.includes(term)))) {
            if (!terms.some(term => possible(index.bits, term))) {
                skipped++;
                continue;
            }
            const forecast = index.forecast;
            if (forecast && forecast.until > performance.now() && (active.pending.has(forecast) || previous.pending.has(forecast))) {
                (probed ??= new Map()).set(owner, forecast);
            }
        }
        unpack(row, clean);
    }
    // A BM25 fallback/supplement needs the entire original corpus for
    // document frequencies, lengths, tie order and evidence highlighting.
    const complete = skipped ? () => {
        entries = [];
        for (const row of rows) unpack(row);
        skipped = 0;
        return entries.map(toDoc);
    } : undefined;
    const ranking = rankSearchCandidates(entries.map(toDoc), query, terms, complete);
    return { entries, ranking, returned, total: entries.length + skipped };
}
