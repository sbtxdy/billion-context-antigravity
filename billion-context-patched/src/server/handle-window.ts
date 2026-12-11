// Per-request context window resolution and session-aware output headroom reservation (split from src/server/handle.ts).

import { defaultPrompts, type Config, type PackSurface, type Prompts } from "acp-kernel";
import { resolveCompress, resolveCompressPrompts, resolveCompressSurfaceDetailed, resolveRequestConfig, type CompressSettings } from "../compress-settings.js";
import { FALLBACK_EFFECTIVE_WINDOW_FLOOR, findRouteKey, lookupContextLimit, resolveConfiguredOutputLimit, resolveModelEntry } from "../config.js";
import { bundledSnapshotOutputLimit, contextFromRegistry, peekRegistryContext } from "../registry.js";
import { hostIdForLog } from "../log-mask.js";
import type { Session } from "../session.js";
import { normalizeUpstreamOrigin, provenCompletionReserve, reserveOutputHeadroom, shouldReserveOutputHeadroom, type WireProtocol } from "../util.js";
import { capRegistryWindowByStandard, expandedContextSuffixWindow, launcherContextWindow, launcherMaxOutput, noteWindowSource } from "./context-window.js";
import type { CcrSettings } from "../ccr-store.js";
import { warnModelNameMissIfNew, warnRouteMissIfNew } from "./routing.js";
import { outputBudgetField, readOutputBudget } from "./budget.js";
import { headroomEffectiveLogged, headroomFallbackLogged } from "./image-budget.js";
import type { InboundRequest, RequestEnv } from "./handle-inbound.js";

export interface InitialWindowConfig {
    reqConfig: Config;
    resolvedNativeWindow: number | undefined;
    windowShrinkReason: "operator" | "codex" | undefined;
    codexWindowNetsOutput: boolean;
    nativeFromFallback: boolean;
    ratchetableWindowModel: string | undefined;
    reqPrompts: Prompts;
    reqSurface: PackSurface;
    reqSurfacePack: string;
    wsSourceForLog: string | undefined;
    resolvedCcrCfg: CcrSettings | undefined;
    resolvedSearchPlanAware: boolean;
    reqModelId: string | undefined;
}

export async function resolveInitialWindowConfig(
    inbound: InboundRequest,
    env: RequestEnv,
): Promise<InitialWindowConfig> {
    const { opts, config, log } = env;
    const { parsed, providerDestUrl, requestModel } = inbound;
    // Per-request context limit + compression tuning: look up body.model against
    // the per-route model declaration first, then the built-in table / registry.
    // Compress settings (global → provider → model) merge deepest-field-wins and
    // are applied on top of the resolved limit. `compress.contextLimit` (an
    // absolute number, a "70%" string of the native window, or unset → native)
    // overrides the table.
    let reqConfig = config;
    // #736: the resolved NATIVE window (before the compress.modelContextLimit
    // override and the codex align) plus what shrank the effective window below
    // it — threaded into preflightCompressIfNeeded so a fail-fast can tell the
    // operator that their own setting, not the upstream, is the wall they hit.
    let resolvedNativeWindow: number | undefined;
    let windowShrinkReason: "operator" | "codex" | undefined;
    // The window was clamped to a codex live-table value that already reserves
    // codex's own output headroom (effective_context_window_percent) — see
    // codexWindowNetsOutputHeadroom. Gates the default output reservation below.
    let codexWindowNetsOutput = false;
    // True when the resolved native window came from a low-confidence fallback
    // (built-in table / env default) instead of an authoritative source — such
    // windows get an effective-floor after output-headroom reservation (see
    // FALLBACK_EFFECTIVE_WINDOW_FLOOR). Cleared when an async registry hit
    // replaces the value.
    let nativeFromFallback = false;
    // C4 (PR #7684): model judged on the anonymous default window THIS request
    // (set inside the window block; read again where the session is bound, to
    // apply / record the session-local ratchet).
    let ratchetableWindowModel: string | undefined;
    // Effective compression prompts for this request: resolved from the same
    // three-level cascade (global → provider → model) as the limit above, then
    // threaded into every prepare* path so the system prompt, the nudge text,
    // and the compress-loop system prompt all use one consistent Prompts set
    // (kernel contract: renderNudgeText and the adapter prompt must match).
    let reqPrompts: Prompts = defaultPrompts;
    let reqSurface: PackSurface = {};
    let reqSurfacePack = "default";
    let wsSourceForLog: string | undefined;
    // [#1097] host-only CCR policy for this request scope (three-level
    // merge); resolved before the session is bound, then stamped onto it below so
    // every view / injection / execution site reads one value.
    let resolvedCcrCfg: CcrSettings | undefined;
    // [#1336] host-only plan-aware search flag for this request scope (three-
    // level merge); stamped onto the session below like the other per-request
    // policies. Off unless compress.search.planAware=true at some level.
    let resolvedSearchPlanAware = false;
    let reqModelId: string | undefined;
    if (parsed && typeof parsed === "object") {
        // Gemini's model lives in the request path, every other wire carries it
        // in the body — either way the window/config block below needs one.
        const model = requestModel;
        reqModelId = typeof model === "string" ? model : undefined;
        if (model) {
            const embeddedUrl = providerDestUrl;
            // Native-window resolution order: (0) per-request TIER EVIDENCE
            // that this request runs on an expanded tier — (a) the client's
            // `anthropic-beta` larger-context negotiation (context-1m-… →
            // 1,000,000) or (b) an [Nm]-suffixed model name (claude-opus-5-5[1m]
            // → 1M) — the most direct evidence of the window the upstream will
            // serve, so it outranks every static source (the model table /
            // registry list the STANDARD window, e.g. 200K for claude); (1) a cooperative
            // plugin's report (the agent's own config — most authoritative, gated
            // on the x-bili-plugin marker so a plain client cannot rewrite the
            // nudge denominator by name); (1b) the launcher's per-model
            // windows (BILI_LAUNCHER_MODEL_WINDOWS — the client's own
            // models.json/models.yml contextWindow, authoritative for this
            // deployment, no header trust needed since only the launcher
            // sets the env); (2) the user's per-route per-model declaration —
            // operator-controlled and deployment-specific: the same model name
            // can have different windows behind different relays (a private
            // relay may serve gpt-5.6-sol at 272K while models.dev lists the
            // official 1M), so an explicit declaration always outranks the
            // auto-fetched registry (#344); (3) a WARM models.dev registry
            // cache (daily refresh — outranks the static table whenever
            // already resident; peek never fetches, cold start skips to (4)
            // without blocking) — for TIER-GATED families (claude-) a registry
            // value above the built-in standard window is capped back to the
            // standard when rank 0 saw no tier evidence (#1321: models.dev
            // advertises the max tier, plain plans serve the standard one);
            // (4) the built-in CONTEXT_LIMIT_TABLE
            // fallback. Operator tuning via compress.modelContextLimit still
            // outranks everything inside resolveRequestConfig.
            const host = (() => { try { return embeddedUrl ? new URL(embeddedUrl).host : undefined; } catch { return undefined; } })();
            const suffixWindow = expandedContextSuffixWindow(model);
            const hasTierEvidence = suffixWindow !== undefined;
            const launcherWindow = launcherContextWindow(model);
            const configuredModelEntry = resolveModelEntry(opts.routes, embeddedUrl, model);
            const configuredWindow = configuredModelEntry.entry?.context && configuredModelEntry.entry.context > 0 ? configuredModelEntry.entry.context : undefined;
            const operatorWindowTuned = resolveCompress(opts.routes, embeddedUrl, model, opts.compress).modelContextLimit !== undefined;
            const routeKey = findRouteKey(opts.routes, embeddedUrl);
            const providerKeys = Object.keys(opts.routes);
            const routeLabel = routeKey !== undefined
                ? hostIdForLog(routeKey)
                : (providerKeys.length > 0 ? "miss" : "none");
            let diagOrigin: string | undefined;
            if (embeddedUrl) {
                try {
                    const u = new URL(embeddedUrl);
                    if (u.host) diagOrigin = `${u.protocol}//${u.host}`;
                } catch {}
            }
            const peekWindow = capRegistryWindowByStandard(model, peekRegistryContext(model, host), hasTierEvidence);
            let native = suffixWindow
                ?? launcherWindow
                ?? configuredWindow
                ?? peekWindow
                ?? lookupContextLimit(model);
            nativeFromFallback = !suffixWindow && !launcherWindow && !peekWindow && !configuredWindow && !operatorWindowTuned;
            if (!native) {
                native = capRegistryWindowByStandard(model, await contextFromRegistry(model, host), hasTierEvidence);
                if (native) nativeFromFallback = false;
            }
            reqConfig = resolveRequestConfig(config, opts.routes, embeddedUrl, model, native, opts.compress, { ...opts.namedProviders ?? {} });
            if (native === undefined && !operatorWindowTuned) ratchetableWindowModel = model;
            {
                const wsSource = suffixWindow ? "model-suffix" : launcherWindow ? "launcher" : configuredWindow ? "configured" : peekWindow ? "registry-peek" : native ? "table-or-registry" : "default";
                wsSourceForLog = wsSource;
                if (noteWindowSource(model)) {
                    log("info", `[window] model=${model} source=${wsSource} native=${native ?? "none"} base=${reqConfig.modelContextLimit} launcher=${launcherWindow ?? "none"} configured=${configuredWindow ?? "none"} peek=${peekWindow ?? "none"} fallback=${nativeFromFallback} upstream=${embeddedUrl ? hostIdForLog(embeddedUrl) : "none"} route=${routeLabel}`);
                    if (configuredModelEntry.viaNormalization && configuredWindow !== undefined)
                        log("info", `[window] model=${model} matched providers entry "${configuredModelEntry.declaredName}" via separator/case normalization (client renamed the model id) — configured=${configuredWindow}`);
                    if (nativeFromFallback && native === undefined) {
                        log("warn", `[window] model=${model} resolved to NOTHING (no tier evidence, launcher report, configured declaration, registry entry, or built-in table match) — sizing against the anonymous default ${reqConfig.modelContextLimit}; declare providers.<upstream>.models.${model}.context (and .output) for this deployment to size it properly (#5490)`);
                    }
                }
            }
            const declaredNames = routeKey !== undefined ? Object.keys(opts.routes[routeKey]?.models ?? {}) : [];
            if (routeKey === undefined && providerKeys.length > 0) warnRouteMissIfNew(diagOrigin, model, providerKeys, log);
            else if (routeKey !== undefined && declaredNames.length > 0 && configuredModelEntry.entry === undefined) warnModelNameMissIfNew(diagOrigin, model, declaredNames, log);
            resolvedNativeWindow = native;
            if (operatorWindowTuned && native !== undefined && reqConfig.modelContextLimit < native) {
                windowShrinkReason = "operator";
            }
            const compressCfg = resolveCompress(opts.routes, embeddedUrl, model, opts.compress);
            // [#1207 owner decision] CCR is opt-in on every lane: the raw
            // three-level merge IS the arming decision — no `ccr` key at any
            // level leaves resolvedCcrCfg undefined and the session never
            // arms. Turn it on only by setting compress.ccr.enabled=true at
            // some config level, after local verification.
            resolvedCcrCfg = compressCfg.ccr;
            resolvedSearchPlanAware = compressCfg.search?.planAware === true;
            reqPrompts = resolveCompressPrompts(compressCfg);
            const surfaceRes = resolveCompressSurfaceDetailed(compressCfg);
            reqSurface = surfaceRes.surface;
            reqSurfacePack = surfaceRes.packName;
        }
    }
    return {
        reqConfig,
        resolvedNativeWindow,
        windowShrinkReason,
        codexWindowNetsOutput,
        nativeFromFallback,
        ratchetableWindowModel,
        reqPrompts,
        reqSurface,
        reqSurfacePack,
        wsSourceForLog,
        resolvedCcrCfg,
        resolvedSearchPlanAware,
        reqModelId,
    };
}

export interface SessionHeadroomResult {
    reqConfig: Config;
    requestEffectiveConfig: Config;
    nativeWindow: number;
    wsSourceForLog: string | undefined;
    pendingWindowFallback: { model: string; window: number } | undefined;
    pendingWindowResolution: { m: string; s: string; b: number } | undefined;
    headroomOrigin: string | undefined;
    skipForV1Internal: boolean;
}

export function resolveSessionHeadroom(
    inbound: InboundRequest,
    protocol: WireProtocol,
    initial: InitialWindowConfig,
    session: Session,
    sessionId: string,
    headroomCap: number,
    resolvedHeadroomCompress: CompressSettings,
    env: RequestEnv,
): SessionHeadroomResult {
    const { opts, config, log } = env;
    const { parsed, providerDestUrl, route, upstreamOrigin, requestModel, v1Meta } = inbound;
    let { reqConfig, wsSourceForLog } = initial;
    const { codexWindowNetsOutput, nativeFromFallback, ratchetableWindowModel, reqModelId } = initial;

    // #987: the window is NEVER learned from traffic — no self-heal read
    // here. Only the one-shot emergency shrink (armed on the overflow
    // itself) reacts to a wrong declared window.
    // Reserve the model's OUTPUT budget for this turn from the window so the
    // kernel's nudge/truncate bands sit below (window - reserved) and a
    // context+output overflow can't happen on a small window (e.g. 100k with a
    // large max_tokens — the most common "context blew up" cause; none of the
    // three layers reserved room for the output before this). #4205: EVERY
    // wire reserves unless the route carries positive evidence of a separate
    // output budget (real-Claude routing — api.anthropic.com or a claude-*
    // model id; see shouldReserveOutputHeadroom / hasSeparateOutputBudgetEvidence).
    // The old blanket anthropic exemption is what let wrapper providers on
    // that wire (DeepSeek /anthropic bills completion against the same
    // window) 400 at the wall (#3900); proven-share learning (#3973) composes
    // here later. The request's own budget field is the exact
    // output budget requested for THIS turn, so it is precise and per-request;
    // when the harness omits every budget field (#924 fallback below) the
    // model's declared max output stands in for it.
    // #896: headroomCap (compress.outputHeadroomMaxPct, default 0.25, aligned
    // with billion-context-pi #207) caps the reservation at headroomCap × window
    // — reserved = min(maxOutput, headroomCap × window). Replies longer than the
    // reservation overflow once; the self-heal above recovers it next turn.
    // Only reserve when it leaves a usable window (maxOutput < window);
    // otherwise the request is degenerate (output >= whole window) and the
    // self-heal above handles the resulting overflow. Feeds reqConfig (→
    // processTurn `config`), so diagNudge shows the reserved window (no extra log).
    let nativeWindow = reqConfig.modelContextLimit;
    let pendingWindowFallback: { model: string; window: number } | undefined;
    // C4 (PR #7684): window ratchet — a model with no declared window rides
    // the anonymous default until this session's own billing proves the
    // upstream window bigger: settleUsageReport raises
    // session.metadata.windowRatchet[model] to 2× the observation
    // (monotonic) when a turn BILLS beyond the window the request was
    // judged on. Re-resolve the request config with the raised number so
    // preflight/nudge judge against it (declared windows are never in the
    // ratchet map; an operator-tuned window outranks it by construction).
    if (ratchetableWindowModel !== undefined) {
        const ratchetedRaw = ((session.metadata.windowRatchet ?? {}) as Record<string, unknown>)[ratchetableWindowModel];
        if (typeof ratchetedRaw === "number" && Number.isFinite(ratchetedRaw) && ratchetedRaw > nativeWindow) {
            reqConfig = resolveRequestConfig(config, opts.routes, providerDestUrl, ratchetableWindowModel, ratchetedRaw, opts.compress, { ...opts.namedProviders ?? {} });
            nativeWindow = reqConfig.modelContextLimit;
            wsSourceForLog = "ratchet";
            // Session-scoped key: noteWindowSource's set is process-global, so
            // without the session id the "applied" line would fire once for
            // the first session and stay silent for every other session
            // with the same model@window pair.
            const ratchetLogKey = `${sessionId}@${ratchetableWindowModel}@${ratchetedRaw}`;
            if (noteWindowSource(ratchetLogKey)) {
                log("info", `[window-ratchet-applied] model=${ratchetableWindowModel} session=${sessionId}: billing proved the anonymous default small — judging this request against the session-raised window ${nativeWindow} (source=ratchet; monotonic, session-local)`);
            }
        }
        // Record what window THIS request judged the model on: the billing
        // funnel compares the next successful report against this number.
        pendingWindowFallback = { model: ratchetableWindowModel, window: nativeWindow };
    }
    const headroomOrigin = normalizeUpstreamOrigin(route?.rewrittenUrl ?? upstreamOrigin);
    // #3450 follow-up (#3973): a 400 that stated a completion share disproves
    // any separate-wall evidence for this origin+model — judging input against
    // the full window would re-earn the same 400 every turn (#3738: nudge and
    // preflight must judge on a number the upstream will accept). #4205 made
    // the reservation the default for every wire without separate-budget
    // evidence, so the proven share now forces the reservation where that
    // evidence exists and clamps the resulting window below (see provenWindow).
    const provenReserve = provenCompletionReserve(
        session.stats,
        headroomOrigin,
        requestModel ?? (parsed as { model?: string }).model,
    );
    // A codex live-table window already nets out codex's own output
    // headroom; reserving bili's default share on top double-counts it and
    // walls the session below codex's own auto-compact point. An explicit
    // operator outputHeadroomMaxPct and a proven completion share still apply.
    const operatorHeadroomCap = resolvedHeadroomCompress.outputHeadroomMaxPct !== undefined;
    const skipForCodexWindow = codexWindowNetsOutput && !operatorHeadroomCap;
    // Antigravity / CloudCode v1internal defaults to no 25% output headroom
    // reservation so 1M models keep their 40%/44%/46% thresholds intact unless
    // the operator explicitly sets compress.outputHeadroomMaxPct or an upstream
    // overflow proves a completion share (provenReserve > 0).
    const skipForV1Internal = v1Meta !== undefined && !operatorHeadroomCap;
    const reserveByProtocol = shouldReserveOutputHeadroom(protocol, headroomOrigin, requestModel) && !skipForCodexWindow && !skipForV1Internal;
    if (skipForCodexWindow && provenReserve === 0) {
        const skipModel = String(requestModel ?? "?");
        if (!headroomFallbackLogged.has(`${skipModel}|codex-netted`)) {
            headroomFallbackLogged.add(`${skipModel}|codex-netted`);
            log("info", `[headroom] model=${skipModel}: no output reservation — the codex-aligned window ${reqConfig.modelContextLimit} already nets out codex's own output headroom (effective_context_window_percent); set compress.outputHeadroomMaxPct to reserve anyway`);
        }
    }
    let pendingWindowResolution: { m: string; s: string; b: number } | undefined;
    if (reserveByProtocol || provenReserve > 0) {
        const p = parsed as Record<string, unknown>;
        const outField = outputBudgetField(p);
        let maxOutput = (outField ? readOutputBudget(p, outField) : undefined) ?? 0;
        // #924: harnesses that omit every output-budget field (Codex native
        // Responses sends no max_output_tokens — openai/codex#36180) still get
        // the upstream's own default output cap applied, so reserving nothing
        // leaves the nudge/truncate bands able to overflow with one long
        // reply. Fall back to the model's declared max output — per-route
        // config first (operator-declared, outranks auto-fetched data, same
        // order as the window resolution #344), then the models.dev registry
        // ceiling — through the SAME capped reservation below. Unknown model
        // → 0 → today's behavior.
        // The registry tier reads the BUILD-TIME FLOOR, not the mutable
        // runtime cache (#8093): loadRegistry() upgrades that cache
        // asynchronously, so a cross-provider scan that later picks up a
        // larger ceiling (e.g. ≥ window) would hit reserveOutputHeadroom's
        // degenerate cliff and flip headroom reservation off mid-session.
        // Output headroom fallback: launcher > configured > registry
        if (!(maxOutput > 0)) {
            // Launcher env channel (#971): the client's OWN config declares
            // this model's output ceiling (codex model_max_output_tokens,
            // pi/omp maxTokens, opencode limit.output, codebuddy
            // maxOutputTokens) — handed over at launch time. Below
            // runtime-info (per-request plugin truth) but above the
            // generic configured/registry sources, same rank order as the
            // window chain's launcher tier (1b).
            const fbLauncher = requestModel ?? (parsed as { model?: string }).model;
            const launcherMax = fbLauncher !== undefined ? launcherMaxOutput(fbLauncher) : undefined;
            if (typeof launcherMax === "number" && launcherMax > 0) {
                maxOutput = launcherMax;
                if (!headroomFallbackLogged.has(`${fbLauncher}|launcher`)) {
                    headroomFallbackLogged.add(`${fbLauncher}|launcher`);
                    log("info", `[headroom] model=${fbLauncher}: request carries no output budget; reserving against launcher max output ${launcherMax} (#971)`);
                }
            }
        }
        if (!(maxOutput > 0)) {
            const fbModel = requestModel ?? (parsed as { model?: string }).model;
            if (fbModel) {
                let host: string | undefined;
                try { host = providerDestUrl ? new URL(providerDestUrl).host : undefined; } catch { host = undefined; }
                const cfgOut = resolveConfiguredOutputLimit(opts.routes, providerDestUrl, fbModel);
                const regOut = bundledSnapshotOutputLimit(fbModel, host);
                const budget = cfgOut !== undefined ? cfgOut : regOut;
                if (typeof budget === "number" && budget > 0) {
                    maxOutput = budget;
                    const source = cfgOut !== undefined ? "configured" : "registry";
                    if (!headroomFallbackLogged.has(`${fbModel}|${source}`)) {
                        headroomFallbackLogged.add(`${fbModel}|${source}`);
                        log("info", `[headroom] model=${fbModel}: request carries no output budget; reserving against ${source} max output ${budget} (#924)`);
                    }
                }
            }
        }
        if (provenReserve > 0 && !reserveByProtocol) {
            // Proven share outranks the client-side fallbacks: it is what
            // the upstream already counted into a rejection on this exact
            // origin+model, so window − proven share is the input it accepts.
            if (provenReserve > maxOutput) maxOutput = provenReserve;
            const proofModel = requestModel ?? (parsed as { model?: string }).model ?? "?";
            if (!headroomFallbackLogged.has(`${proofModel}|proven-completion`)) {
                headroomFallbackLogged.add(`${proofModel}|proven-completion`);
                log("info", `[headroom] model=${proofModel}: reserving the PROVEN completion share ${provenReserve} although ${skipForCodexWindow ? "the codex-aligned window already nets out codex's own output headroom" : `protocol ${protocol ?? "unknown"} is exempt`} (#3450) — this origin+model billed completion inside the wall in an earlier rejection; judging input against ${nativeWindow} - ${provenReserve}`);
            }
        }
        // #2283 sub-defect 1: emit [window-change] when the per-session resolution
        // triple (model/source/base) moves mid-session. Placed pre output-headroom so
        // #2096's per-request max_tokens reservation can't read as a base change.
        {
            const curRes = { m: reqModelId ?? "?", s: wsSourceForLog ?? "?", b: reqConfig.modelContextLimit };
            const prevRes = session.metadata?.lastWindowResolution as { m: string; s: string; b: number } | undefined;
            if (prevRes !== undefined && (prevRes.m !== curRes.m || prevRes.s !== curRes.s || prevRes.b !== curRes.b)) {
                // #5490: landing mid-session on the ANONYMOUS DEFAULT (the new
                // model resolved to nothing) is the dangerous shape — a long
                // conversation suddenly judged against a guessed base, which
                // is how a 1M-resident session reads 1567% and EMERGENCY-folds
                // on one picker click. Operator-tuned "default" keeps info:
                // that value is owned by the operator, not a guess.
                const landsOnAnonymousDefault = curRes.s === "default" && nativeFromFallback;
                log(landsOnAnonymousDefault ? "warn" : "info", `[${session.id}] [window-change] ${prevRes.m}/${prevRes.s}/${prevRes.b} -> ${curRes.m}/${curRes.s}/${curRes.b} (mid-session window resolution changed; nudge/preflight now judge against base ${curRes.b} pre-output-headroom, source=${curRes.s})${landsOnAnonymousDefault ? ` LANDING ON THE ANONYMOUS DEFAULT: model=${curRes.m} has no window evidence — the session now judges against the guessed base until it is declared (providers.<upstream>.models.${curRes.m}.context) (#5490)` : ""} (#2283)`);
            }
            pendingWindowResolution = curRes;
        }
        let reserved = reserveOutputHeadroom(reqConfig.modelContextLimit, maxOutput, headroomCap);
        // Fallback-derived windows are optimistic guesses: never let the
        // output-headroom reservation push the effective window below the
        // floor (issue #282: 128k table − 64k max_tokens → 64k effective
        // for a 1M-window model). If the real window is smaller, the first
        // upstream overflow self-heals it.
        if (nativeFromFallback && reserved < FALLBACK_EFFECTIVE_WINDOW_FLOOR) {
            log("info", `[${session.id}] fallback context window floored: ${reserved} → ${FALLBACK_EFFECTIVE_WINDOW_FLOOR} (model=${String(requestModel ?? "?")} not authoritatively identified; self-heal corrects it if the real window is smaller)`);
            reserved = FALLBACK_EFFECTIVE_WINDOW_FLOOR;
        }
        // The #896 cap bounds GUESSED budgets; a proven share is measured —
        // the upstream already counted it in a rejection on this origin+model —
        // so the window may never stay above (declared window − proven share).
        if (provenReserve > 0 && nativeWindow > provenReserve) {
            const provenWindow = nativeWindow - provenReserve;
            if (provenWindow < reserved) reserved = provenWindow;
        }
        if (reserved !== reqConfig.modelContextLimit) {
            // #8153: the nudge percentage bands (usage / pressure /
            // escalation) judge against the UNRESERVED window — a 48K
            // output reservation must not pull the 70%/75% lines down by
            // the same amount. The kernel keeps the reserved window for its
            // absolute token budgets (truncate thresholds); bandBaseLimit
            // is band-only. Absent bandBaseLimit = legacy (bands judge
            // modelContextLimit), so non-reserved paths are byte-identical.
            reqConfig = { ...reqConfig, modelContextLimit: reserved, bandBaseLimit: reqConfig.modelContextLimit };
            // #2096: the [window] line above already went out with the
            // pre-reservation base — surface the value nudge/preflight
            // actually judge against, once per model|value. The clamp's
            // native-window guarantee is stated here so the two windows
            // can't be read as one in an incident log.
            const headroomModel = String(requestModel ?? "?");
            if (!headroomEffectiveLogged.has(`${headroomModel}|${reserved}`)) {
                headroomEffectiveLogged.add(`${headroomModel}|${reserved}`);
                log("info", `[headroom] model=${headroomModel}: effective window ${nativeWindow} -> ${reserved} (reserved ${nativeWindow - reserved} for max output ${maxOutput}, cap ${headroomCap} via compress.outputHeadroomMaxPct) — nudge percentage bands judge against the full ${nativeWindow} (bandBaseLimit, #8153); absolute budgets/preflight judge input against ${reserved}; the outgoing max_tokens clamp still guards the full ${nativeWindow}; a session overflow arm can judge even lower ([arm-judge]) (#2096, #3837, #5191)`);
            }
        }
    }
    const requestEffectiveConfig = reqConfig;

    return {
        reqConfig,
        requestEffectiveConfig,
        nativeWindow,
        wsSourceForLog,
        pendingWindowFallback,
        pendingWindowResolution,
        headroomOrigin,
        skipForV1Internal,
    };
}
