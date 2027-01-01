// Inspect the Antigravity receipt only at byte zero. Echoed status lines in
// stdout do not prove that a command completed successfully.
const SUCCESS_HEADER = /^(?:Created At: \d{4}-\d\d-\d\d[^\r\n]*\r?\nCompleted At: \d{4}-\d\d-\d\d[^\r\n]*\r?\n)?Command exited with code 0\.(?:\r?\n|$)/;
const HANDOFF = /\b(?:task_?id|job_?id|command_?id|running in the background|backgrounded|still running|handed off|status:\s*(?:running|pending|queued))\b/i;
const CONFLICTING_EXIT = /^(?:(?:command|process) exited with (?:exit )?(?:code|status)|exit (?:code|status):)[ \t]*(?!0\.?[ \t]*$)\S/im;

function record(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === "object" && !Array.isArray(value);
}

export function foregroundCommand(args: unknown): string | undefined {
    if (!record(args)) return;
    const command = args.CommandLine ?? args.commandLine ?? args.command ?? args.cmd;
    if (typeof command !== "string" || !command.trim() || /Command exited with code/i.test(command)) return;
    if (Object.keys(args).some(k => /^(?:is_?daemon|(?:run_?in_?)?background|async)$/i.test(k) && args[k] !== false)) return;
    return command;
}

export function successfulCommandResponse(response: unknown): response is { output: string } {
    if (!record(response) || typeof response.output !== "string" || !response.output) return false;
    // Only recognize known envelopes. Unknown fields may be async handles,
    // error details, media or other content that doesn't belong in a successful receipt.
    let zeroExit = false;
    for (const [key, value] of Object.entries(response)) {
        switch (key) {
            case "output": break;
            case "exitCode": case "exit_code":
                if (value !== 0) return false;
                zeroExit = true;
                break;
            case "ok": case "success":
                if (value !== true) return false;
                break;
            case "isError": case "is_error":
                if (value !== false) return false;
                break;
            case "status":
                if (typeof value !== "string" || !/^(?:success|completed|done)$/i.test(value)) return false;
                break;
            default: return false;
        }
    }
    const text = response.output;
    if (!zeroExit && !SUCCESS_HEADER.test(text)) return false;
    return !HANDOFF.test(text) && !CONFLICTING_EXIT.test(text);
}

/** Keep the host's timestamps, exit code, optional label and blank lines verbatim. */
export function splitCommandReceipt(text: string): { header: string; body: string } {
    const success = SUCCESS_HEADER.exec(text)?.[0] ?? "";
    const rest = text.slice(success.length);
    const label = /^(?:\r?\n)*(?:[ \t]*Command output:[ \t]*\r?\n(?:\r?\n)*)?/.exec(rest)![0];
    return { header: success + label, body: rest.slice(label.length) };
}
