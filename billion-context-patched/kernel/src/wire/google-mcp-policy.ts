import type { BiliMessage } from "./bili-message.js";
import type { GoogleContent, GooglePart } from "./google.js";

export const GOOGLE_MCP_WRAPPER = "call_mcp_tool";

// Antigravity also exposes these tools directly as mcp_<server>_<tool>.
// Keep the namespaces explicit: a caller must not be able to introduce
// native command, ACP or cross-server aliases by choosing an inner name.
const serverTools = new Map<string, ReadonlySet<string>>([
  ["agyrs", new Set([
    "agyrs_analyze", "agyrs_apply_edits", "agyrs_batch_search", "agyrs_changes",
    "agyrs_checkpoint", "agyrs_code_actions", "agyrs_exec", "agyrs_exec_batch",
    "agyrs_inspect", "agyrs_job_kill", "agyrs_job_list", "agyrs_job_start",
    "agyrs_job_wait", "agyrs_log_read", "agyrs_quick_outline", "agyrs_read_slices",
    "agyrs_rename_symbol", "agyrs_trace", "agyrs_verify_delta",
  ])],
  ["win-explorer", new Set(["explorer_ask_card", "explorer_show_files_inline"])],
  ["basic-memory", new Set([
    "bm_read", "bm_search", "bm_find", "bm_list", "bm_context", "bm_write", "bm_edit",
    "read_note", "write_note", "edit_note", "search_notes", "build_context", "recent_activity",
  ])],
  ["qmd", new Set(["query", "get", "multi_get", "status", "metadata", "search", "vector_search"])],
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function policyFor(input: unknown): BiliMessage["toolPolicy"] {
  if (!isRecord(input) || !Object.hasOwn(input, "ServerName") ||
      !Object.hasOwn(input, "ToolName") || !Object.hasOwn(input, "Arguments")) return;
  const { ServerName: server, ToolName: tool, Arguments } = input;
  if (typeof server !== "string" || typeof tool !== "string" || !serverTools.get(server)?.has(tool)) return;
  let args: unknown = Arguments;
  if (typeof args === "string") {
    try {
      args = JSON.parse(args);
    } catch {
      return;
    }
  }
  if (!isRecord(args)) return;
  return { name: `mcp_${server}_${tool}`, args };
}

interface Pair {
  call: BiliMessage;
  result?: BiliMessage;
}

/** Annotate newly parsed cores only after all possible ID collisions are
 * known. Google FIFO pairing remains intact for replay, but cannot establish
 * which of several concurrent wrapper calls produced an anonymous result. */
export function attachGoogleMcpPolicies(messages: BiliMessage[], contents: GoogleContent[]): void {
  const pairs = new Map<string, Pair | null>();
  const wrappers = new Map<number, number>();
  for (const m of messages) {
    if (m.toolName === GOOGLE_MCP_WRAPPER && m.wireIndex !== undefined) {
      wrappers.set(m.wireIndex, (wrappers.get(m.wireIndex) ?? 0) + 1);
    }
    const id = m.toolCallId;
    if (!id || id.trim() !== id) continue;
    if (m.contentType === "tool-call") {
      pairs.set(id, pairs.has(id) ? null : { call: m });
    } else if (m.contentType === "tool-result") {
      const pair = pairs.get(id);
      if (pair && !pair.result) pair.result = m;
      else pairs.set(id, null);
    }
  }
  for (const pair of pairs.values()) {
    if (!pair?.result) continue;
    const { call, result } = pair;
    if (call.toolName !== GOOGLE_MCP_WRAPPER || result.toolName !== GOOGLE_MCP_WRAPPER) continue;
    const i = call.wireIndex, j = result.wireIndex;
    if (i === undefined || j === undefined || i >= j || contents[i]?.role !== "model") continue;
    const role = contents[j]?.role ?? "user";
    if (role !== "user" && role !== "function") continue;
    const fc = (call.rawGoogleParts?.[0] as GooglePart | undefined)?.functionCall;
    const fr = (result.rawGoogleParts?.[0] as GooglePart | undefined)?.functionResponse;
    if (!fc || !fr || (fc.id !== undefined && fc.id !== call.toolCallId)) continue;
    if (fr.id === undefined) {
      if (j !== i + 1 || wrappers.get(i) !== 1 || wrappers.get(j) !== 1) continue;
    } else if (fr.id !== fc.id) continue;
    const policy = policyFor(fc.args);
    if (policy) call.toolPolicy = result.toolPolicy = policy;
  }
}
