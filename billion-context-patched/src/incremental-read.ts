import { detectErrorToolResult, type CoreMessage } from "acp-kernel";
import type { BiliMessage, GooglePart } from "acp-kernel/wire";
import { canonicalJson } from "./cache-ledger-shared.js";
import { redactForPublish } from "./log-mask.js";
import { redactSecretsInText } from "./secret-redact.js";

type Preview = { baseId: string; title: string; preview: string };
type Read = { path: string; key: string; end?: number; body: string };

const READ = /^(?:default_api:)?(?:read_file|view_file)$/;
const ABSOLUTE = /^(?:[a-z]:[\\/]|\/(?!\/))/i;
const PRIVATE_FILE = /(?:^|[\\/])(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.ssh|\.aws|\.gnupg|id_(?:rsa|ed25519)|credentials?(?:\..*)?|secrets?(?:\..*)?|[^\\/]+\.(?:pem|key|p12|pfx))(?:[\\/]|$)/i;
const UNSAFE = /\[REDACTED:|<masked|-----BEGIN [A-Z ]*PRIVATE KEY|(?:password|passwd|secret|token|api[_-]?key|authorization|cookie)["']?\s*[:=]|\[acp-(?:stored|pruned)|<acp\b|\bpartial read\b|\btruncated\b|[\0-\x08\x0b\x0c\x0e-\x1f\x7f]/i;
const MAX_CHARS = 128 * 1024;
const MAX_LINES = 4096;
const LOOKBACK = 64;

function record(v: unknown): v is Record<string, unknown> {
    return !!v && typeof v === "object" && !Array.isArray(v);
}

function part(m: BiliMessage, field: "functionCall" | "functionResponse"): GooglePart | undefined {
    if (m.rawGoogleParts?.length !== 1 || m.toolIsError || m.imagePart || m.imageBase64 ||
        ("isError" in m && m.isError)) return;
    const p = m.rawGoogleParts[0];
    if (record(p) && Object.keys(p).every(k => k === field || k === "thoughtSignature" || k === "thought_signature")) return p;
}

// Match the entire request including Cwd, field spellings and bounds. Relative
// paths without a working directory can refer to another workspace on replay.
function readPair(messages: readonly BiliMessage[], i: number): Read | undefined {
    const call = messages[i - 1], result = messages[i];
    if (!call || call.role !== "assistant" || call.contentType !== "tool-call" || result.role !== "tool" ||
        result.contentType !== "tool-result" || !result.toolName || !READ.test(result.toolName) ||
        result.toolName !== call.toolName || !result.toolCallId?.trim() || result.toolCallId !== call.toolCallId ||
        !Number.isSafeInteger(result.wireIndex) || result.wireIndex! < 1 || call.wireIndex !== result.wireIndex! - 1 ||
        messages[i + 1]?.wireIndex === result.wireIndex ||
        (messages[i - 2]?.wireIndex === call.wireIndex && messages[i - 2]?.contentType === "tool-call")) return;
    const fc = part(call, "functionCall")?.functionCall, fr = part(result, "functionResponse")?.functionResponse;
    if (!fc || fc.name !== call.toolName || !fr || fr.name !== fc.name || fr.id !== fc.id ||
        (fc.id ?? call.id) !== call.toolCallId || !record(fc.args) || !record(fr.response) ||
        Object.keys(fr).some(k => k !== "name" && k !== "id" && k !== "response") ||
        Object.keys(fr.response).length !== 1 || fr.response.output !== result.text || !result.text ||
        result.text.length > MAX_CHARS) return;

    let path: string | undefined, cwd: string | undefined, start: number | undefined, end: number | undefined;
    for (const [key, value] of Object.entries(fc.args)) {
        if (/^(?:AbsolutePath|absolutePath|Path|path|file_path|filePath|Cwd|cwd)$/.test(key)) {
            if (typeof value !== "string" || !value || value.length > 2048 || value.trim() !== value ||
                /[\x00-\x1f*?]|(?:^|[\\/])\.\.(?:[\\/]|$)/.test(value)) return;
            if (key === "Cwd" || key === "cwd") {
                if (cwd || !ABSOLUTE.test(value)) return;
                cwd = value;
            } else {
                if (path || PRIVATE_FILE.test(value)) return;
                path = value;
            }
        } else if (/^(?:StartLine|startLine|start_line)$/.test(key) && !start && value === 1) {
            start = value;
        } else if (/^(?:EndLine|endLine|end_line)$/.test(key) && !end &&
            typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
            end = value;
        } else return;
    }
    if (!path || (!ABSOLUTE.test(path) && (!cwd || /^[\\~]|:/.test(path)))) return;
    return { path, key: canonicalJson(fc.args), end, body: result.text };
}

// The header must account for every line. Strip only a *verified* sequential
// gutter before diffing so an insertion doesn't turn the whole tail into edits.
function completeRead(read: Read) {
    const { body } = read;
    if (UNSAFE.test(body) || detectErrorToolResult(body, "read_file").isError || redactSecretsInText(body).changed) return;
    const eol = body.includes("\r") ? "\r\n" : "\n";
    const rows = body.split(eol, MAX_LINES + 10);
    if (rows.length >= MAX_LINES + 10 || rows.some(line => /[\r\n]/.test(line))) return;
    let i = 0;
    if (/^Created At: \d{4}-\d\d-\d\d[^\r\n]{0,64}$/.test(rows[i] ?? "") &&
        /^Completed At: \d{4}-\d\d-\d\d[^\r\n]{0,64}$/.test(rows[i + 1] ?? "")) i += 2;
    if (rows[i] === "File Path: " + read.path) i++;
    const total = /^Total lines: ([1-9]\d*)$/i.exec(rows[i] ?? "");
    if (total) i++;
    const shown = /^Showing lines 1-([1-9]\d*) of \1\.?$/.exec(rows[i] ?? "");
    if (shown) i++;
    else if (/^(?:Showing|Partial|Error|Failed)\b/i.test(rows[i] ?? "")) return;
    const count = Number(shown?.[1] ?? total?.[1]);
    if (!count || count > MAX_LINES || (total && Number(total[1]) !== count) || (read.end && read.end < count)) return;
    // A blank final file line may also end in '\n'. Only treat the last
    // separator as receipt formatting when it exceeds the declared count.
    if (rows.length - i > count && rows[i] === "" && /^1:(?: |$)/.test(rows[i + 1] ?? "")) i++;
    const finalEol = rows.length - i === count + 1 && rows.at(-1) === "";
    if (finalEol) rows.pop();
    if (rows.length - i !== count) return;
    const lines = rows.slice(i);
    const numbered = /^1:(?: |$)/.test(lines[0]!);
    for (let j = 0; j < count; j++) {
        const line = lines[j]!;
        if (numbered) {
            const prefix = (j + 1) + ":";
            if (line !== prefix && !line.startsWith(prefix + " ")) return;
            lines[j] = line.slice(prefix.length + 1);
        } else if (/^\s*\d+\s*[:|│→\t]/.test(line)) return;
    }
    return { lines, eol, numbered, finalEol };
}

// One local edit only. The full new read is archived independently, so
// retrieval never needs to reconstruct a patch chain.
function localDiff(before: Read, after: Read): string | undefined {
    const a = completeRead(before), b = completeRead(after);
    if (!a || !b || a.numbered !== b.numbered || a.eol !== b.eol || a.finalEol !== b.finalEol) return;
    const old = a.lines, next = b.lines;
    const n = Math.min(old.length, next.length);
    let start = 0, tail = 0;
    while (start < n && old[start] === next[start]) start++;
    while (tail < n - start && old[old.length - tail - 1] === next[next.length - tail - 1]) tail++;
    const removed = old.length - start - tail, added = next.length - start - tail;
    if (!(removed + added) || removed + added > 32 || start + tail < n * 0.8) return;
    const first = Math.max(0, start - 3);
    const context = start - first + Math.min(3, tail);
    const view = [
        "Diff from previous complete read of this file (" + old.length + " to " + next.length +
            " lines). Retrieve the full current version if the previous read is unavailable.",
        "@@ -" + (first + 1) + "," + (context + removed) + " +" + (first + 1) + "," + (context + added) + " @@",
    ];
    for (let i = first; i < start; i++) view.push(" L" + (i + 1) + ": " + next[i]);
    for (let i = start; i < start + removed; i++) view.push("-L" + (i + 1) + ": " + old[i]);
    for (let i = start; i < start + added; i++) view.push("+L" + (i + 1) + ": " + next[i]);
    for (let i = next.length - tail; i < first + context + added; i++) view.push(" L" + (i + 1) + ": " + next[i]);
    const preview = view.join("\n");
    if (preview.length > 4096 || preview.length * 2 > after.body.length || redactForPublish(preview) !== preview) return;
    return preview;
}

/** Only consider a new, solitary native read. A newer hidden, failed or
 *  ambiguous read must never silently cause a jump to an older baseline. */
export function incrementalReadPreviews(
    messages: readonly CoreMessage[], known: ReadonlySet<string>, visible: ReadonlySet<string>,
): Map<string, Preview> {
    const views = new Map<string, Preview>();
    const wire: readonly BiliMessage[] = messages;
    const last = wire.at(-1);
    if (!visible.size || !last?.id || known.has(last.id) || (last.text?.length ?? 0) < 1024) return views;
    const current = readPair(wire, wire.length - 1);
    if (!current) return views;
    for (let i = wire.length - 3; i >= Math.max(1, wire.length - LOOKBACK); i--) {
        const prior = wire[i]!;
        if (prior.contentType !== "tool-result" || !READ.test(prior.toolName ?? "")) continue;
        const base = readPair(wire, i);
        if (!base) break;
        if (base.path !== current.path) continue;
        if (base.key !== current.key || prior.toolName !== last.toolName ||
            !visible.has(prior.id) || !known.has(prior.id) || prior.toolCallId === last.toolCallId) break;
        const ids = new Set([wire[i - 1]!.id, prior.id, wire[wire.length - 2]!.id, last.id]);
        if (ids.size !== 4 || wire.some((m, j) => j !== i && j !== i - 1 && j < wire.length - 2 &&
            (ids.has(m.id) || m.toolCallId === prior.toolCallId || m.toolCallId === last.toolCallId))) break;
        const preview = localDiff(base, current);
        if (preview) views.set(last.id, { baseId: prior.id, title: last.toolName + " diff", preview });
        break;
    }
    return views;
}
