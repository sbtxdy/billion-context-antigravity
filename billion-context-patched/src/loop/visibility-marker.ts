export function buildVisibilityMarker(toolName: string, result: string): string {
    const lines = result.split("\n").map((l) => l.trim()).filter((l) => l.length > 0);
    const firstLine = lines[0] ?? "";
    const isRetrievedHeader = firstLine.startsWith("[acp-retrieved ");
    const failed = isRetrievedHeader
        ? false
        : (toolName === "acp_retrieve"
            || /^retrieve\s+\S+:/.test(firstLine)
            || lines.some((l) =>
                l.includes("FAILED")
                || l.includes("not found")
                || l.includes("is required")
            ));
    const icons: Record<string, string> = {
        compress: "📦",
        decompress: "📤",
        search_context: "🔍",
        acp_status: "📊",
        acp_retrieve: "📄",
        acp_retire: "🗄️",
        acp_restore: "♻️",
        acp_rewrite: "✂️",
        absorb: "🫧",
    };
    const icon = failed ? "❌" : (icons[toolName] ?? (isRetrievedHeader ? "📄" : "📦"));

    if (toolName === "acp_status") {
        // Emit a compact single-line visibility marker instead of dumping the full
        // 100–200 line report body into client chat history on every silent
        // pre-compress check (which caused every subsequent turn to strip orphaned
        // report bodies, #2789). Legacy multi-line reports remain stripped by
        // marker/status-body.ts.
        const billedLine = lines.find((l) => l.startsWith("BILLED INPUT "));
        const surfaceLine = lines.find((l) => l.startsWith("ACTIVE SURFACE: "));
        const rawSummary = billedLine ?? surfaceLine ?? firstLine.replace(/^\[/, "").replace(/\]$/, "").trim();
        const clipped = rawSummary.length > 180 ? `${rawSummary.slice(0, 177)}...` : rawSummary;
        return `\n${icon} [ACP] acp_status: ${clipped || "status report ready"}\n`;
    }

    // For acp_retrieve (and custom ccr.toolName aliases), keep only the clean
    // bracketed header so the UI banner doesn't leak a stray `]` or internal
    // untrusted-data prompt notice.
    if (!failed && isRetrievedHeader) {
        const noticeIdx = firstLine.lastIndexOf("] Stored original ");
        const header = noticeIdx > 1
            ? firstLine.slice(1, noticeIdx)
            : firstLine.replace(/^\[/, "").replace(/\]$/, "");
        return `\n${icon} [ACP] ${header.trim()}\n`;
    }

    const inner = firstLine.replace(/^\[/, "").replace(/\]$/, "").trim();
    return `\n${icon} [ACP] ${inner}\n`;
}
