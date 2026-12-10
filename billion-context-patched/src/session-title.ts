import type { CoreMessage } from "acp-kernel";

/**
 * Title/display helpers for agent-spawned subagent sessions.
 *
 * OpenCode's subagent dispatch sends the child ONE user-role message: the
 * machine-written prefix below, a newline, then the parent's task text
 * (anomalyco/opencode packages/core/src/tool/plugin/subagent.ts and
 * config/plugin/command.ts: [SUBAGENT_PROMPT_PREFIX, prompt].join("\n")).
 * The prefix repeats verbatim across every child session, so the raw
 * message makes a list full of identical rows; the task after the prefix
 * is the real title source. #2118/#2286 established the same
 * evidence-permitlist discipline for other host-injected user-role
 * fragments.
 *
 * Keep this marker evidence-based: it is a fixed protocol string, not a
 * keyword filter. The dispatch envelope itself is parsed separately in
 * subagent-sessions.ts; this helper only covers the prompt text that
 * reaches the title deriver.
 */
export const SUBAGENT_PROMPT_PREFIX = "You are a subagent spawned by another session.";

const SUBAGENT_PROMPT_PREFIX_CI = SUBAGENT_PROMPT_PREFIX.toLowerCase();

export function isSubagentPrompt(text: string | undefined): boolean {
    const t = (text ?? "").trim();
    if (!t) return false;
    return t.length >= SUBAGENT_PROMPT_PREFIX.length
        && t.slice(0, SUBAGENT_PROMPT_PREFIX.length).toLowerCase() === SUBAGENT_PROMPT_PREFIX_CI;
}

/**
 * The parent's task text after the dispatch prefix. undefined when the text
 * is not a dispatch prompt; "" when it is one with no task after the prefix.
 */
export function subagentPromptTask(text: string | undefined): string | undefined {
    const t = (text ?? "").trim();
    if (!isSubagentPrompt(t)) return undefined;
    return t.slice(SUBAGENT_PROMPT_PREFIX.length).trim();
}

const AG_SYSTEM_NOTICE_PREFIXES: ReadonlyArray<string> = [
    "the following is a <system_message>",
    "<system_message>",
];

/** True when a user-role message is an Antigravity-injected system notice
 *  (SessionStart snapshot, background-task notice, etc.) rather than a user prompt. */
function isAntigravitySystemNotice(text: string | undefined): boolean {
    const t = (text ?? "").trim();
    if (!t) return false;
    const lower = t.toLowerCase();
    return AG_SYSTEM_NOTICE_PREFIXES.some((p) => lower.startsWith(p));
}

/** Extract the delegated task body from an Antigravity subagent / swarm dispatch
 *  message wrapped in <SYSTEM_MESSAGE>\n[Message] ... content=<task>.
 *  Returns undefined for plain SessionStart hooks or other non-task system notices. */
export function extractAntigravityTaskMessage(text: string | undefined): string | undefined {
    const s = (text ?? "").trim();
    if (!isAntigravitySystemNotice(s)) return undefined;
    // Match block-level <SYSTEM_MESSAGE> tags (not the literal tag mentioned inside the preamble prose),
    // scanning each block in case a SessionStart block precedes a [Message] dispatch block.
    const blockRe = /^<SYSTEM_MESSAGE\b[^>]*>\r?\n?([\s\S]*?)(?:\r?\n?<\/SYSTEM_MESSAGE>(?=\s*(?:\r?\n|$))|$)/gim;
    let m: RegExpExecArray | null;
    while ((m = blockRe.exec(s)) !== null) {
        const inner = (m[1] ?? "").trim();
        const msgMatch = /\[Message\][^\r\n]*?\bcontent=([\s\S]*)$/i.exec(inner);
        if (!msgMatch) continue;
        const body = msgMatch[1]
            .replace(/<\/SYSTEM_MESSAGE>\s*$/i, "")
            .trim()
            .replace(/^#{1,6}\s+/, "")
            .replace(/\s+/g, " ")
            .trim();
        if (body) return body;
    }
    return undefined;
}

/** Strip Antigravity XML request envelopes (<USER_REQUEST>, <ADDITIONAL_METADATA>,
 *  <USER_SETTINGS_CHANGE>) and leading markdown heading markers so dashboard titles
 *  show the user's actual request instead of XML boilerplate. Plain text passes through. */
export function stripAntigravityTitleEnvelope(text: string): string {
    let s = text.trim();
    if (!s) return "";
    if (isAntigravitySystemNotice(s)) {
        return extractAntigravityTaskMessage(s) ?? "";
    }
    const hasAgEnvelope = /<(?:USER_REQUEST|ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)\b/i.test(s);
    if (hasAgEnvelope) {
        const reqOpen = /<USER_REQUEST\b[^>]*>/i.exec(s);
        if (reqOpen) {
            const afterOpen = s.slice(reqOpen.index + reqOpen[0].length);
            const reqClose = /<\/USER_REQUEST>/i.exec(afterOpen);
            s = reqClose ? afterOpen.slice(0, reqClose.index) : afterOpen;
        }
        s = s
            .replace(/<ADDITIONAL_METADATA\b[^>]*>[\s\S]*?(?:<\/ADDITIONAL_METADATA>|$)/gi, "")
            .replace(/<USER_SETTINGS_CHANGE\b[^>]*>[\s\S]*?(?:<\/USER_SETTINGS_CHANGE>|$)/gi, "")
            .replace(/<\/?USER_REQUEST\b[^>]*>/gi, "")
            .trim();
        s = s.replace(/^#{1,6}\s+/, "");
    }
    return s.replace(/\s+/g, " ").trim();
}

/**
 * The display title for a session row, shared by every surface that shows a
 * session's name (web list, web detail handoff, `bili export` list + handoff).
 *
 * A host-provided name (pi /name) always wins. Otherwise, when the stored
 * title is the subagent dispatch boilerplate and a first-block topic exists,
 * the topic is shown instead: the boilerplate is byte-identical across every
 * child session and identifies nothing, while the first block's topic is the
 * task the child actually worked on. #7590/#7595.
 *
 * `title` may be the already-merged `hostTitle ?? title` (the storage fast
 * path) — the hostTitle parameter disambiguates, so a host name still wins.
 * Returns undefined when there is no title at all (callers render their own
 * "(untitled)" / 无标题 fallback).
 */
export function displaySessionTitle(
    hostTitle: string | null | undefined,
    title: string | null | undefined,
    firstBlockTopic: string | null | undefined,
): string | undefined {
    const stored = hostTitle || title;
    if (!stored) return undefined;
    if (hostTitle) return stored;
    if (firstBlockTopic && isSubagentPrompt(stored)) return firstBlockTopic;
    if (isAntigravitySystemNotice(stored)) {
        const delegated = extractAntigravityTaskMessage(stored);
        if (delegated) return delegated;
        return firstBlockTopic || undefined;
    }
    const cleaned = stripAntigravityTitleEnvelope(stored);
    if (!cleaned) return firstBlockTopic || undefined;
    return cleaned;
}

/**
 * The first-block topic/summary lead as a list hint: whitespace-normalized,
 * capped at 48 chars — the exact value the web list's firstBlockHint shows,
 * so every surface that falls back to it renders the same string. #7590/#7595.
 */
export function topicLeadFrom(
    topic: string | null | undefined,
    summary: string | null | undefined,
): string | undefined {
    const raw = topic || summary;
    if (!raw) return undefined;
    let hint = String(raw).replace(/\s+/g, " ").trim();
    if (!hint) return undefined;
    if (hint.length > 48) hint = hint.slice(0, 48) + "…";
    return hint;
}

/** First compression block's topic (or summary lead) as a hint, from an in-memory block list. */
export function firstBlockTopicLead(
    blocks: ReadonlyArray<{ topic?: string; summary?: string }>,
): string | undefined {
    const fb = blocks.find((b) => b.topic || b.summary);
    if (!fb) return undefined;
    return topicLeadFrom(fb.topic, fb.summary);
}

// Host-injected contextual user fragments: machine-generated context sent as
// USER-role messages ahead of the first real question (codex: AGENTS.md
// instructions, environment context). Using one as the session title locks the
// title to launch boilerplate forever (#2118). Evidence-permitlist mirroring
// codex's own type_markers (openai/codex codex-rs/context-fragments/src/fragment.rs
// matches_marked_text: trimmed text starts with open AND ends with close, ASCII
// case-insensitive) — extend only with source evidence, never keyword filters.
const CONTEXTUAL_USER_FRAGMENT_MARKERS: ReadonlyArray<readonly [string, string]> = [
    ["# AGENTS.md instructions", "</INSTRUCTIONS>"],
    ["<environment_context>", "</environment_context>"],
];

function asciiCI(hay: string, needle: string): boolean {
    if (hay.length !== needle.length) return false;
    for (let i = 0; i < hay.length; i++) {
        const h = hay.charCodeAt(i);
        const n = needle.charCodeAt(i);
        if (h === n) continue;
        const hl = h >= 65 && h <= 90 ? h + 32 : h;
        const nl = n >= 65 && n <= 90 ? n + 32 : n;
        if (hl !== nl) return false;
    }
    return true;
}

export function isContextualUserFragment(text: string): boolean {
    const t = text.trim();
    if (!t) return false;
    return CONTEXTUAL_USER_FRAGMENT_MARKERS.some(([open, close]) =>
        asciiCI(t.slice(0, open.length), open) && asciiCI(t.slice(t.length - close.length), close));
}

// Host-injected notification user fragments (dsh / deepseek-harness): machine-
// generated notices spliced into the conversation as USER-role messages ahead
// of the first real question — using one locks the set-once title to launch
// boilerplate forever (#2286). Same evidence-permitlist discipline as #2118 —
// extend only with source evidence, never keyword filters. Sources
// (deepseek-ai/deepseek-harness, MIT):
//   packages/interaction/user-approval/src/index.ts:
//     `The approval policy changed from "${previous}" to "${policy}" ...`
//   packages/core/system-prompt/src/index.ts joinContextSections +
//   packages/core/agent-loop/src/runtime-context.ts CLEARED:
//     `Current runtime context ...`
//   packages/context/time-context/src/index.ts:
//     `Time sampled while preparing turn N, step M: <ts>` — its
//     `Browser time zone for this request:` line is embedded in that ONE
//     message, never sent standalone, so no separate prefix for it.
//   #7085: dsh 0.2.2-rc.3 wraps its injected notifications (the reworded
//     runtime-context snapshot and its siblings) in a \x3csystem-reminder\x3e
//     envelope; the envelope itself is the prefix — a real user question
//     never opens with it.
const AUTO_INJECTED_NOTIFICATION_PREFIXES: ReadonlyArray<string> = [
    "The approval policy changed from",
    "Current runtime context",
    "Time sampled while preparing turn",
    "\x3csystem-reminder\x3e",
    "The following is a <SYSTEM_MESSAGE>",
    "<SYSTEM_MESSAGE>",
];

export function isAutoInjectedNotification(text: string): boolean {
    const t = text.trim();
    if (!t) return false;
    return AUTO_INJECTED_NOTIFICATION_PREFIXES.some((p) => asciiCI(t.slice(0, p.length), p));
}

/** Derive a short human-readable title from the first real user text message.
 *  Used so the web UI can show "Fix auth bug" instead of an opaque hash.
 *  Contextual fragments (#2118) and host-injected notifications (#2286) are
 *  skipped — if no real question has arrived yet, no title is set and
 *  derivation retries on later requests. Agent-spawned subagent sessions get
 *  an identical machine-written dispatch prefix + the parent's task in ONE
 *  first user message: the prefix is stripped and the task becomes the title
 *  (a prefix-only prompt yields no title and derivation retries on later
 *  requests); the web list additionally falls back to the first block topic
 *  for old sessions that already persisted the boilerplate (#7590). */
export function deriveTitle(messages: CoreMessage[]): string | undefined {
    for (const m of messages) {
        if (m.role !== "user" || m.contentType !== "text") continue;
        const raw = m.text ?? "";
        if (!raw.trim()) continue;
        if (isContextualUserFragment(raw)) continue;
        const agTask = extractAntigravityTaskMessage(raw);
        if (agTask) {
            return agTask.length > 60 ? agTask.slice(0, 57) + "\u2026" : agTask;
        }
        if (isAutoInjectedNotification(raw)) continue;
        const task = subagentPromptTask(raw);
        const unwrapped = stripAntigravityTitleEnvelope(task === undefined ? raw : task);
        const clean = unwrapped.replace(/\s+/g, " ").trim();
        if (!clean) continue;
        return clean.length > 60 ? clean.slice(0, 57) + "\u2026" : clean;
    }
    return undefined;
}
