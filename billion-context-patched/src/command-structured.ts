import { splitCommandReceipt } from "./command-receipt.js";

// Keep the original scalar lexemes. Parsing an entire row into a JS object
// would silently coalesce duplicate keys, reorder integer keys and round IDs.
function scalarText(raw: string): string {
    if (raw[0] !== '"') return raw;
    return raw.includes("\\") ? JSON.parse(raw) as string : raw.slice(1, -1);
}

function signalsFailure(field: string, raw: string): boolean {
    const value = scalarText(raw).trim();
    if (/\b(?:err|errors?|fail(?:ed|ures?)?|exceptions?|fatal|panic|critical|crashed|timeout|timed_out|unhealthy|aborted|rejected)\b/i.test(value)) return true;
    if (/^(?:ok|success|succeeded|passed|healthy|valid)$/i.test(field)) return !/^(?:true|1)$/i.test(value);
    if (/^(?:(?:is|has)_?errors?|err(?:or)?s?|err(?:or)?_?(?:msg|code|message)|fail(?:ed|ures?)?|exception|fatal|stack|traceback|exit_?code|return_?code)$/i.test(field)) {
        return !/^(?:0|false|null|none|)$/i.test(value);
    }
    // CLI listings can exit zero even when an individual job failed. JS word
    // boundaries do not split underscore-delimited status enums.
    const code = /^(?:status|status_?code|http_?(?:status|code)|code)$/i.test(field);
    if (code && /^[45]\d\d\b/.test(value)) return true;
    return (code || /^(?:state|conclusion|result)$/i.test(field)) &&
        /(?:^|_)(?:failed|failure|error|cancelled|canceled|permission_denied|deadline_exceeded|resource_exhausted|unauthenticated)(?:_|$)/i.test(value);
}

function compactTable(body: string): string | undefined {
    // Sticky matching makes every byte part of the restricted JSON grammar.
    // Only a single array of flat objects with an identical key sequence fits.
    const token = /[ \r\n\t]*("(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[Ee][+-]?\d+)?|true|false|null|[[\]{},:])/y;
    const next = () => token.exec(body)?.[1];
    if (next() !== "[") return;
    const columns: string[] = [];
    const fields: string[] = [];
    const seen = new Set<string>();
    const rows: string[] = [];
    let separator: string | undefined;
    do {
        if (next() !== "{") return;
        const values: string[] = [];
        do {
            const key = next();
            if (!key?.startsWith('"') || next() !== ":") return;
            if (!rows.length) {
                const field = scalarText(key);
                if (seen.has(field)) return;
                seen.add(field);
                fields.push(field);
                columns.push(key);
            } else if (columns[values.length] !== key) return;
            const raw = next();
            if (!raw || !/^["\dntf-]/.test(raw) || signalsFailure(fields[values.length], raw)) return;
            values.push(raw);
            separator = next();
        } while (separator === ",");
        if (separator !== "}" || values.length !== columns.length) return;
        rows.push("[" + values.join(",") + "]");
        separator = next();
    } while (separator === ",");
    if (separator !== "]" || rows.length < 2 || /[^ \t\r\n]/.test(body.slice(token.lastIndex))) return;
    return '{"columns":[' + columns.join(",") + '],"rows":[\n' + rows.join(",\n") + "\n]}";
}

const GIT_DIFF = /^git(?:\.exe)?(?:[ \t]+(?:--no-pager|-C[ \t]+(?:"[^"]+"|'[^']+'|[^\s"']+)))*[ \t]+diff(?:[ \t]|$)/i;
const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: [^\r]*)?\r?$/;
const NO_NEWLINE = /^\\ No newline at end of file\r?$/;

// Default git diff context stays intact. For -U<n> retain both boundaries
// and say exactly how many unchanged rows to advance in the two source files.
function appendContext(out: string[], lines: string[], from: number, to: number, cr: string): void {
    if (to - from <= 8) {
        for (let i = from; i < to; i++) out.push(lines[i]);
    } else {
        out.push(...lines.slice(from, from + 3), "... " + (to - from - 6) + " unchanged lines ..." + cr, ...lines.slice(to - 3, to));
    }
}

function compactPatch(command: string, body: string): string | undefined {
    if (!GIT_DIFF.test(command) || /[;&|<>\n\r]|--(?:word-diff|color-words|output-indicator-|no-index|binary|ext-diff)/.test(command)) return;
    if (/[\0\x1b]|\r(?!\n)/.test(body)) return;
    const lines = body.split("\n");
    const trailing = lines.at(-1) === "";
    if (trailing) lines.pop();
    const out: string[] = [];
    let i = 0;
    while (i < lines.length) {
        // Require all three path declarations to agree. Renames, mode
        // changes, submodules, binary and quoted paths keep the full patch.
        const path = /^--- a\/([^\t\r]+)\t?\r?$/.exec(lines[i + 2])?.[1];
        const cr = lines[i].endsWith("\r") ? "\r" : "";
        if (!path || lines[i] !== "diff --git a/" + path + " b/" + path + cr ||
            !/^index [a-f0-9]{4,64}\.\.[a-f0-9]{4,64} 100(?:644|755)\r?$/.test(lines[i + 1]) ||
            lines[i + 3] !== "+++ b/" + lines[i + 2].slice(6)) return;
        out.push("diff " + path + cr, lines[i + 1]);
        i += 4;
        let oldEnd = 0, newEnd = 0;
        do {
            const hunk = HUNK.exec(lines[i]);
            if (!hunk) return;
            out.push(lines[i++]);
            let oldLeft = Number(hunk[2] ?? 1), newLeft = Number(hunk[4] ?? 1);
            // A zero-length range counts rows *before* the insertion.
            const oldStart = Number(hunk[1]) - Number(oldLeft > 0);
            const newStart = Number(hunk[3]) - Number(newLeft > 0);
            if (oldStart < oldEnd || oldStart - oldEnd !== newStart - newEnd) return;
            oldEnd = oldStart + oldLeft;
            newEnd = newStart + newLeft;
            if (!Number.isSafeInteger(oldEnd) || !Number.isSafeInteger(newEnd)) return;
            let changed = false;
            while (oldLeft || newLeft) {
                const sign = lines[i]?.[0];
                if (sign === " ") {
                    const start = i;
                    while (lines[i]?.[0] === " ") i++;
                    oldLeft -= i - start;
                    newLeft -= i - start;
                    appendContext(out, lines, start, i, cr);
                } else if (sign === "-" || sign === "+") {
                    if (sign === "-") oldLeft--;
                    else newLeft--;
                    changed = true;
                    out.push(lines[i++]);
                } else return;
                if (oldLeft < 0 || newLeft < 0) return;
                if (NO_NEWLINE.test(lines[i])) {
                    if ((sign !== "+" && oldLeft) || (sign !== "-" && newLeft)) return;
                    out.push(lines[i++]);
                }
            }
            if (!changed) return;
        } while (lines[i]?.startsWith("@@"));
    }
    return out.join("\n") + (trailing ? "\n" : "");
}

/** Project successful run_command stdout only. The caller owns exit checks,
 *  token thresholds and recovery of the unmodified original via CCR. */
export function compactStructuredCommand(command: string, text: string): string | undefined {
    const { header, body } = splitCommandReceipt(text);
    const compact = body.startsWith("diff --git ") ? compactPatch(command.trim(), body)
        : /^[ \t\r\n]*\[/.test(body) ? compactTable(body) : undefined;
    if (compact && compact.length < body.length) return header + compact;
}
