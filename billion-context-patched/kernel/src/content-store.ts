import { createHash } from "node:crypto";

/**
 * Content-addressed message store (CCR foundation).
 *
 * Pure data + pure functions — zero I/O (upstream acp-kernel DESIGN.md: "the core holds no state
 * and performs no I/O"). The host persists this structure with its own
 * mechanism (StateStore envelope, same path as block-level original caches);
 * it deliberately does NOT live inside CompressionState so multi-megabyte
 * originals don't get rewritten on every per-turn state save.
 *
 * Invariants:
 * - Content-addressed dedup: identical text is stored once (byHash).
 * - Append-only per ref: first write wins, entries are never removed or
 *   overwritten by fold/edit/truncate. Refs are never reissued by the kernel
 *   (id-never-reused contract), so ref → original is a stable function for
 *   the life of the session generation.
 * - The ref → rawId alias is frozen at store time, so retrieval keeps working
 *   even after a host compaction archive prunes messageRefs (the store's own
 *   byRef index is the source of truth for retrieval).
 * - Generation boundary: when a host rebase resets refs to m00001 (full-state
 *   rebase), the host resets the store with the state — otherwise old and new
 *   generations would share one ref namespace. Session-scoped compaction that
 *   keeps state (refs continue) leaves the store untouched on purpose.
 * - Retention (cleanup/eviction) is a downstream policy decision, like all
 *   persisted state.
 */

export interface StoredEntry {
  /** sha256 hex of the stored original text (key into byHash). */
  hash: string;
  /** Raw message id at store time. Frozen alias — survives ref-map pruning. */
  rawId: string;
  /** Placeholder kind label ("shell output", "file read", ...). */
  kind: string;
  /** Tool name at arrival, if any. */
  toolName?: string;
  /** Token count of the original, fixed at arrival (deterministic metadata). */
  tokens: number;
  /** Character length of the original. */
  chars: number;
  /** Deterministic head preview embedded in the placeholder. */
  head: string;
  /** Call subject (command/path/query) frozen at arrival, if extractable —
   *  needed to re-project a byte-identical placeholder on raw retransmission. */
  command?: string;
  /** Total line count of the original, frozen at arrival. */
  lines?: number;
  /** Deterministic structured preview body frozen at arrival (when previewMode="structured"). */
  preview?: string;
  /** Tier that produced the structured preview ("json"|"diff"|"code"|"log"|"prose"). */
  previewTier?: "json" | "diff" | "code" | "log" | "prose" | "command";
  /** Visible complete read used as context for this independent full-file archive. */
  baseId?: string;
  /** Marked when an explicit pruning pass (emergency-snip / idle-tool-fold)
   *  archived this entry into a CCR placeholder so storeLargeResults keeps
   *  re-projecting it for `excludeTools` after ledger eviction, without turning
   *  fold-only `storeCoveredOriginals` backups into stubs on decompress. */
  reprojectExcluded?: true;
  /** Marked when inserted purely as a fold backup by `storeCoveredOriginals`.
   *  Prevents `storeLargeResults` from blindly re-projecting un-stubbed short
   *  outputs or `exemptErrors` tool results as CCR placeholders after block
   *  decompression/expansion. */
  foldBackupOnly?: true;
  /** Durable short projection for commands superseded by a later run. */
  dedupCommand?: true;
}

export interface MessageContentStore {
  version: 1;
  /** Content-addressed originals: sha256(text) → text. Dedup lives here. */
  byHash: Record<string, string>;
  /** Per-ref index: ref → entry. Append-only; first write wins. */
  byRef: Record<string, StoredEntry>;
}

export interface StoreSpec {
  ref: string;
  rawId: string;
  text: string;
  kind: string;
  toolName?: string;
  tokens: number;
  head: string;
  command?: string;
  lines?: number;
  preview?: string;
  previewTier?: StoredEntry["previewTier"];
  baseId?: string;
  reprojectExcluded?: true;
  foldBackupOnly?: true;
  /** Durable short projection for commands superseded by a later run. */
  dedupCommand?: true;
}

export function createContentStore(): MessageContentStore {
  return { version: 1, byHash: {}, byRef: {} };
}

export function hashContent(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Append-only insert. Returns the input unchanged when the ref is already
 *  stored (first write wins); otherwise adds the entry, deduping content by
 *  hash. Immutably styled like the rest of the kernel. */
export function storeOriginal(
  store: MessageContentStore,
  spec: StoreSpec,
): MessageContentStore {
  if (!spec.ref) return store;
  const existing = store.byRef[spec.ref];
  if (existing) {
    if (
      existing.rawId === spec.rawId &&
      ((spec.dedupCommand && !existing.dedupCommand) ||
        (spec.reprojectExcluded === true && existing.reprojectExcluded !== true) ||
        (spec.foldBackupOnly !== true && existing.foldBackupOnly === true))
    ) {
      const upgraded: StoredEntry = { ...existing };
      if (spec.foldBackupOnly !== true) {
        delete upgraded.foldBackupOnly;
        if (spec.tokens > 0) upgraded.tokens = spec.tokens;
        if (spec.head) upgraded.head = spec.head;
        if (spec.command !== undefined) upgraded.command = spec.command;
        if (spec.lines !== undefined) upgraded.lines = spec.lines;
        if (spec.preview !== undefined) upgraded.preview = spec.preview;
        if (spec.previewTier !== undefined) upgraded.previewTier = spec.previewTier;
        if (spec.baseId !== undefined) upgraded.baseId = spec.baseId;
      }
      if (spec.dedupCommand) upgraded.dedupCommand = true;
      if (spec.reprojectExcluded === true) {
        upgraded.reprojectExcluded = true;
      }
      return {
        ...store,
        byRef: {
          ...store.byRef,
          [spec.ref]: upgraded,
        },
      };
    }
    return store;
  }
  const hash = hashContent(spec.text);
  const entry: StoredEntry = {
    hash,
    rawId: spec.rawId,
    kind: spec.kind,
    tokens: spec.tokens,
    chars: spec.text.length,
    head: spec.head,
  };
  if (spec.toolName !== undefined) entry.toolName = spec.toolName;
  if (spec.command !== undefined) entry.command = spec.command;
  if (spec.lines !== undefined) entry.lines = spec.lines;
  if (spec.preview !== undefined) entry.preview = spec.preview;
  if (spec.previewTier !== undefined) entry.previewTier = spec.previewTier;
  if (spec.baseId !== undefined) entry.baseId = spec.baseId;
  if (spec.reprojectExcluded === true) entry.reprojectExcluded = true;
  if (spec.foldBackupOnly === true) entry.foldBackupOnly = true;
  if (spec.dedupCommand) entry.dedupCommand = true;
  const byHash =
    store.byHash[hash] === undefined
      ? { ...store.byHash, [hash]: spec.text }
      : store.byHash;
  return { ...store, byHash, byRef: { ...store.byRef, [spec.ref]: entry } };
}

export type RetrieveResult =
  | { ok: true; text: string; entry: StoredEntry }
  | { ok: false; reason: "not-found" };

/** Fetch an original by ref. Unknown/hallucinated refs → not-found (the cost
 *  is one tool call, by design). Resolves through the store's own byRef index
 *  — independent of messageRefs, which hosts may prune. */
export function retrieveByRef(
  store: MessageContentStore,
  ref: string,
): RetrieveResult {
  const entry = store.byRef[ref];
  if (!entry) return { ok: false, reason: "not-found" };
  const text = store.byHash[entry.hash];
  if (text === undefined) return { ok: false, reason: "not-found" };
  return { ok: true, text, entry };
}

export function hasStoredRef(store: MessageContentStore, ref: string): boolean {
  return store.byRef[ref] !== undefined;
}

/** #4733: re-key a CCR content store onto the post-restamp ref map.
 * restampRefsToLedger renumbers messageRefs (ref = seq+1) but the store's
 * byRef keys stay frozen at store-time refs — after the stamp the two views
 * disagree: a stored entry sits under a number the ref map now vends to a
 * DIFFERENT message (silent misattribution on retrieveByRef), and host
 * consistency gates that check byRaw[entry.rawId] === ref reject the whole
 * session. Re-key every entry whose rawId holds a live numeric ref in the
 * new map; entries for unmapped raw ids (dead/pruned) keep their old key
 * (the store's byRef index remains their retrieval path, per the frozen-alias
 * invariant); entries for BLOCKED raw ids keep theirs too (no numeric ref).
 * Collisions merge — one entry per rawId under its current ref, first
 * content wins (append-only/first-write-wins preserved). */
export function restampContentStore(
  store: MessageContentStore,
  byRaw: Record<string, string>,
): MessageContentStore {
  const liveOwnedRefs = new Set<string>();
  for (const ref of Object.values(byRaw)) {
    if (ref && ref !== "BLOCKED") liveOwnedRefs.add(ref);
  }
  const next: Record<string, StoredEntry> = {};
  // Live mappings claim their keys first; a dead raw id's frozen alias may
  // never shadow a live mapping that now owns that number.
  for (const entry of Object.values(store.byRef)) {
    const live = byRaw[entry.rawId];
    if (live === undefined || live === "BLOCKED") continue;
    if (next[live] === undefined) next[live] = entry;
  }
  let changed = Object.keys(next).length !== Object.keys(store.byRef).length;
  for (const [ref, entry] of Object.entries(store.byRef)) {
    const live = byRaw[entry.rawId];
    if (live !== undefined && live !== "BLOCKED") continue;
    if (next[ref] === undefined && !liveOwnedRefs.has(ref)) {
      next[ref] = entry;
    } else {
      changed = true; // frozen alias shadowed by a live mapping — dropped
    }
  }
  if (!changed) {
    for (const [ref, entry] of Object.entries(store.byRef)) {
      if (next[ref] !== entry) {
        changed = true;
        break;
      }
    }
  }
  if (!changed) return store;
  return { ...store, byRef: next };
}

export interface ContentStoreStats {
  /** Number of stored refs. */
  entries: number;
  /** Number of unique contents after dedup. */
  uniqueContents: number;
  /** Total characters held across unique contents. */
  totalChars: number;
}

export function contentStoreStats(
  store: MessageContentStore,
): ContentStoreStats {
  let totalChars = 0;
  for (const text of Object.values(store.byHash)) totalChars += text.length;
  return {
    entries: Object.keys(store.byRef).length,
    uniqueContents: Object.keys(store.byHash).length,
    totalChars,
  };
}
