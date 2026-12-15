import type { ToolPrompts } from "acp-kernel";
import { applyAcpToolOverrides } from "acp-kernel";
import { type GoogleFunctionDeclaration, type GoogleTool } from "acp-kernel/wire";
import { BILI_ACP_TOOLS_GOOGLE, BILI_ACP_TOOLS_GOOGLE_NO_RANGE, packOwnsDescription, ptcNoteMode, withAcpNotes } from "../compress-tool.js";

export function injectGoogleTool(tools: GoogleTool[] | undefined, extra?: { name: string }[], toolPrompts?: ToolPrompts, ccrOn = false): GoogleTool[] {
    const clientNames: (string | undefined)[] = [];
    for (const tool of tools ?? []) for (const decl of tool?.functionDeclarations ?? []) clientNames.push(decl?.name);
    const mode = ptcNoteMode(clientNames);
    const acp = withAcpNotes(applyAcpToolOverrides(ccrOn ? BILI_ACP_TOOLS_GOOGLE : BILI_ACP_TOOLS_GOOGLE_NO_RANGE, toolPrompts) as GoogleFunctionDeclaration[], mode, packOwnsDescription(toolPrompts));
    const extrasOut = extra && extra.length > 0
        ? (applyAcpToolOverrides(extra as GoogleFunctionDeclaration[], toolPrompts) as { name: string }[])
        : [];
    const wanted: { name: string }[] = extrasOut.length > 0 ? [...acp, ...extrasOut] : [...acp];
    if (!Array.isArray(tools)) return [{ functionDeclarations: wanted as GoogleFunctionDeclaration[] }];
    const present = new Set<string>();
    for (const tool of tools) {
        for (const decl of tool?.functionDeclarations ?? []) {
            if (typeof decl?.name === "string") present.add(decl.name);
        }
    }
    const missing = wanted.filter((t) => !present.has(t.name));
    if (missing.length === 0) return tools;
    return [...tools, { functionDeclarations: missing as GoogleFunctionDeclaration[] }];
}
