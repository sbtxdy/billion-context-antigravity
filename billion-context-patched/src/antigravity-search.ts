import { defaultCountTokens } from "acp-kernel";
import { compactCommandLines } from "./command-lines.js";
import { foregroundCommand, splitCommandReceipt, successfulCommandResponse } from "./command-receipt.js";
import { redactSecretsInText } from "./secret-redact.js";

const MAX_RESULT_CHARS = 256 * 1024;

// A search may show one line of a key block or move a registry prefix
// away from column zero. Check the actual matches as well as both wire forms.
function sensitiveMatch(text: string): boolean {
    if (/-----BEGIN [A-Z ]{0,40}PRIVATE KEY|:_authToken[ \t]*=/i.test(text)) return true;
    const rows = splitCommandReceipt(text).body;
    if (/(?:^|[\\/])(?:\.env(?:\.[^\\/:\r\n]*)?|\.npmrc|\.netrc|id_rsa|id_ed25519):[1-9]\d*:/im.test(rows)) return true;
    const body = rows.replace(/^(?:[a-z]:[\\/])?[^:\r\n]+:[1-9]\d*:(?:[1-9]\d*:)?\uFEFF?/gim, "");
    if (redactSecretsInText(body).changed) return true;
    const env = /^[ \t]*(?:(?:export|set)[ \t]+["']?|\$env:)?([A-Z_][A-Z_0-9]{0,191})[ \t]*=/gim;
    for (const [, name] of body.matchAll(env)) {
        if (name && /KEY|TOKEN|SECRET|PASSWORD|PASSWD|PWD/i.test(name)) return true;
    }
    // Inline declarations, quoted JSON/YAML properties and PowerShell ${env:...}.
    // Avoid matching routine accounting fields such as inputTokens or keySwitches.
    const pairs = /\b([a-z_][\w.-]{0,191})["'}]?[ \t]*(?:=(?![=>])|:(?!:))/gi;
    for (const [, name] of body.matchAll(pairs)) {
        // Header names identify credentials even for short or opaque values.
        if (name && /(?:^|[._-])(?:authorization|cookie)$/i.test(name)) return true;
        if (name && /secret|password|passwd|pwd|token(?:[._-]|$)|(?:api|access|private|auth|client|signing)[._-]?key|^key$/i.test(name)) return true;
    }
    return false;
}

function record(v: unknown): v is Record<string, unknown> {
    return v !== null && typeof v === "object" && !Array.isArray(v);
}

export function postToolUse(event: unknown): { overwriteResult?: string } {
    if (!record(event) || event.hookEventName !== "PostToolUse" ||
        (event.error != null && event.error !== "") ||
        !record(event.toolCall) || event.toolCall.name !== "run_command") return {};
    const command = foregroundCommand(event.toolCall.args);
    const text = event.result;
    if (!command || typeof text !== "string" || text.length > MAX_RESULT_CHARS ||
        !successfulCommandResponse({ output: text })) return {};
    const view = compactCommandLines(command, text, "search-only");
    // Do not echo detected credentials to hook stdout. The proxy still runs
    // its own redaction when this hook returns the no-change object.
    if (!view || defaultCountTokens(text) - defaultCountTokens(view) < 32 ||
        sensitiveMatch(text) || redactSecretsInText(text).changed || redactSecretsInText(view).changed) return {};
    return { overwriteResult: view };
}
