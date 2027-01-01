import { defaultCountTokens } from "acp-kernel";
import { toolFail, toolOk, type ProxyToolResult } from "../proxy-tool-result.js";
import type { Session } from "../session.js";
import { applyEstimateCalibration, currentCalibrationFactor } from "../util.js";

export const IN_TURN_PER_REF_RETRIEVE_LIMIT = 5;
const IN_TURN_MAX_RETRIEVE_HITS = 8;
const IN_TURN_MAX_RETRIEVE_ROUNDS = 4;
const IN_TURN_MAX_SEARCH_HITS = 8;
export const IN_TURN_MAX_INLINE_RETRIEVE_TOKENS = 32_000;

function resolveInlineTokenCap(maxInlineTokens?: number): number {
    return typeof maxInlineTokens === "number" && Number.isFinite(maxInlineTokens) && maxInlineTokens > 0
        ? Math.floor(maxInlineTokens)
        : IN_TURN_MAX_INLINE_RETRIEVE_TOKENS;
}

/** The turn total already includes this round's calls. Convert its remaining
 *  allowance to local tokens once, then reserve the arguments before slicing. */
export function planInlineRetrieve(
    used: number, argumentsText: string, session: Session, model: unknown, origin?: string, maxInlineTokens?: number,
) {
    const { stats } = session;
    const factor = currentCalibrationFactor(stats, model ?? session.metadata?.lastModel);
    const calFactor = Math.min(2, Math.max(1, applyEstimateCalibration(1, factor, stats.calibratedEstimateOrigin, origin)));
    const available = Math.floor((resolveInlineTokenCap(maxInlineTokens) - used) / calFactor);
    return { calFactor, replyTokens: Math.max(0, available - defaultCountTokens(argumentsText)) };
}

function retrieveControlNotice(toolName: string, result: ProxyToolResult): boolean {
    return result.text.startsWith(`[${toolName} skipped:`) || result.text.startsWith(`[${toolName} PAUSED`) ||
        result.text.startsWith(`[${toolName} BLOCKED`);
}

export function deliveredRetrieve(toolName: string, result: ProxyToolResult): boolean {
    return result.outcome === "success" && !retrieveControlNotice(toolName, result);
}

export function inlineRetrieveTokens(argumentsText: string, receipt: string, calFactor: number): number {
    return Math.ceil((defaultCountTokens(argumentsText) + defaultCountTokens(receipt)) * calFactor);
}

interface TurnRetrieveBudgetState {
    deliveredKeys: Set<string>;
    deferredDeliveredKeys: Map<string, string>;
    hits: number;
    rounds: number;
    inlineTokens: number;
    searchHits: number;
    consecutivePausedOnlyRounds: number;
    countByRef: Map<string, number>;
    exportedPathByRef: Map<string, string>;
}

interface RoundRetrieveTracking {
    executedRetrieve: boolean;
    executedUsefulWork: boolean;
    hadPausedOrSkipped: boolean;
    lastDeliveredRetrieveIdx: number;
    retrievedInlineTokens: number;
}

export function createTurnRetrieveBudgetState(
    initialDeferredKeys?: ReadonlyMap<string, string>,
): TurnRetrieveBudgetState {
    return {
        deliveredKeys: new Set<string>(),
        deferredDeliveredKeys: initialDeferredKeys ? new Map(initialDeferredKeys) : new Map<string, string>(),
        hits: 0,
        rounds: 0,
        inlineTokens: 0,
        searchHits: 0,
        consecutivePausedOnlyRounds: 0,
        countByRef: new Map<string, number>(),
        exportedPathByRef: new Map<string, string>(),
    };
}

export function createRoundRetrieveTracking(): RoundRetrieveTracking {
    return {
        executedRetrieve: false,
        executedUsefulWork: false,
        hadPausedOrSkipped: false,
        lastDeliveredRetrieveIdx: -1,
        retrievedInlineTokens: 0,
    };
}

export function evaluateInTurnRetrieveOrSearchGate(input: {
    state: TurnRetrieveBudgetState;
    roundState: RoundRetrieveTracking;
    round: number;
    toolName: string;
    isRetrieveCall: boolean;
    isSearchCall: boolean;
    rawRetrieveRef: string;
    sessionExportedPath?: string;
    retrieveCallKey?: string;
    retrieveEntryHash?: string;
    loopContextLimit: number;
    currentLoopTokens: number;
    maxInlineTokens?: number;
    log: (msg: string) => void;
}): ProxyToolResult | undefined {
    const { state, roundState, round, toolName, isRetrieveCall, isSearchCall, rawRetrieveRef } = input;
    const inlineTokenCap = resolveInlineTokenCap(input.maxInlineTokens);
    const projectedLoopTokens = input.currentLoopTokens + roundState.retrievedInlineTokens;
    if (
        isRetrieveCall &&
        state.hits >= 2 &&
        input.loopContextLimit > 0 &&
        projectedLoopTokens >= input.loopContextLimit * 0.90
    ) {
        input.log(
            `[acp-loop] round ${round}: blocked ${toolName} under high context pressure (${projectedLoopTokens}/${input.loopContextLimit} tok, ${state.hits} retrieve(s) / ~${state.inlineTokens} tok already inline this turn)`,
        );
        return toolFail(
            `[${toolName} PAUSED: context is at ${Math.round((projectedLoopTokens / input.loopContextLimit) * 100)}% (${projectedLoopTokens}/${input.loopContextLimit} tok) after ${state.hits} in-turn retrieval(s). Stop paging raw archived blobs into this turn — call compress on consumed spans first, or use files/facts already retrieved above.]`,
        );
    }
    if (isRetrieveCall && rawRetrieveRef && state.exportedPathByRef.has(rawRetrieveRef)) {
        const exportedPath = state.exportedPathByRef.get(rawRetrieveRef)!;
        input.log(`[acp-loop] round ${round}: skipped ${toolName} for #${rawRetrieveRef} (already exported this turn)`);
        return toolOk(
            `[${toolName} skipped: #${rawRetrieveRef} was already exported in full to ${exportedPath} earlier in this turn. Finish this step and read ${exportedPath} with your file tool, or answer using the slices already returned above.]`,
        );
    }
    if (isRetrieveCall && rawRetrieveRef && input.sessionExportedPath) {
        input.log(`[acp-loop] round ${round}: skipped ${toolName} for #${rawRetrieveRef} (already exported earlier in this session)`);
        return toolOk(
            `[${toolName} skipped: #${rawRetrieveRef} was already exported in full to ${input.sessionExportedPath} earlier in this session. Read ${input.sessionExportedPath} directly with your file tool instead of re-fetching via ${toolName}.]`,
        );
    }
    if (
        isRetrieveCall &&
        rawRetrieveRef &&
        input.retrieveCallKey &&
        input.retrieveEntryHash &&
        state.deferredDeliveredKeys.get(input.retrieveCallKey) === input.retrieveEntryHash
    ) {
        input.log(`[acp-loop] round ${round}: skipped ${toolName} for #${rawRetrieveRef} (identical deferred result already delivered in preceding user turn)`);
        return toolOk(
            `[${toolName} skipped: #${rawRetrieveRef} with identical parameters was just delivered in the preceding deferred result turn above — read that content instead of re-fetching.]`,
        );
    }
    if (isRetrieveCall && rawRetrieveRef && (state.countByRef.get(rawRetrieveRef) ?? 0) >= IN_TURN_PER_REF_RETRIEVE_LIMIT) {
        const count = state.countByRef.get(rawRetrieveRef) ?? 0;
        input.log(`[acp-loop] round ${round}: paused ${toolName} for #${rawRetrieveRef} (per-ref in-turn limit ${IN_TURN_PER_REF_RETRIEVE_LIMIT})`);
        return toolOk(
            `[${toolName} PAUSED for #${rawRetrieveRef}: already retrieved ${count}× in this turn. Stop re-paging #${rawRetrieveRef} and use the slices or exported file already returned above.]`,
        );
    }
    if (isRetrieveCall && state.hits >= IN_TURN_MAX_RETRIEVE_HITS) {
        input.log(`[acp-loop] round ${round}: paused ${toolName} (in-turn retrieve hit limit ${IN_TURN_MAX_RETRIEVE_HITS})`);
        return toolOk(
            `[${toolName} PAUSED: reached ${state.hits} in-turn retrieval(s) (budget ${IN_TURN_MAX_RETRIEVE_HITS}). Stop paging archived blobs and produce your response or host tool call now using the retrieved content above.]`,
        );
    }
    if (isRetrieveCall && round >= 2 && state.rounds >= IN_TURN_MAX_RETRIEVE_ROUNDS) {
        input.log(`[acp-loop] round ${round}: paused ${toolName} (in-turn retrieve round limit ${IN_TURN_MAX_RETRIEVE_ROUNDS})`);
        return toolOk(
            `[${toolName} PAUSED: reached ${state.rounds} in-turn retrieval round(s) (budget ${IN_TURN_MAX_RETRIEVE_ROUNDS} rounds / ${IN_TURN_MAX_RETRIEVE_HITS} hits). Stop serial paging and produce your response or host tool call now using the retrieved content above; batch multiple ${toolName} calls in one turn when needed.]`,
        );
    }
    if (isRetrieveCall && state.inlineTokens >= inlineTokenCap) {
        input.log(
            `[acp-loop] round ${round}: paused ${toolName} (in-turn inline token budget ~${state.inlineTokens}/${inlineTokenCap} tok)`,
        );
        return toolOk(
            `[${toolName} PAUSED: reached ~${state.inlineTokens}/${inlineTokenCap} inline retrieval tokens in this turn. Stop paging raw archived content inline — answer using the retrieved slices above, call compress on consumed spans, or read exported files directly with your file tool.]`,
        );
    }
    if (isSearchCall && state.searchHits >= IN_TURN_MAX_SEARCH_HITS) {
        input.log(`[acp-loop] round ${round}: paused search_context (in-turn search hit limit ${IN_TURN_MAX_SEARCH_HITS})`);
        return toolOk(
            `[search_context PAUSED: reached ${state.searchHits} in-turn search(es) (budget ${IN_TURN_MAX_SEARCH_HITS}). Stop issuing additional search_context queries this turn and produce your response or host tool call now using the matches already returned above.]`,
        );
    }
    return undefined;
}

export function recordExecutedProxyToolOutcome(input: {
    state: TurnRetrieveBudgetState;
    roundState: RoundRetrieveTracking;
    toolName: string;
    argumentsText: string;
    isRetrieveCall: boolean;
    isSearchCall: boolean;
    rawRetrieveRef: string;
    result: ProxyToolResult;
    calFactor: number;
    resultIndex: number;
}): void {
    const { state, roundState, toolName, isRetrieveCall, isSearchCall, rawRetrieveRef, result } = input;
    if (isRetrieveCall && rawRetrieveRef && result.exportedPath) {
        state.exportedPathByRef.set(rawRetrieveRef, result.exportedPath);
    }
    if (isRetrieveCall && deliveredRetrieve(toolName, result)) {
        state.hits += 1;
        roundState.executedRetrieve = true;
        roundState.executedUsefulWork = true;
        roundState.lastDeliveredRetrieveIdx = input.resultIndex;
        const estInlineTok = inlineRetrieveTokens(input.argumentsText, result.text, input.calFactor);
        roundState.retrievedInlineTokens += estInlineTok;
        state.inlineTokens += estInlineTok;
        if (rawRetrieveRef) {
            state.countByRef.set(rawRetrieveRef, (state.countByRef.get(rawRetrieveRef) ?? 0) + 1);
        }
        return;
    }
    if (isRetrieveCall && retrieveControlNotice(toolName, result)) {
        roundState.hadPausedOrSkipped = true;
        return;
    }
    if (isSearchCall && result.outcome === "success" && !result.text.startsWith("[search_context skipped:")) {
        state.searchHits += 1;
        roundState.executedUsefulWork = true;
        return;
    }
    if (isSearchCall && result.text.startsWith("[search_context skipped:")) {
        roundState.hadPausedOrSkipped = true;
        return;
    }
    if (toolName === "acp_status" && result.text.startsWith("[acp_status skipped:")) {
        roundState.hadPausedOrSkipped = true;
        return;
    }
    roundState.executedUsefulWork = true;
}

export function finishRetrieveRound(
    state: TurnRetrieveBudgetState,
    roundState: RoundRetrieveTracking,
    proxyResults: Array<{ name: string; result: string }>,
    realCalls: number,
    maxInlineTokens?: number,
): void {
    if (!roundState.executedRetrieve) return;
    state.rounds += 1;
    if (realCalls !== 0 || roundState.lastDeliveredRetrieveIdx < 0) return;
    const inlineTokenCap = resolveInlineTokenCap(maxInlineTokens);
    if (
        state.hits < IN_TURN_MAX_RETRIEVE_HITS &&
        state.rounds < IN_TURN_MAX_RETRIEVE_ROUNDS &&
        state.inlineTokens < inlineTokenCap
    ) {
        return;
    }
    const entry = proxyResults[roundState.lastDeliveredRetrieveIdx];
    if (!entry || entry.result.includes("BUDGET WARNING:")) return;
    const why =
        state.hits >= IN_TURN_MAX_RETRIEVE_HITS
            ? `${state.hits}/${IN_TURN_MAX_RETRIEVE_HITS} hits`
            : state.rounds >= IN_TURN_MAX_RETRIEVE_ROUNDS
                ? `${state.rounds}/${IN_TURN_MAX_RETRIEVE_ROUNDS} rounds`
                : `~${state.inlineTokens}/${inlineTokenCap} inline tok`;
    entry.result = `${entry.result}\n\n[${entry.name} BUDGET REACHED (${why} this turn): do NOT call ${entry.name} again in this turn — further calls will be paused and waste an extra round. Produce your response or host tool call now using the content above.]`;
}

export function noteConsecutivePausedOnlyRound(
    state: TurnRetrieveBudgetState,
    roundState: RoundRetrieveTracking,
    reRequest: boolean,
): number {
    state.consecutivePausedOnlyRounds =
        reRequest && roundState.hadPausedOrSkipped && !roundState.executedUsefulWork
            ? state.consecutivePausedOnlyRounds + 1
            : 0;
    return state.consecutivePausedOnlyRounds;
}
