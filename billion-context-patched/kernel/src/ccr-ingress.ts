import type { CcrConfig, CoreMessage } from "./types.js";
import { buildStructuredPreview, DEFAULT_MAX_PREVIEW_CHARS, DEFAULT_MAX_PREVIEW_LINES } from "./ccr-preview.js";
import { focusPreview } from "./ccr-focus.js";
import { matchesToolName } from "./protected.js";

/** Exact read exclusions still prevent ordinary size-based compression.
 * A separately enabled diff can only replace a verified native reread.
 * Broad exclusions and protected tools must continue to win. */
export function readPreview(cfg: CcrConfig | undefined, message: CoreMessage) {
  if (!cfg?.incrementalReads || !message.toolName || message.toolPolicy ||
      !/^(?:default_api:)?(?:read_file|view_file)$/.test(message.toolName)) return;
  const view = cfg.ingressPreviews?.get(message.id);
  if (!view?.baseId || view.baseId === message.id || !view.preview) return;
  if (cfg.excludeTools.some(p => p.endsWith("*") && matchesToolName(message, p))) return;
  return view;
}

export function arrivalPreview(
  cfg: CcrConfig, focus: CcrConfig["ingressFocus"], id: string,
  text: string, toolName: string | undefined, kind: string,
) {
  if (cfg.previewMode !== "structured") return;
  const maxChars = cfg.maxPreviewChars ?? DEFAULT_MAX_PREVIEW_CHARS;
  const maxLines = cfg.maxPreviewLines ?? DEFAULT_MAX_PREVIEW_LINES;
  const base = buildStructuredPreview(text, { toolName, kind, maxChars, maxLines });
  return cfg.taskFocus && focus?.ids.has(id)
    ? focusPreview([focus.request], text, base, maxChars, maxLines) : base;
}
