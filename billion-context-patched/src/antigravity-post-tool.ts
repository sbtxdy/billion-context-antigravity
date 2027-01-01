// Standalone Antigravity native hook. Never run the command in the payload,
// open a session, access a transcript path or persist tool input/output.
import { fileURLToPath } from "node:url";
import { postToolUse } from "./antigravity-search.js";

const MAX_INPUT_BYTES = 1024 * 1024;

async function readEvent(): Promise<unknown> {
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of process.stdin) {
        bytes += chunk.length;
        // Drain the pipe even after hitting the limit. Never parse a prefix.
        if (bytes <= MAX_INPUT_BYTES) chunks.push(chunk);
    }
    if (!bytes || bytes > MAX_INPUT_BYTES) return;
    try {
        return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
    } catch {
        return; // Unknown transport or invalid JSON must not change the tool result.
    }
}

function quoted(path: string): string {
    if (process.platform !== "win32") return "'" + path.replaceAll("'", "'\\''") + "'";
    if (/["%!\r\n]/.test(path)) throw new Error("unsupported command path");
    return '"' + path + '"';
}

function configuration() {
    const script = fileURLToPath(import.meta.url);
    if (!script.endsWith(".js")) throw new Error("build the hook before generating configuration");
    const command = quoted(process.execPath) + " " + quoted(script);
    return {
        "bili-numbered-search": {
            PostToolUse: [{ matcher: "run_command", hooks: [{ type: "command", command, timeout: 3 }] }],
        },
    };
}

try {
    const config = process.argv[2] === "--config";
    const result = config ? configuration() : postToolUse(await readEvent());
    process.stdout.write(JSON.stringify(result, null, config ? 2 : undefined) + "\n");
} catch {
    // Preserve the exit signal without including potentially sensitive input.
    process.stderr.write("Antigravity search hook failed. Check the Node version, built script and installation path.\n");
    process.exitCode = 1;
}
