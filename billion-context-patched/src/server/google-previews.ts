import { defaultCountTokens, matchToolPattern, type Config, type CoreMessage } from "acp-kernel";
import type { BiliMessage } from "acp-kernel/wire";
import { withCommandPreviews } from "../adaptive-command.js";
import { planAdaptiveContext } from "../adaptive-context.js";
import { contentStoreOf } from "../ccr-store.js";
import { incrementalReadPreviews } from "../incremental-read.js";
import { coveredRealHistoryIds, type Session } from "../session.js";
import { isAutoInjectedNotification, isContextualUserFragment, isSubagentPrompt, stripAntigravityTitleEnvelope } from "../session-title.js";
import { googleSavingsScale } from "./google-ingress.js";

function taskFocus(messages: readonly BiliMessage[], known: ReadonlySet<string>) {
    const ids = new Set<string>();
    const last = messages.at(-1);
    if (last?.contentType !== "tool-result" || last.wireIndex === undefined) return;
    for (let i = messages.length - 1; i >= 0 && i >= messages.length - 128; i--) {
        const m = messages[i]!;
        if (m.wireIndex === last.wireIndex && m.contentType === "tool-result" && !known.has(m.id)) {
            if (ids.size < 4) ids.add(m.id);
        }
        if (m.role !== "user" || m.contentType !== "text" || !m.text || m.summaryOfBlockId || m.id.startsWith("acp_")) continue;
        if (!ids.size || m.text.length > 32_768 || isSubagentPrompt(m.text) || /^\s*(?:<|#\s*)?CHECKPOINT\b/i.test(m.text)) return;
        if (isAutoInjectedNotification(m.text) || isContextualUserFragment(m.text)) continue;
        const text = stripAntigravityTitleEnvelope(m.text);
        if (!text) continue;
        if (text.length > 4096) return;
        const request: CoreMessage = { id: m.id, role: "user", contentType: "text", text };
        return { request, ids };
    }
}

// A prior raw ID alone does not prove the model can see the old file. Require
// the same inbound prefix and a complete, untransformed previous result.
function visibleReads(session: Session, cfg: NonNullable<Config["ccr"]>, messages: readonly CoreMessage[]) {
    const visible = new Set<string>();
    const { state } = session;
    const previous = state.lastPassIds;
    if (!previous?.length || previous.length >= messages.length || session.inFlight > 1 ||
        previous.some((id, i) => messages[i]?.id !== id)) return visible;
    const folded = coveredRealHistoryIds(state.blocks);
    const store = contentStoreOf(session);
    const committed = (session.metadata.batchPrune as { committed?: Record<string, unknown> } | undefined)?.committed;
    for (let i = Math.max(0, messages.length - 64); i < previous.length; i++) {
        const m = messages[i]!;
        if (m.contentType !== "tool-result" || !m.text || !/^(?:default_api:)?(?:view_file|read_file)$/.test(m.toolName ?? "")) continue;
        const ref = state.messageRefs.byRaw[m.id];
        if (!ref || folded.has(m.id) || committed?.[m.id] || state.remintMap?.[m.id] || store.byRef[ref] ||
            state.viewLatches?.[ref]?.hidden || state.viewLatches?.[ref]?.text != null ||
            state.emergencyTruncateLatch?.some(e => e.ref === ref) || state.absorbed?.some(e => e.resultMessageId === m.id)) continue;
        if (!cfg.excludeTools.some(p => matchToolPattern(m.toolName!, p)) && defaultCountTokens(m.text) >= cfg.minToolTokens) continue;
        visible.add(m.id);
    }
    return visible;
}

/** Main-agent arrivals only. Counting uses a session copy and discards the
 * kernel's returned store. Nothing here modifies historical placeholders. */
export function googlePreviews(
    config: Config, messages: readonly BiliMessage[], known: ReadonlySet<string>, session: Session, pause = false,
): Config {
    const current = pause ? config : withCommandPreviews(config, messages, known);
    const cfg = current.ccr;
    if (!cfg?.enabled || !known.size) return current;
    const last = messages.at(-1);
    if (last?.contentType !== "tool-result" || known.has(last.id)) return current;
    const focus = cfg.taskFocus && cfg.previewMode === "structured" ? taskFocus(messages, known) : undefined;
    const reads = cfg.incrementalReads && /^(?:default_api:)?(?:view_file|read_file)$/.test(last.toolName ?? "")
        ? incrementalReadPreviews(messages, known, visibleReads(session, cfg, messages)) : undefined;
    if (!focus && !reads?.size) return current;
    return { ...current, ccr: { ...cfg, ...(focus && { ingressFocus: focus }),
        ...(reads?.size && { ingressPreviews: reads }) } };
}

/** Mirror the pause on a count probe without arming the experimental floor. */
export function countPreviews(
    config: Config, messages: readonly BiliMessage[], known: ReadonlySet<string>, session: Session,
    model?: string, origin = session.stats.lastInputTokensOrigin ?? "", images = 0,
): Config {
    const tokens = session.stats.lastInputTokens;
    const trial = config.ccr?.compactCommands && tokens > 0 && !session.stats.pendingFoldUsage && !session.stats.compressCreditTokens
        ? planAdaptiveContext(session, config, model, origin, messages, known,
            { tokens, scale: googleSavingsScale(session, model, origin), images }) : undefined;
    return googlePreviews(config, messages, known, session, trial?.suppressCommandPreviews);
}
