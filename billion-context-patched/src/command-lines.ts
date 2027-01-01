import { splitCommandReceipt } from "./command-receipt.js";

type Command = "search" | "npm" | "node" | "cargo";
type Report = "tap" | "spec" | "jest" | "cargo";

/** Recognize simple invocations only. No shell expansion, pipelines or command rewriting. */
function identifyCommand(command: string): Command | undefined {
    const input = command.trim();
    if (!input || input.length > 8192 || /[\x00-\x08\x0a-\x1f`]|\$\(/.test(input)) return;
    // Keep a quoted glob attached to its flag. A filter such as --glob="-n"
    // cannot supply the line-number switch or the search pattern.
    const word = /(?:(--(?:glob|iglob|type|type-not)=|-[gTt])?(?:"([^"]*)"|'([^']*)')|([^\s"';&|<>#()]+))(?:[ \t]+|$)/y;
    const args: string[] = [];
    while (word.lastIndex < input.length) {
        const m = word.exec(input);
        if (!m) return;
        args.push((m[1] ?? "") + (m[2] ?? m[3] ?? m[4]!));
    }
    const name = args.shift()?.toLowerCase().replace(/\.(?:exe|cmd)$/, "");
    if (args.some(arg => /^--(?:json|watch(?:All)?|format|message-format)(?:=|$)/.test(arg))) return;
    if (name !== "rg" && name !== "grep" && args.includes("-w")) return;
    if (name === "npm" && (args[0] === "test" || (args[0] === "run" && args[1] === "test"))) return "npm";
    if (name === "cargo" && args[0] === "test") return "cargo";
    if (name === "node") {
        // The project's node:test scripts preload storage and the TS loader.
        let i = 0;
        while (i < args.length) {
            const preload = /^--import(?:=(.+))?$/.exec(args[i]!);
            if (!preload) break;
            if (preload[1]) i++;
            else if (args[i + 1] && !args[i + 1]!.startsWith("-")) i += 2;
            else return;
        }
        return args[i] === "--test" ? "node" : undefined;
    }
    if (name !== "rg" && name !== "grep") return;
    let hasPattern = false;
    let numbered = false;
    for (let i = 0; i < args.length; i++) {
        const arg = args[i]!;
        if (arg === "--") return numbered && (hasPattern || i + 1 < args.length) ? "search" : undefined;
        if (!arg.startsWith("-")) {
            hasPattern = true;
            continue;
        }
        if ((name === "rg" ? /^-[nHiSsFvw]+$/ : /^-[nHiIrRsFvw]+$/).test(arg) ||
            /^--(?:line-number|column|vimgrep|no-heading|with-filename|hidden|no-ignore|ignore-case|smart-case|fixed-strings|color=never)$/.test(arg)) {
            numbered ||= /^-[^-]*n/.test(arg) || arg === "--line-number" || (name === "rg" && arg === "--vimgrep");
            continue;
        }
        if (name === "rg" && /^(?:--(?:glob|iglob|type|type-not)=|-[gTt]).+/.test(arg)) continue;
        const fileFilter = name === "rg" && /^(?:-[gTt]|--(?:glob|iglob|type|type-not))$/.test(arg);
        if ((!fileFilter && arg !== "-e" && arg !== "--regexp") || !args[i + 1] || args[i + 1]!.startsWith("-")) return;
        if (arg === "-e" || arg === "--regexp") hasPattern = true;
        i++;
    }
    return numbered && hasPattern ? "search" : undefined;
}

/** Each group is a literal path: line followed by its unchanged numbered
 *  suffixes. Never split the suffix again: 12:3:text may be content or a column. */
export function groupMatches(lines: string[], eol: string): string | undefined {
    const out: string[] = [];
    for (let i = 0; i < lines.length;) {
        const line = lines[i]!;
        if (!line && i === lines.length - 1) {
            out.push("");
            break;
        }
        const colon = line.indexOf(":", /^[a-z]:[\\/]/i.test(line) ? 3 : 0);
        if (colon < 1) return;
        const path = line.slice(0, colon);
        if (path !== path.trim() || /^\d+$/.test(path) || /[<>"|?*\t]/.test(path)) return;
        const prefix = line.slice(0, colon + 1);
        let end = i;
        while (end < lines.length && lines[end]!.startsWith(prefix)) {
            if (!/^[1-9]\d*:/.test(lines[end]!.slice(prefix.length))) return;
            end++;
        }
        if ((end - i - 1) * prefix.length > eol.length) {
            out.push(prefix);
            for (; i < end; i++) out.push(lines[i]!.slice(prefix.length));
        } else {
            for (; i < end; i++) out.push(lines[i]!);
        }
    }
    return out.join(eol);
}

/** TAP subtests often repeat the title and a small timing block. Only swallow
 *  that exact shape. YAML diagnostics, skip/TODO directives and nested output
 *  deliberately have no matching production. */
function tapEntryLength(lines: string[], start: number): number {
    let i = start;
    const subtest = lines[i]!.startsWith("# Subtest: ");
    if (subtest) i++;
    const ok = /^ok [1-9]\d* - (.+)$/.exec(lines[i] ?? "");
    if (!ok || /#\s*(?:skip|todo)\b/i.test(ok[1]!) || (subtest && lines[start] !== "# Subtest: " + ok[1])) return 0;
    i++;
    if (lines[i] === "  ---") {
        if (!/^  duration_ms: \d+(?:\.\d+)?$/.test(lines[++i] ?? "")) return 0;
        i++;
        if (lines[i] === "  type: 'test'") i++;
        if (lines[i++] !== "  ...") return 0;
    }
    return i - start;
}

function reportLine(line: string): Report | undefined {
    if (line === "TAP version 13" || /^1\.\.\d+$/.test(line)) return "tap";
    if (/^(?:#|ℹ) (?:(?:tests|suites|pass|skipped|todo) \d+|(?:fail|cancelled) 0|duration_ms \d+(?:\.\d+)?)$/.test(line)) {
        return line.startsWith("#") ? "tap" : "spec";
    }
    if (/^(?:Test Suites|Tests|Snapshots):\s+(?:(?:\d+ (?:passed|skipped|todo),\s+)*\d+ total)$/.test(line) ||
        /^(?:Time:\s+\d|Ran all test suites)/.test(line)) return "jest";
    if (/^(?:running \d+ tests?|test result: ok\. \d+ passed; 0 failed;.*)$/.test(line) ||
        /^\s+(?:Compiling|Finished|Running|Doc-tests) \S/.test(line)) return "cargo";
    return undefined;
}

function compactTests(command: Exclude<Command, "search">, lines: string[], eol: string): string | undefined {
    const out: string[] = [];
    let report: Report | undefined;
    let start = 0;
    let count = 0;
    const flush = (end: number): void => {
        if (count > 1) out.push("[" + count + (report === "jest" ? " passed suites]" : " passed tests]"));
        else if (count === 1) out.push(...lines.slice(start, end));
        count = 0;
    };
    for (let i = 0; i < lines.length;) {
        const line = lines[i]!;
        if (line === "" || (!report && command === "npm" && /^> [^;&|<>]+$/.test(line))) {
            flush(i);
            out.push(line);
            i++;
            continue;
        }
        let kind: Report | undefined;
        let span = 1;
        if (/^test \S+ \.\.\. ok$/.test(line)) kind = "cargo";
        else if (/^[✔✓] .+ \(\d+(?:\.\d+)?ms\)$/.test(line)) kind = "spec";
        else if (/^PASS \S+\.[cm]?[jt]sx?(?: \(\d+(?:\.\d+)? s\))?$/.test(line)) kind = "jest";
        else {
            span = tapEntryLength(lines, i);
            kind = span ? "tap" : reportLine(line);
        }
        // A failure, a second reporter, or unclassified output leaves the
        // entire original result intact, even after a long successful prefix.
        if (!kind || (report && kind !== report) || (kind === "cargo") !== (command === "cargo") ||
            (kind === "jest" && command !== "npm")) return;
        report = kind;
        if (span) {
            if (!count) start = i;
            count++;
            i += span;
        } else {
            flush(i);
            out.push(line);
            i++;
        }
    }
    flush(lines.length);
    return out.join(eol);
}

/** The native hook runs before the proxy can archive stdout, so it may only
 * group numbered matches. The proxy also has a recoverable test preview. */
export function compactCommandLines(command: string, text: string, mode: "preview" | "search-only" = "preview"): string | undefined {
    const kind = identifyCommand(command);
    if (!kind || (mode === "search-only" && kind !== "search")) return;
    const { header, body } = splitCommandReceipt(text);
    if (!body || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(body)) return;
    const eol = body.includes("\r") ? "\r\n" : "\n";
    const lines = body.split(eol);
    if (eol === "\r\n" && lines.some(line => /[\r\n]/.test(line))) return;
    const result = kind === "search" ? groupMatches(lines, eol) : compactTests(kind, lines, eol);
    return result && result.length < body.length ? header + result : undefined;
}
