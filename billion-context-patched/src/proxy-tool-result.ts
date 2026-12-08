// #1875: machine-readable business outcome for executed proxy tools. The HTTP
// envelope's ok already means "transport + execution succeeded"; outcome adds
// whether the REQUESTED EFFECT happened. Compress is tri-valued (applied /
// partial / refused) because a partially-applied fold is neither; every other
// tool is binary success | failure. Consumers that only know the old envelope
// shape ignore the extra fields and keep working off result text.
type CompressOutcomeKind = "applied" | "partial" | "refused";
type ToolOutcomeKind = CompressOutcomeKind | "success" | "failure";


export interface ProxyToolResult {
    text: string;
    outcome?: ToolOutcomeKind;
    blocksCreated?: number;
    // #2362: short machine-readable failure cause for log correlation (e.g.
    // `parse:missing-content`, `gate:cannot-anchor`) — outcome=refused alone
    // never says WHY in the [plugin] execution line.
    reason?: string;
    // #3400: original image bytes restored by acp_read_original_image — the loop
    // rides them as an ephemeral carrier message; plugin-lane hosts open the
    // local path named in the receipt text instead (string protocol).
    image?: { base64: string; mediaType: string };
    // Exported full-blob file path produced by acp_retrieve so the loop can
    // short-circuit repeat in-turn retrieval of the same ref.
    exportedPath?: string;
}

export function toolOk(text: string): ProxyToolResult {
    return { text, outcome: "success" };
}

export function toolFail(text: string): ProxyToolResult {
    return { text, outcome: "failure" };
}

export function compressResult(text: string, outcome: CompressOutcomeKind, blocksCreated: number, reason?: string): ProxyToolResult {
    return reason !== undefined ? { text, outcome, blocksCreated, reason } : { text, outcome, blocksCreated };
}
