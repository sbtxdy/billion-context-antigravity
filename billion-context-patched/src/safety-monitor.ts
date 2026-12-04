/**
 * Read-only rolling 5-hour quota-burn monitor for Antigravity background safety
 * reviews (`requestType=agent_monitoring`).
 *
 * Strictly observational: never intercepts, modifies, or delays upstream
 * requests, and never persists request payloads, headers, or paths.
 */
import { randomUUID } from "node:crypto";
import { kvStore } from "./persist.js";
import { persistDebounceMs, persistMaxDelayMs } from "./knobs.js";

const BOOT_INSTANCE_TAG = randomUUID().slice(0, 8);

const SAFETY_NS = "safety-monitor";
const SAFETY_KEY = "v1";

const SAFETY_WINDOW_MS = 5 * 60 * 60 * 1000;
const HEAVY_BURST_WINDOW_MS = 5 * 60 * 1000;
const HEAVY_PAYLOAD_BYTES = 150_000;
const PRECHECK_WARN_COUNT = 3500;
const PRECHECK_CRITICAL_COUNT = 4400;
const HEAVY_BURST_WARN_COUNT = 3;
const HTTP_429_WARN_COUNT = 3;
const HTTP_429_CRITICAL_COUNT = 8;
const MAX_STORED_EVENTS = 6000;
const MERGE_MAX_EVENTS = 6000;

interface SafetyMonitorEvent {
    id?: string;
    ts: number;
    model: string;
    bytes: number;
    estTokens: number;
    heavy: boolean;
    status?: number;
}

interface SafetyMonitorSummary {
    windowHours: number;
    totalCalls: number;
    precheckCalls: number;
    heavyCalls: number;
    heavyBurst5m: number;
    http429Count: number;
    maxPayloadBytes: number;
    lastCallAt: number | null;
    lastHeavyAt: number | null;
    last429At: number | null;
    models: Record<string, number>;
    status: "ok" | "warn" | "critical";
    reasons: string[];
}

const HEAVY_MODEL_RE = /(?:sonar|severe_internal_risks)/i;

let events: SafetyMonitorEvent[] = [];
let eventSeq = 0;
let timer: NodeJS.Timeout | null = null;
let pendingSince: number | null = null;
let hydrated = false;
let kvChain: Promise<void> = Promise.resolve();

function isHeavySafetyReview(model: string, bytes: number): boolean {
    return HEAVY_MODEL_RE.test(model) || bytes >= HEAVY_PAYLOAD_BYTES;
}

function pruneEvents(nowMs: number): void {
    const cutoff = nowMs - SAFETY_WINDOW_MS;
    if (events.length === 0) return;
    let firstValid = 0;
    while (firstValid < events.length && events[firstValid]!.ts < cutoff) {
        firstValid += 1;
    }
    if (firstValid > 0) events = events.slice(firstValid);
    if (events.length > MAX_STORED_EVENTS) {
        events = events.slice(events.length - MAX_STORED_EVENTS);
    }
}

function parseSnapshot(raw: unknown): SafetyMonitorEvent[] {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
    const list = (raw as { events?: unknown }).events;
    if (!Array.isArray(list)) return [];
    const out: SafetyMonitorEvent[] = [];
    for (const item of list) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const r = item as Record<string, unknown>;
        if (
            typeof r.ts === "number" && Number.isFinite(r.ts) && r.ts > 0 &&
            typeof r.model === "string" &&
            typeof r.bytes === "number" && Number.isFinite(r.bytes) && r.bytes >= 0 &&
            typeof r.estTokens === "number" && Number.isFinite(r.estTokens) && r.estTokens >= 0
        ) {
            out.push({
                ...(typeof r.id === "string" && r.id ? { id: r.id.slice(0, 64) } : {}),
                ts: r.ts,
                model: r.model.slice(0, 128),
                bytes: Math.floor(r.bytes),
                estTokens: Math.floor(r.estTokens),
                heavy: Boolean(r.heavy),
                ...(typeof r.status === "number" && Number.isFinite(r.status) ? { status: Math.floor(r.status) } : {}),
            });
        }
    }
    return out;
}

function mergeEvents(localList: readonly SafetyMonitorEvent[], remoteList: readonly SafetyMonitorEvent[], nowMs: number): SafetyMonitorEvent[] {
    const cutoff = nowMs - SAFETY_WINDOW_MS;
    const byKey = new Map<string, SafetyMonitorEvent>();
    const pushItem = (e: SafetyMonitorEvent, preferIncoming: boolean): void => {
        if (e.ts < cutoff) return;
        const key = e.id ? `id:${e.id}` : `f:${e.ts}|${e.model}|${e.bytes}|${e.estTokens}`;
        const prev = byKey.get(key);
        if (!prev) {
            byKey.set(key, e);
            return;
        }
        if (preferIncoming) {
            byKey.set(key, e.status === undefined && prev.status !== undefined ? { ...e, status: prev.status } : e);
        } else if (prev.status === undefined && e.status !== undefined) {
            byKey.set(key, { ...prev, status: e.status });
        }
    };
    for (const e of remoteList) pushItem(e, false);
    for (const e of localList) pushItem(e, true);
    const combined = Array.from(byKey.values());
    combined.sort((a, b) => a.ts - b.ts);
    return combined.length > MERGE_MAX_EVENTS ? combined.slice(combined.length - MERGE_MAX_EVENTS) : combined;
}

function persistSnapshotNow(): Promise<void> {
    const store = kvStore();
    if (!store) return Promise.resolve();
    kvChain = kvChain.then(async () => {
        const nowMs = Date.now();
        pruneEvents(nowMs);
        const existing = parseSnapshot(await store.getKvAsync(SAFETY_NS, SAFETY_KEY));
        const merged = existing.length > 0 ? mergeEvents(events, existing, nowMs) : events.slice();
        events = merged;
        await store.setKvAsync(SAFETY_NS, SAFETY_KEY, { version: 1, events: merged });
    }).catch(() => {
        // Fail-open: never disturb proxy traffic on kv_store write contention.
    });
    return kvChain;
}

function schedulePersist(): void {
    const now = Date.now();
    if (pendingSince === null) pendingSince = now;
    if (timer) clearTimeout(timer);
    const budget = persistMaxDelayMs() - (now - pendingSince);
    timer = setTimeout(() => {
        timer = null;
        pendingSince = null;
        void persistSnapshotNow();
    }, Math.max(0, Math.min(persistDebounceMs(), budget)));
    timer.unref?.();
}

export function recordSafetyMonitorCall(input: {
    model: string;
    bytes: number;
    estTokens: number;
    ts?: number;
}): SafetyMonitorEvent {
    const ts = typeof input.ts === "number" && Number.isFinite(input.ts) ? input.ts : Date.now();
    const model = (input.model || "unknown").slice(0, 128);
    const bytes = Math.max(0, Math.floor(input.bytes));
    const estTokens = Math.max(0, Math.floor(input.estTokens));
    const evt: SafetyMonitorEvent = {
        id: `${BOOT_INSTANCE_TAG}-${ts}-${++eventSeq}`,
        ts,
        model,
        bytes,
        estTokens,
        heavy: isHeavySafetyReview(model, bytes),
    };
    events.push(evt);
    pruneEvents(ts);
    schedulePersist();
    return evt;
}

export function recordSafetyMonitorStatus(evt: SafetyMonitorEvent, status: number): void {
    if (!Number.isFinite(status) || status <= 0) return;
    evt.status = Math.floor(status);
    schedulePersist();
}

export function getSafetyMonitorSummary(nowMs = Date.now()): SafetyMonitorSummary {
    pruneEvents(nowMs);
    const burstCutoff = nowMs - HEAVY_BURST_WINDOW_MS;
    let precheckCalls = 0;
    let heavyCalls = 0;
    let heavyBurst5m = 0;
    let http429Count = 0;
    let maxPayloadBytes = 0;
    let lastCallAt: number | null = null;
    let lastHeavyAt: number | null = null;
    let last429At: number | null = null;
    const models: Record<string, number> = {};

    for (const e of events) {
        if (e.heavy) {
            heavyCalls += 1;
            if (e.ts >= burstCutoff) heavyBurst5m += 1;
            if (lastHeavyAt === null || e.ts > lastHeavyAt) lastHeavyAt = e.ts;
        } else {
            precheckCalls += 1;
        }
        if (e.status === 429) {
            http429Count += 1;
            if (last429At === null || e.ts > last429At) last429At = e.ts;
        }
        if (e.bytes > maxPayloadBytes) maxPayloadBytes = e.bytes;
        if (lastCallAt === null || e.ts > lastCallAt) lastCallAt = e.ts;
        models[e.model] = (models[e.model] ?? 0) + 1;
    }

    const totalCalls = events.length;
    const reasons: string[] = [];
    let status: "ok" | "warn" | "critical" = "ok";

    if (precheckCalls >= PRECHECK_CRITICAL_COUNT) {
        status = "critical";
        reasons.push(`precheck_cliff:${precheckCalls}/${PRECHECK_CRITICAL_COUNT}`);
    } else if (precheckCalls >= PRECHECK_WARN_COUNT) {
        status = "warn";
        reasons.push(`precheck_high:${precheckCalls}/${PRECHECK_CRITICAL_COUNT}`);
    }

    if (http429Count >= HTTP_429_CRITICAL_COUNT) {
        status = "critical";
        reasons.push(`429_avalanche:${http429Count}`);
    } else if (http429Count >= HTTP_429_WARN_COUNT) {
        if (status === "ok") status = "warn";
        reasons.push(`429_burst:${http429Count}`);
    }

    if (heavyBurst5m >= HEAVY_BURST_WARN_COUNT) {
        if (status === "ok") status = "warn";
        reasons.push(`heavy_burst_5m:${heavyBurst5m}`);
    }

    return {
        windowHours: 5,
        totalCalls,
        precheckCalls,
        heavyCalls,
        heavyBurst5m,
        http429Count,
        maxPayloadBytes,
        lastCallAt,
        lastHeavyAt,
        last429At,
        models,
        status,
        reasons,
    };
}

export async function hydrateSafetyMonitor(nowMs = Date.now()): Promise<void> {
    if (hydrated) return;
    const store = kvStore();
    if (!store) return;
    try {
        const raw = await store.getKvAsync(SAFETY_NS, SAFETY_KEY);
        const loaded = parseSnapshot(raw);
        if (loaded.length > 0) {
            events = mergeEvents(events, loaded, nowMs);
        }
        hydrated = true;
    } catch {
        // Fail-open on boot hydration errors.
    }
}

export async function flushSafetyMonitor(): Promise<void> {
    if (timer) {
        clearTimeout(timer);
        timer = null;
    }
    pendingSince = null;
    await persistSnapshotNow();
}

export function _resetSafetyMonitorForTest(): void {
    events = [];
    eventSeq = 0;
    hydrated = false;
    pendingSince = null;
    if (timer) {
        clearTimeout(timer);
        timer = null;
    }
    kvChain = Promise.resolve();
}
