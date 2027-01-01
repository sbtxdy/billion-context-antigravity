import { groupMatches } from "./command-lines.js";
import { splitCommandReceipt } from "./command-receipt.js";

// Recognize only file-backed Select-String and the line-oriented Git status
// formats. Quoted patterns may contain regex operators. No shell evaluation.
function identify(command: string): "select" | "status" | undefined {
    if (command.length > 8192 || /[\x00-\x08\x0a-\x1f\x60]|\$\(/.test(command)) return;
    const input = command.trim();
    if (!/^(?:select-string|git(?:\.exe)?)[ \t]/i.test(input)) return;
    const word = /(?:"([^"]+)"|'([^']+)'|([^\s"';&|<>#()]+))(?:[ \t]+|$)/y;
    const args: string[] = [];
    while (word.lastIndex < input.length) {
        const m = word.exec(input);
        if (!m) return;
        args.push(m[1] ?? m[2] ?? m[3]!);
    }
    if (args[0]?.toLowerCase() === "select-string") {
        let file = false;
        let pattern = false;
        for (let i = 1; i < args.length; i++) {
            const arg = args[i]!;
            if (/^-(?:CaseSensitive|SimpleMatch|AllMatches|NoEmphasis|NotMatch)$/i.test(arg)) continue;
            if (/^-(?:Literal)?Path$/i.test(arg)) file = true;
            else if (/^-Pattern$/i.test(arg)) pattern = true;
            else if (!pattern && !arg.startsWith("-")) {
                pattern = true;
                continue;
            } else return;
            if (!args[++i] || args[i]!.startsWith("-")) return;
        }
        return file && pattern ? "select" : undefined;
    }
    let i = args[1] === "-C" ? 3 : 1;
    if (args[i++] !== "status") return;
    let short = false;
    for (; i < args.length; i++) {
        const arg = args[i]!;
        if (arg === "--") break;
        if (/^(?:-s|-bs|-sb|--short|--porcelain(?:=v?1)?)$/.test(arg)) short = true;
        else if (!/^(?:-b|--branch|-u(?:all|normal|no)?|--untracked-files(?:=all|=normal|=no)?|--ignored)$/.test(arg)) return;
    }
    return short ? "status" : undefined;
}

// A directory heading ends in "/:". Its children are indented by two spaces,
// followed by the exact XY index/worktree columns. Standalone status rows can
// never begin with two spaces. Never sort, merge conflicts or discard entries.
function groupStatus(lines: string[], eol: string): string | undefined {
    const out: string[] = [];
    let start = 0;
    let prefix = "";
    function flush(end: number): void {
        const count = end - start;
        if ((count - 1) * prefix.length > 1 + eol.length + count * 2) {
            out.push(prefix + ":");
            for (let j = start; j < end; j++) {
                const row = lines[j]!;
                out.push("  " + row.slice(0, 3) + row.slice(3 + prefix.length));
            }
        } else {
            for (let j = start; j < end; j++) out.push(lines[j]!);
        }
    }
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (!i && line.startsWith("## ")) continue;
        if (!/^(?: [MDT]|[MAT][ MDT]|D |DD|AU|UD|UA|DU|AA|UU|\?\?|!!) /.test(line)) return;
        const path = line.slice(3);
        if (!path || path.trim() !== path || /[\\:"<>|?*\t]/.test(path)) return;
        const dir = path.endsWith("/") ? "" : path.slice(0, path.lastIndexOf("/") + 1);
        if (dir !== prefix) {
            flush(i);
            start = i;
            prefix = dir;
        }
    }
    flush(lines.length);
    return out.join(eol);
}

export function compactPsGit(command: string, output: string): string | undefined {
    const kind = identify(command);
    if (!kind || output.length > 256 * 1024) return;
    const { header, body } = splitCommandReceipt(output);
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(body)) return;
    const eol = body.includes("\r") ? "\r\n" : "\n";
    const lines = body.split(eol);
    if (eol === "\r\n" && lines.some(line => /[\r\n]/.test(line))) return;
    // PowerShell's default formatter emits extra trailing blank lines.
    const size = lines.length;
    while (lines.at(-1) === "") lines.pop();
    const view = kind === "select" ? groupMatches(lines, eol) : groupStatus(lines, eol);
    if (view && view.length + (size - lines.length) * eol.length < body.length) {
        return header + view + eol.repeat(size - lines.length);
    }
}
