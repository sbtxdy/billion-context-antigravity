import { normalizeFilePath, pathCompareKey } from "./path-normalize.js";

const MCP_TOOL_PREFIX_RE =
    /^(?:mcp_agyrs_agyrs_|mcp_agyrs_|mcp_win-explorer_|mcp_basic[-_]memory_|mcp_qmd_|agyrs_)/;
const NAMESPACE_SEP_RE = /(?::|\/|\.|__)+/;

/**
 * Canonicalize an Antigravity / MCP tool name into its lowercase bare name:
 * strips `[:/.]|__` namespaces and `mcp_agyrs_agyrs_`, `mcp_agyrs_`,
 * `mcp_win-explorer_`, `mcp_basic[-_]memory_`, `mcp_qmd_`, and `agyrs_` prefixes.
 */
export function normalizeAntigravityToolName(toolName?: string): string {
    if (!toolName) return "";
    const trimmed = toolName.trim().toLowerCase();
    if (!trimmed) return "";
    const parts = trimmed.split(NAMESPACE_SEP_RE).filter(Boolean);
    let base = parts.length > 0 ? parts[parts.length - 1]! : trimmed;
    for (let i = 0; i < 2; i++) {
        const stripped = base.replace(MCP_TOOL_PREFIX_RE, "");
        if (stripped === base || stripped.length === 0) break;
        base = stripped;
    }
    return base;
}

export const ANTIGRAVITY_READ_TOOLS: ReadonlySet<string> = new Set([
    "read_file", "view_file", "view_file_outline", "view_code_item",
    "read_slices", "open_file", "read", "cat", "head", "tail",
    "file_read", "open", "get_file",
]);

const ANTIGRAVITY_SHELL_TOOLS: ReadonlySet<string> = new Set([
    "run_command", "exec", "exec_batch", "bash", "shell",
    "execute_command", "run_shell_command", "terminal",
]);

const ANTIGRAVITY_MUTATION_TOOLS: ReadonlySet<string> = new Set([
    "edit_file", "write_file", "write_to_file", "replace_file_content",
    "multi_replace_file_content", "multi_edit", "patch_file", "apply_edits",
    "rename_symbol", "delete_file", "move_file", "rename_file",
    "edit", "write", "create_file",
]);

const MUTATION_CWD_KEYS = ["Cwd", "cwd", "workdir", "working_directory", "workingDirectory"] as const;

const MUTATION_PATH_KEYS = [
    "path", "Path", "file_path", "filePath", "AbsolutePath", "absolutePath",
    "target_file", "targetFile", "TargetFile", "filename", "file", "File",
    "source", "Source", "source_path", "sourcePath", "old_path", "oldPath", "from",
] as const;

const MUTATION_DEST_KEYS = [
    "rename_to", "renameTo", "destination", "Destination", "dest",
    "target_path", "targetPath", "new_path", "newPath", "to",
] as const;

function isPlainRecord(v: unknown): v is Record<string, unknown> {
    return typeof v === "object" && v !== null && !Array.isArray(v);
}

function firstStringField(obj: Record<string, unknown>, keys: readonly string[]): string | undefined {
    for (const key of keys) {
        const val = obj[key];
        if (typeof val === "string" && val.trim().length > 0) return val.trim();
    }
    return undefined;
}

function defaultResolvePath(rawPath: string, baseCwd: string): string {
    const norm = normalizeFilePath(rawPath);
    if (!baseCwd || !norm) return norm;
    if (norm.startsWith("/") || /^[a-z]:\//i.test(norm) || norm.startsWith("//")) return norm;
    const baseNorm = normalizeFilePath(baseCwd);
    return baseNorm ? normalizeFilePath(`${baseNorm}/${norm}`) : norm;
}

export function isAntigravityReadTool(toolName?: string): boolean {
    const base = normalizeAntigravityToolName(toolName);
    return base.length > 0 && ANTIGRAVITY_READ_TOOLS.has(base);
}

export function isAntigravityShellTool(toolName?: string): boolean {
    const base = normalizeAntigravityToolName(toolName);
    if (!base) return false;
    return ANTIGRAVITY_SHELL_TOOLS.has(base) || base.endsWith("_run_command") || base.endsWith("_execute_command");
}

export function isAntigravityMutationTool(toolName?: string): boolean {
    const base = normalizeAntigravityToolName(toolName);
    if (!base) return false;
    return (
        ANTIGRAVITY_MUTATION_TOOLS.has(base) ||
        base.endsWith("_apply_edits") ||
        base.endsWith("_edit_file") ||
        base.endsWith("_write_file")
    );
}

/**
 * Extract all normalized target paths touched by an edit/write/rename/delete tool call,
 * including single-path tools, `rename_symbol`, `move_file`/`rename_file`, and multi-file
 * `apply_edits` (`edits[].path` / `edits[].rename_to`).
 */
export function extractAntigravityMutationPaths(
    args: Record<string, unknown>,
    resolvePath?: (rawPath: string, baseCwd: string) => string,
): string[] {
    const baseCwd = firstStringField(args, MUTATION_CWD_KEYS) ?? "";
    const resolve = resolvePath ?? defaultResolvePath;
    const out: string[] = [];
    const seen = new Set<string>();

    const pushRaw = (raw: string | undefined): void => {
        if (!raw) return;
        const resolved = resolve(raw, baseCwd);
        if (!resolved) return;
        const key = pathCompareKey(resolved);
        if (seen.has(key)) return;
        seen.add(key);
        out.push(resolved);
    };

    const collectFromRecord = (rec: Record<string, unknown>): void => {
        pushRaw(firstStringField(rec, MUTATION_PATH_KEYS));
        pushRaw(firstStringField(rec, MUTATION_DEST_KEYS));
    };

    collectFromRecord(args);

    if (Array.isArray(args.edits)) {
        for (const item of args.edits) {
            if (isPlainRecord(item)) collectFromRecord(item);
        }
    }

    if (Array.isArray(args.files)) {
        for (const item of args.files) {
            if (typeof item === "string" && item.trim().length > 0) pushRaw(item.trim());
            else if (isPlainRecord(item)) collectFromRecord(item);
        }
    }

    return out;
}
