import type { Config, CoreMessage } from "acp-kernel";
import type { BiliMessage, GooglePart } from "acp-kernel/wire";
import { compactCommandLines } from "./command-lines.js";
import { compactBuild } from "./command-build.js";
import { compactPsGit } from "./command-ps-git.js";
import { foregroundCommand, splitCommandReceipt, successfulCommandResponse } from "./command-receipt.js";
import { compactStructuredCommand } from "./command-structured.js";

function record(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === "object" && !Array.isArray(value);
}

function commandPart(message: BiliMessage): GooglePart | undefined {
    if (message.toolName !== "run_command" || message.imagePart || message.imageBase64 ||
        message.toolIsError || ("isError" in message && message.isError) || message.rawGoogleParts?.length !== 1) return;
    const part = message.rawGoogleParts[0];
    const field = message.contentType === "tool-call" ? "functionCall" : "functionResponse";
    if (!record(part) || Object.keys(part).some(k => k !== field && k !== "thoughtSignature" && k !== "thought_signature")) return;
    return part;
}

/** Only inspect the final Google response group and its immediately preceding
 *  calls. googleToCore supplies wireIndex and pairs missing ids by name (FIFO);
 *  accept inferred pairing only for a single unambiguous command. */
function eligibleCommands(messages: readonly CoreMessage[], knownIds: ReadonlySet<string>) {
    const eligible = new Map<string, { command: string; response: { output: string } }>();
    const wire: readonly BiliMessage[] = messages;
    const last = wire.at(-1);
    if (!knownIds.size || last?.contentType !== "tool-result" || last.wireIndex === undefined ||
        !Number.isSafeInteger(last.wireIndex) || last.wireIndex < 1) return eligible;
    let start = wire.length;
    while (start && wire[start - 1].wireIndex === last.wireIndex) {
        const message = wire[--start];
        if (message.role !== "tool" || message.contentType !== "tool-result") return eligible;
    }
    let first = start;
    while (first && wire[first - 1].wireIndex === last.wireIndex - 1 && wire[first - 1].contentType === "tool-call") first--;
    if (first === start) return eligible;
    const calls = new Map<string, BiliMessage>();
    let commands = 0;
    for (let i = first; i < start; i++) {
        const call = wire[i];
        if (!call.toolCallId?.trim() || calls.has(call.toolCallId) || call.role !== "assistant") return eligible;
        calls.set(call.toolCallId, call);
        if (call.toolName === "run_command") commands++;
    }
    if (!commands) return eligible;
    let anchored = false;
    for (let i = 0; i < start; i++) {
        const previous = wire[i];
        if (knownIds.has(previous.id)) anchored = true;
        // Replaying a wire id can mint a new occurrence suffix on the core id.
        if (i < first && previous.toolCallId) calls.delete(previous.toolCallId);
    }
    if (!anchored) return eligible;
    const answered = new Set<string>();
    for (let i = start; i < wire.length; i++) {
        const result = wire[i];
        const id = result.toolCallId;
        if (!id || answered.has(id)) {
            eligible.clear();
            return eligible;
        }
        answered.add(id);
        const call = calls.get(id);
        if (!call || !result.id || knownIds.has(result.id) || !result.text) continue;
        const fc = commandPart(call)?.functionCall;
        const fr = commandPart(result)?.functionResponse;
        if (fc?.name !== "run_command" || fr?.name !== fc.name || fr.parts?.length) continue;
        if ((fc.id ?? call.id) !== id) continue;
        if (fr.id === undefined ? commands !== 1 : fr.id !== fc.id) continue;
        const command = foregroundCommand(fc.args);
        if (command && successfulCommandResponse(fr.response)) eligible.set(result.id, { command, response: fr.response });
    }
    return eligible;
}

export function eligibleCommandResults(messages: readonly CoreMessage[], knownIds: ReadonlySet<string>): Set<string> {
    return new Set(eligibleCommands(messages, knownIds).keys());
}

/** Request-local, computed after redaction. Kernel pricing includes framing and
 * remains authoritative. Never put transient command bodies in session settings. */
export function withCommandPreviews(config: Config, messages: readonly CoreMessage[], known: ReadonlySet<string>): Config {
    const ccr = config.ccr;
    if (!ccr?.enabled || !ccr.compactCommands || !ccr.minToolTokens) return config;
    const ingressPreviews = new Map<string, { title: string; preview: string }>();
    let left = 256 * 1024;
    for (const [id, { command, response }] of eligibleCommands(messages, known)) {
        const { output } = response;
        if (output.length > left || command.length > 8192) continue;
        left -= output.length;
        const lines = compactCommandLines(command, output);
        const psGit = lines ? undefined : compactPsGit(command, output);
        const build = lines || psGit ? undefined : compactBuild(command, output);
        const view = lines ?? psGit ?? build ?? compactStructuredCommand(command, output);
        if (!view) continue;
        // Only index the program family. Command arguments can contain tokens,
        // private paths and environment assignments that are absent from stdout.
        const family = /^\s*["']?(rg|grep|cargo|npm|node)\b/i.exec(command)?.[1]?.toLowerCase();
        const title = lines ? family ?? "run_command"
            : psGit ? (/^\s*git(?:\.exe)?\s/i.test(command) ? "git status" : "Select-String")
            : build ? (/^\s*(cmake|ninja)(?:\.exe)?\s/i.exec(command)?.[1]?.toLowerCase() ?? "pytest")
            : splitCommandReceipt(output).body.startsWith("diff --git ") ? "git diff" : "JSON";
        const preview = Object.keys(response).length === 1 ? view : JSON.stringify({ ...response, output: view });
        ingressPreviews.set(id, { title, preview });
    }
    return ingressPreviews.size ? { ...config, ccr: { ...ccr, ingressPreviews } } : config;
}
