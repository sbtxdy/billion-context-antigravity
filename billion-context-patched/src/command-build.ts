import { splitCommandReceipt } from "./command-receipt.js";

// Only a complete, single pytest reporter with matching counts qualifies.
// Preserve the test IDs (including parametrization) under their file name.
function pytest(lines: string[]): string[] | undefined {
    const summary = /^(?:=+ )?([1-9]\d*) passed in \d+(?:\.\d+)?s(?: \(\d+:\d\d:\d\d\))?(?: =+)?$/.exec(lines.at(-1)!);
    if (!summary) return;
    const out: string[] = [];
    let count = 0;
    let percent = 0;
    let collected: number | undefined;
    let mode: "verbose" | "progress" | undefined;
    let file = "";
    let names: string[] = [];
    const flush = () => {
        if (names.length) out.push(file + ":: [" + names.length + " passed]", ...names);
        names = [];
    };
    for (let i = 0; i < lines.length - 1; i++) {
        const line = lines[i]!;
        if (!line) {
            flush();
            out.push(line);
            continue;
        }
        if (!count) {
            if (/^=+ test session starts =+$|^(?:platform \S+ -- |rootdir: |configfile: |testpaths: |plugins: |asyncio: )/.test(line)) {
                out.push(line);
                continue;
            }
            const items = /^(?:collecting \.\.\. )?collected (\d+) items?$/.exec(line);
            if (items && collected === undefined) {
                collected = Number(items[1]);
                out.push(line);
                continue;
            }
        }
        const verbose = /^([^\s:]+\.py)::(\S+) PASSED +\[\s*(\d{1,3})%\]$/.exec(line);
        if (verbose && mode !== "progress") {
            if (Number(verbose[3]) < percent || Number(verbose[3]) > 100) return;
            percent = Number(verbose[3]);
            mode = "verbose";
            if (file !== verbose[1]) flush();
            file = verbose[1]!;
            names.push(verbose[2]!);
            count++;
            continue;
        }
        const progress = /^(?:([^\s:]+\.py) )?(\.+) +\[\s*(\d{1,3})%\]$/.exec(line);
        if (!progress || mode === "verbose" || Number(progress[3]) < percent || Number(progress[3]) > 100) return;
        percent = Number(progress[3]);
        mode = "progress";
        count += progress[2]!.length;
        out.push((progress[1] ? progress[1] + " " : "") + "[" + progress[2]!.length + " passed]");
    }
    if (percent !== 100 || count !== Number(summary[1]) || (collected !== undefined && count !== collected)) return;
    flush();
    out.push(summary[0]);
    return out;
}

// CMake's Ninja and Makefile generators print a line per object. Keep the
// directory, all basenames in order, progress bounds and every link/target.
function cmake(lines: string[], ninjaOnly: boolean): string[] | undefined {
    const out: string[] = [];
    let total: number | undefined;
    let step = 0;
    let prefix = "";
    let first = "";
    let last = "";
    let completed = false;
    let objects: string[] = [];
    const flush = () => {
        if (objects.length) {
            const range = first === last ? first : first + ".." + last;
            out.push(range + " " + prefix + " [" + objects.length + " objects]", ...objects);
        }
        objects = [];
    };
    for (const [i, line] of lines.entries()) {
        if (!i && /^ninja: Entering directory .+/.test(line)) {
            out.push(line);
            continue;
        }
        const match = /^(\[ *(\d{1,6})(?:\/(\d{1,6})|%)\]) (.+)$/.exec(line);
        if (!match) return;
        const [, mark, position, size, action] = match;
        const limit = size ? Number(size) : 0;
        const next = Number(position);
        total ??= limit;
        if (limit !== total || (size && !limit) || (ninjaOnly && !limit)) return;
        if (limit ? next !== step + 1 || next > limit : next < step || next > 100) return;
        step = next;
        const object = /^(Building (?:CXX|C|CUDA|ASM) object .+[\\/])([^\s\\/]+\.(?:obj|o))$/.exec(action);
        if (object) {
            if (prefix !== object[1]) flush();
            if (!objects.length) first = mark;
            last = mark;
            prefix = object[1]!;
            objects.push(object[2]!);
            completed = false;
        } else {
            if (!/^(?:Linking (?:CXX|C|CUDA) (?:executable|(?:static|shared) library)|Built target) \S.*$/.test(action)) return;
            flush();
            out.push(line);
            completed = step === (total || 100);
        }
    }
    return completed ? out : undefined;
}

/** CCR-only previews, after the caller validates a successful foreground
 * receipt. The kernel prices the final placeholder including retrieval. */
export function compactBuild(command: string, output: string): string | undefined {
    if (!command || command.length > 8192 || output.length > 256 * 1024 ||
        /[\x00-\x1f\x60;&|<>$#^]/.test(command) || !/^(?:[^"']|"[^"]*"|'[^']*')+$/.test(command)) return;
    const cmd = command.trim();
    const python = /^(?:(?:python(?:3(?:\.\d+)?)?|py)(?:\.exe)? (?:-3(?:\.\d+)? )?-m )?pytest(?:\.exe)?(?: |$)/i.test(cmd);
    const ninja = /^ninja(?:\.exe)?(?: |$)/i.test(cmd);
    if (!python && !ninja && !/^cmake(?:\.exe)? --build \S/i.test(cmd)) return;
    const { header, body } = splitCommandReceipt(output);
    if (!body || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]|\b(?:warnings?|errors?|fatal|failed|failure|skipped|xfailed|xpassed)\b/i.test(body)) return;
    const eol = body.includes("\r") ? "\r\n" : "\n";
    const lines = body.split(eol);
    if (lines.some(line => line.length > 4096 || /[\r\n]/.test(line))) return;
    const trailing = lines.at(-1) === "";
    if (trailing) lines.pop();
    const view = python ? pytest(lines) : cmake(lines, ninja);
    if (!view) return;
    const compact = view.join(eol) + (trailing ? eol : "");
    return body.length - compact.length >= 128 ? header + compact : undefined;
}
