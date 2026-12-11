import type { Session } from "./session.js";

export interface ContextObservation {
    sessionId: string;
    tokens: number;
    source: "usage" | "estimate";
    at: number;
    generation: string;
}

// Plausibility band for admitting a sample: outside it, the report and the
// payload it bills demonstrably don't correspond (placeholder billing, relay
// echo, mock upstreams) — a ratio there must never teach a factor.
export const CALIBRATION_SAMPLE_MIN = 0.2;
export const CALIBRATION_SAMPLE_MAX = 5;

// Final clamp on the published factor: bounds how far calibration can move
// any decision away from the raw estimate, in BOTH directions since #2366.
// It was one-way (max 1, "deflate only") by PR #1940's design: inflated
// estimates were deemed safe because they just fire early, with the overflow
// arm as backstop. That premise failed empirically on CJK routes — the
// estimator runs 2.4–4.0× BELOW real billing there (#2366 evidence: 53K
// estimated vs 152,903 billed), so under-estimating routes published k̂=1
// forever: the >1 samples were collected into the ring and discarded at
// publish, and every decision (preflight trigger, output budget, the
// agent-visible status) stayed in the wrong caliber until the window filled
// past recoverable compression. The max now bounds symmetric inflation at 4×:
// it covers the measured CJK band and stays BELOW CALIBRATION_SAMPLE_MAX (5),
// so non-corresponding reports are still rejected before the clamp sees them.
// Wild values remain bounded by the evidence gates: ≥2 recent samples agreeing
// within ×2, keyed by route AND model, MIN_ESTIMATE floor.
export const CALIBRATION_CLAMP_MIN = 0.25;
export const CALIBRATION_CLAMP_MAX = 4;

// Evidence requirements: ≥2 recent same-route samples agreeing within ×2.
// One lucky/degenerate pair must not flip every estimate on the route.
export const CALIBRATION_SAMPLE_WINDOW = 3;

export function currentContextObservation(session: Session): ContextObservation | undefined {
    const raw = session.metadata?.publicContextObservation;
    if (!raw || typeof raw !== "object") return undefined;
    const o = raw as Record<string, unknown>;
    if (o.sessionId !== session.id || typeof o.tokens !== "number" || !Number.isFinite(o.tokens) || o.tokens < 0 ||
        (o.source !== "usage" && o.source !== "estimate") || typeof o.at !== "number" || !Number.isFinite(o.at) || o.at < 0 ||
        typeof o.generation !== "string" || o.generation.length === 0) return undefined;
    return { sessionId: session.id, tokens: o.tokens, source: o.source, at: o.at, generation: o.generation };
}

// #3803: deterministic key-sorted JSON — the fingerprint must be stable under
// field reordering (a host that emits the same knobs in a different order must
// NOT flip the cache-partition identity between requests). Exported: the
// persist-side metadata fold gate (#5506) fingerprints with the same
// canonicalization so live-vs-disk comparisons are like-for-like.
export function canonicalJson(v: unknown): string {
    if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
    if (Array.isArray(v)) return "[" + v.map(canonicalJson).join(",") + "]";
    const obj = v as Record<string, unknown>;
    const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
    return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(obj[k])).join(",") + "}";
}
