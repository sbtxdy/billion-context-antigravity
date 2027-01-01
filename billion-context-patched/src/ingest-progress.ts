// A carriage return may separate diagnostics from a progress display. Only a
// complete, known progress frame can replace another frame of the same series.
const PROGRESS_FRAME = /^((?:progress[ :\t]+)?(?:(?:compiling|building|loading|downloading|uploading|installing)[ :\t]+)?(?:step[ \t]+)?)(\d{1,9})(%|[ \t]*(?:\/|of)[ \t]*(\d{1,9}))$/i;

function parseProgress(frame: string): { series: string; value: number } | undefined {
    if (frame.length > 128) return undefined;
    const match = PROGRESS_FRAME.exec(frame.trim());
    if (!match || (!match[1] && match[3] !== "%")) return undefined;
    const value = Number(match[2]);
    const total = Number(match[4] ?? 100);
    if (total === 0 || value > total) return undefined;
    return { series: match[1] + match[3], value };
}

/** Input has ANSI and CRLF already normalized. Never combine separate LF lines. */
export function foldProgressFrames(text: string, legacyCr = false): string[] {
    const lines = text.split("\n");
    if (!text.includes("\r")) return lines;
    const out: string[] = [];
    for (const line of lines) {
        if (!line.includes("\r")) {
            out.push(line);
            continue;
        }
        const frames = line.split("\r");
        if (legacyCr) {
            // Previously sent, recipe-backed messages must replay their original bytes.
            out.push(frames.findLast((frame) => frame.length > 0) ?? "");
            continue;
        }
        const start = out.length;
        let previous: ReturnType<typeof parseProgress>;
        for (const frame of frames) {
            if (!frame) continue;
            const current = parseProgress(frame);
            if (current && previous?.series === current.series && previous.value <= current.value) {
                out[out.length - 1] = frame;
            } else {
                out.push(frame);
            }
            previous = current;
        }
        if (out.length === start) out.push("");
    }
    return out;
}
