import type { CompressionBlock, CompressionState, CoreMessage, SearchDoc, StoredEntry } from "acp-kernel";
import { rankSearchCandidates } from "./search-ranking.js";
import { isAutoInjectedNotification, isContextualUserFragment, isSubagentPrompt, stripAntigravityTitleEnvelope } from "./session-title.js";
import { isDroppedContentStore, isDroppedMetadata } from "./session-lazy.js";
import { preCompactionArchiveOf, type Session } from "./session.js";

function injected(text: string): boolean {
    return /^(?:<|#\s*)?CHECKPOINT\b/i.test(text.trimStart()) ||
        isAutoInjectedNotification(text) || isContextualUserFragment(text) || isSubagentPrompt(text);
}

// Distinguish machine-generated fragments (skip entirely) from a long human
// request that might supersede an earlier setting (never use as a decision).
function humanTurn(m: CoreMessage | undefined): string {
    if (m?.role !== "user" || m.contentType !== "text" || m.summaryOfBlockId || m.id.startsWith("acp_") ||
        !m.text || injected(m.text)) return "";
    if (m.text.length > 4096) return m.text;
    const text = stripAntigravityTitleEnvelope(m.text);
    return injected(text) ? "" : text;
}

// Only the current human turn supplies evidence. Never walk backwards past a
// tool response, system notice or delegated task to reuse an earlier question.
export function recallRequest(m: CoreMessage | undefined): string {
    const text = humanTurn(m);
    return text.length <= 512 ? text : "";
}

const COMMON = /^(?:this|that|what|when|where|which|about|from|with|please|continue|resume|previous|earlier|before|again|help|check|find|show|explain|remember|recall|history|context|task|code|project|search|继续|之前|上次|之前的|帮我|看看|回顾|历史记录|上下文)$/i;

function recallTerms(text: string): string[] {
    // A Chinese question often wraps the subject without spaces. Keep
    // contiguous subjects intact instead of treating every bigram as a vote.
    const cleaned = text.toLowerCase().replace(/(?:请|帮我|回顾|查一下|看看|上次|之前|先前|还记得|当时|是怎么|怎么|是什么|是多少|的|一下|这块)/gu, " ");
    const tokens = cleaned.match(/[a-z0-9][a-z0-9._/-]*[a-z0-9]|\p{Script=Han}{2,}/gu) ?? [];
    return [...new Set(tokens.filter(s => s.length <= 64 && !COMMON.test(s) &&
        (/\p{Script=Han}/u.test(s) || (s.length >= 3 && /[a-z]/.test(s)))))].slice(0, 12);
}

// A shared prefix is insufficient for code symbols (cacheLimit vs cacheLimitV2).
export function mentionAt(text: string, term: string, from = 0): number {
    while (from < text.length) {
        const i = text.indexOf(term, from);
        if (i < 0) break;
        const end = i + term.length;
        // The dot joins segments in a setting name, but may also end a sentence.
        const left = text[i - 1], right = text[end];
        if (!/[a-z0-9_-]/.test(left ?? "") && !/[a-z0-9_-]/.test(right ?? "") &&
            !(left === "." && /[\p{L}\p{N}_-]/u.test(text[i - 2] ?? "")) &&
            !(right === "." && /[\p{L}\p{N}_-]/u.test(text[end + 1] ?? ""))) return i;
        from = i + 1;
    }
    return -1;
}

export function latestField(question: string): string | undefined {
    const key = /^what is the (?:latest|current) (.+?)\??$/.exec(question)?.[1] ??
        /^(?:最新的?|当前的?|现在的?)(.+?)(?:是多少|是什么)\??$/.exec(question)?.[1] ??
        /^(.+?)(?:最新|当前|现在)(?:是多少|是什么)\??$/.exec(question)?.[1];
    return key?.trim();
}

const CORRECTION = /\b(?:actually|instead|correction|cancel|revoke|revert|undo|roll back|obsolete|superseded|no longer|forget|discard)\b|更正|撤销|撤回|取消|作废|改用|不再|别用|不要|回滚|改回|切回|还原|回退/i;
const UNNAMED_CHANGE = /^(?:(?:请(?:帮我)?|帮我|麻烦)\s*)?(?:改成|改为|修改为|设为|换成|切换到|(?:恢复|回到)(?:到)?(?:之前|上次|原来))|^(?:please\s+)?(?:(?:set|switch|change|restore)\s+(?:it|that|this)\b|go back to\b)/i;
const CHANGE = /^(?:的值\s*)?(?:从\s*[\p{L}\p{N}_.%+-]{1,64}\s*)?(?:设置为|设为|改为|改成|改用|修改为|改回|切换到|切回|回滚到|回退到|恢复[为到]|还原[为到])\s*/u;
const UNDO = /^(?:undo|revoke|cancel|revert|roll back)\s+(?:(?:the\s+)?(?:last\s+|previous\s+)?(?:change to|setting for)\s+)?$/;

function settingValue(raw: string | undefined): boolean {
    const value = raw?.trim().replace(/^([`'"])(.+)\1$/, "$2");
    if (!value || /^(?:what|which|where|how|why|when|whether|maybe|unknown|tbd)$/.test(value)) return false;
    if (/^\d+(?:\.\d+)?\s*(?:ms|s|seconds?|tokens?|秒|毫秒)$/.test(value)) return true;
    // Do not accept a value followed by an unspaced question or caveat.
    if (/\p{Script=Han}/u.test(value)) {
        return /^\p{Script=Han}{1,12}$/u.test(value) && !/多少|什么|哪个|哪种|如何|是否|先别|但是|没有|不|[几啥吗呢么哪或]/.test(value);
    }
    return /^[\p{L}\p{N}_+-][\p{L}\p{N}_.%+-]{0,63}$/u.test(value);
}

// A plain lookup may appear in the transcript being searched. Match the
// whole question rather than exempting all messages ending in a question mark.
function settingLookup(line: string, key: string): boolean {
    if (latestField(line) === key) return true;
    const en = /^what(?: is|'s) (?:the )?(?:(?:latest|current) )?(?:value of )?(.+?)\??$/.exec(line);
    const zh = /^(?:(?:请|帮我|请帮我)?(?:查一下|看一下|看看|查询)\s*)?(.+?)\s*(?:当前|现在|最新)?\s*(?:的值)?(?:是多少|是什么)\??$/.exec(line);
    return en?.[1] === key || zh?.[1] === key;
}

// Only accept a complete, key-specific user instruction. A cancellation
// points to its own source, never to a guessed value from an older block.
function settingDecision(line: string, key: string): boolean {
    // A key can itself be a verb in the instruction, e.g. "set set to 1".
    for (let at = mentionAt(line, key); at >= 0; at = mentionAt(line, key, at + key.length)) {
        let before = line.slice(0, at), after = line.slice(at + key.length);
        if (/^[`'"]/.test(after) && before.endsWith(after[0]!)) {
            before = before.slice(0, -1);
            after = after.slice(1);
        }
        if (decisionAt(before, after.replace(/[。.!]$/, "").trimEnd())) return true;
    }
    return false;
}

function decisionAt(before: string, after: string): boolean {
    if (/或|还是|并|然后|如果|的话|是否|要不要|[吗呢么]$/.test(after)) return false;
    const zh = before.trim().replace(/^更正[,:]\s*/, "").replace(/^(?:请(?:帮我)?|麻烦(?:帮我)?|帮我)\s*/, "");
    if (/^(?:撤销|撤回|取消|作废)\s*(?:刚才|上一?次|之前)?\s*对?$/.test(zh) &&
        /^\s*(?:的?\s*(?:修改|更改|设置|配置|变更))?$/.test(after)) return true;
    if (!before && /^(?:\s*已(?:经)?(?:取消|撤销|撤回|作废)|\s+is (?:cancelled|canceled|revoked))$/.test(after)) return true;
    const en = before.replace(/^(?:actually|correction)[,:]?\s+/, "").replace(/^please\s+/, "");
    if (UNDO.test(en) && !after) return true;
    if (/^(?:cancel|revoke) (?:the )?$/.test(en) && after === " setting") return true;

    let value: string | undefined;
    if ((!before || en === "set ") && /^\s*=/.test(after)) {
        value = after.replace(/^\s*=/, "");
    } else if (!before && /^\s+is set to\s+/.test(after)) {
        value = after.replace(/^\s+is set to\s+/, "");
    } else if (/^(?:把|将)?$/.test(zh) && CHANGE.test(after.trimStart())) {
        value = after.trimStart().replace(CHANGE, "");
    } else if (/^(?:set|change|switch|revert|restore|roll back)\s+$/.test(en)) {
        value = /^ (?:back )?(?:from [\w.%+-]{1,64} (?:back )?)?to (.+)$/.exec(after)?.[1];
    }
    return settingValue(value);
}

// Only re-order existing hits. Read actual user turns, never role labels
// embedded in logs. A rollback is newer even if its value matches the first.
export function latestSettingBlock(
    query: string, messages: readonly CoreMessage[], state: CompressionState,
): CompressionBlock | undefined {
    const key = query.normalize("NFKC").toLowerCase();
    if (key.length < 3 && !/^\p{Script=Han}{2}$/u.test(key)) return;
    if (key.length > 64 || !/^[\p{L}_][\p{L}\p{N}_-]*(?:\.[\p{L}\p{N}_-]*)*$/u.test(key)) return;
    const { byRaw, byRef } = state.messageRefs;
    let latestId: string | undefined;
    const older = new Set<string>();
    for (let i = messages.length - 1; i >= 0 && i >= messages.length - 256; i--) {
        const m = messages[i]!;
        const text = humanTurn(m);
        if (!text) continue;
        if (text.length > 4096) {
            if (!latestId) return;
            continue;
        }
        const line = text.normalize("NFKC").trim().toLowerCase();
        if (text.length > 512 || !settingDecision(line, key)) {
            if (latestId || settingLookup(line, key)) continue;
            // Never skip a newer, unparsed correction to promote a stale value.
            if (mentionAt(line, key) >= 0 || CORRECTION.test(line) || UNNAMED_CHANGE.test(line)) return;
            continue;
        }
        const ref = byRaw[m.id];
        if (!ref || byRef[ref] !== m.id) {
            if (!latestId) return;
            continue;
        }
        if (!latestId) latestId = m.id;
        else if (m.id !== latestId) older.add(m.id);
    }
    if (!latestId || !older.size) return;

    // T2/T3 inherit the original IDs even after their children are consumed.
    // Resolve ownership in one pass, independent of fold and rewrite times.
    let latest: CompressionBlock | undefined;
    for (const block of state.blocks) {
        if (!block.active || block.retired || block.expanded || block.restoredInline) continue;
        if (block.effectiveMessageIds.includes(latestId)) {
            if (latest || (!block.directBlockIds.length && !block.directMessageIds.includes(latestId))) return;
            latest = block;
        }
    }
    if (!latest) return;
    // Consumed summaries stay searchable. A child of the latest fold,
    // however, cannot establish a second independent source.
    const covered = new Set(latest.effectiveMessageIds);
    const prior = state.blocks.some(b => b !== latest && !b.retired && !b.expanded &&
        b.effectiveMessageIds.some(id => older.has(id) && !covered.has(id)));
    // The caller verifies a literal hit in a summary or folded original
    // before moving any result. A summary may have dropped the key.
    return prior ? latest : undefined;
}

type Target = { block: CompressionBlock } | { entry: StoredEntry };

export function predictArchive(session: Session, messages: readonly CoreMessage[]): Target | undefined {
    const terms = recallTerms(recallRequest(messages.at(-1)));
    if (!terms.length || isDroppedMetadata(session.metadata)) return;
    const archive = preCompactionArchiveOf(session);
    // Match the offline top-1 policy. Bound ranking to visible metadata,
    // including only recent CCR refs still owned by the current transcript.
    const docs: SearchDoc[] = [];
    const owners = new Map<string, Target>();
    const blocks = session.state.blocks;
    for (let i = blocks.length - 1; i >= 0 && i >= blocks.length - 48; i--) {
        const b = blocks[i]!;
        if (!b.active || b.retired || b.expanded || b.restoredInline || archive[b.blockId]) continue;
        const text = (b.topic ?? "").slice(0, 160) + " " + b.summary.slice(0, 1536);
        docs.push({ kind: "block", ref: b.blockId, title: "", text });
        owners.set(b.blockId, { block: b });
    }
    const store = session.contentStore;
    if (store && !isDroppedContentStore(store)) {
        const { byRef, byRaw } = session.state.messageRefs;
        for (let i = messages.length - 2; i >= 0 && i >= messages.length - 256 && docs.length < 72; i--) {
            const m = messages[i]!;
            if (m.contentType !== "tool-result") continue;
            const ref = byRaw[m.id];
            if (!ref || byRef[ref] !== m.id || owners.has(ref)) continue;
            const entry = store.byRef[ref];
            if (!entry || entry.rawId !== m.id || entry.foldBackupOnly || entry.dedupCommand) continue;
            const text = (entry.command ?? "").slice(0, 256) + " " + (entry.preview ?? entry.head).slice(0, 1024);
            docs.push({ kind: "message", ref, title: "", text });
            owners.set(ref, { entry });
        }
    }
    if (!docs.length) return;
    const { hits, compareEvidence } = rankSearchCandidates(docs, terms.join(" "), terms);
    const [first, second] = hits;
    if (!first || (second && first.score === second.score && !compareEvidence?.(first.ref, second.ref))) return;
    const text = docs.find(d => d.ref === first.ref)!.text.toLowerCase();
    const exact = terms.filter(term => text.includes(term));
    // A partial BM25 hit or a single generic word is too weak to justify I/O.
    if (exact.length < 2 && !exact.some(t => t.length >= (/\p{Script=Han}/u.test(t) ? 4 : 7))) return;
    return owners.get(first.ref);
}
