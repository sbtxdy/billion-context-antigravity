import { baseIdOf } from "./prune.js";
import { coveredMessageIds } from "./state.js";
import type { CompressionState, CoreMessage } from "./types.js";

// deriveMessageId mints "h_" + 16 lowercase hex, optionally with a within-pass
// cluster suffix "_<n>" and/or a sub-id projection "#<tail>". These are the only
// ids that collide across turns; reserved ids (acp_summary_*, retrieved_*, host
// ids) never do and are left untouched.
const CONTENT_HASH_ROOT = /^h_([0-9a-f]{16})(?:_\d+)?(?:#.*)?$/;

function clusterRoot(id: string): string | null {
  const m = CONTENT_HASH_ROOT.exec(id);
  return m ? `h_${m[1]}` : null;
}

function reasoningCompanionWillBePruned(
  messages: CoreMessage[],
  index: number,
  coveredBases: Set<string>,
  prior: Set<string>,
  prevRemints?: Record<string, string>,
): boolean {
  let j = index;
  while (
    j + 1 < messages.length &&
    messages[j + 1]!.contentType === "reasoning"
  ) {
    j++;
  }
  const companion = messages[j + 1];
  if (
    companion === undefined ||
    companion.role !== "assistant" ||
    (companion.contentType !== "text" && companion.contentType !== "tool-call")
  ) {
    return true;
  }
  const companionBase = baseIdOf(companion.id);
  const effectiveBase = prevRemints?.[companionBase] ?? companionBase;
  if (!coveredBases.has(effectiveBase)) return false;
  return prior.has(companion.id) || clusterRoot(companion.id) === null;
}

export interface ReconcileLiveIdsResult {
  messages: CoreMessage[];
  remintMap?: Record<string, string>;
}

/**
 * Re-mint live messages whose id collides with an already-FOLDED copy of the same
 * content (billion-context #1476), WITHOUT un-covering the folded originals' own
 * resends (#462). Runs as the FIRST pipeline node, before assign-refs and prune,
 * so the re-minted id is what gets ref'd and what prune sees.
 *
 * Two byte-identical shapes carry an exact-covered id and must be told apart:
 *
 * - the folded original's ECHO: stateless hosts resend the full raw history
 *   every turn, so the original re-derives exactly the covered bare id. It was
 *   present in the previous pass's inbound (`state.lastPassIds`) and must KEEP
 *   its id — prune then drops it (it is already summarized) and the first-user
 *   pin keeps a stable ref. Renumbering it (#459) minted a fresh ref and, worse,
 *   made it escape prune's covered check (baseIdOf strips only "#tail", not
 *   "_n"), so folded content rejoined the wire beside its summary every turn.
 * - a genuinely NEW identical instance: absent from the previous pass, present
 *   now. Renumber it to the first "_k" no folded copy claims so assign-refs
 *   mints a distinct ref and prune keeps it (#1476's starvation fix). Once
 *   re-minted, the raw->minted binding persists in `state.remintMap` while the
 *   message stays live on the wire so Turn T+1 (when raw inbound ids are in
 *   `lastPassIds`) does not drop the binding and let the old block swallow it.
 *
 * Ids that are not exactly covered (converter-numbered "_1" second-occurrence
 * forms of a covered root, non-h_ ids, roots without a covered copy) keep the
 * converter's numbering untouched — renumbering those would only churn the
 * prefix cache.
 *
 * INACTIVE blocks (#2695): their covered ids join the dodge set, because a
 * genuinely new instance landing on a dead block's number resurrects the
 * block in sync ("some covered id present") and its summary carrier starts
 * rendering — for content the instance was never part of. Renumbering
 * against a dead block is gated by cluster-root continuity: only when some
 * sibling of the same root was live last pass (the arriving instance is a
 * NEW extension of a continuing cluster). A block that is inactive at
 * pipeline start cannot itself have any covered id in `prior` (sync would
 * have kept it alive otherwise), so "inactive-covered collision + sibling
 * in prior" is exactly the new-extension-onto-dead-block shape. A
 * whole-root arrival that is new to `prior` — a client rewinding to a
 * checkpoint that still holds the folded originals — keeps the converter's
 * ids and the block legitimately resurrects (carrier + prune, the #462
 * economy restored).
 */
export function reconcileCoveredLiveIds(
  messages: CoreMessage[],
  state: CompressionState,
): ReconcileLiveIdsResult {
  const coveredBases = new Set<string>();
  for (const id of coveredMessageIds(state)) coveredBases.add(baseIdOf(id));
  const inactiveBases = new Set<string>();
  for (const block of state.blocks) {
    if (block.active) continue;
    for (const id of block.effectiveMessageIds) {
      inactiveBases.add(baseIdOf(id));
    }
  }
  const prevRemints = state.remintMap;
  const hasPrevRemints =
    prevRemints !== undefined && Object.keys(prevRemints).length > 0;
  if (
    coveredBases.size === 0 &&
    inactiveBases.size === 0 &&
    !hasPrevRemints
  ) {
    return { messages };
  }
  // Pre-feature persisted state has no prior-pass snapshot: fall back to
  // renumber-nothing (0.0.95 semantics) for this one pass. The snapshot is
  // written below in processTurn, so the next pass discriminates correctly.
  if (!state.lastPassIds) return { messages };
  const prior = new Set(state.lastPassIds);
  const prevTargets = new Set(
    prevRemints ? Object.values(prevRemints) : [],
  );

  const groups = new Map<string, number[]>();
  for (let i = 0; i < messages.length; i++) {
    const root = clusterRoot(messages[i]!.id);
    if (root === null) continue;
    const idxs = groups.get(root);
    if (idxs) idxs.push(i);
    else groups.set(root, [i]);
  }

  const next = [...messages];
  const nextRemints: Record<string, string> = {};
  let changed = false;
  for (const [root, idxs] of groups) {
    // Only process clusters where some live instance claims an id a folded copy
    // owns (active or inactive) or carries a sticky remint binding; otherwise
    // the converter's numbering is already collision-free here.
    const hasSticky =
      prevRemints !== undefined &&
      idxs.some((i) => prevRemints[baseIdOf(messages[i]!.id)] !== undefined);
    const conflict =
      hasSticky ||
      idxs.some(
        (i) =>
          coveredBases.has(baseIdOf(messages[i]!.id)) ||
          inactiveBases.has(baseIdOf(messages[i]!.id)),
      );
    if (!conflict) continue;
    // #2695: an inactive block's covered id is only renumbered away when the
    // same root shows prior-pass continuity (see header) — a whole-root
    // rewind keeps its ids so the block can resurrect.
    const rootContinues = idxs.some((i) => prior.has(messages[i]!.id));

    // Pass 1: apply sticky remint bindings first so live messages re-minted on
    // earlier passes stay on their assigned id/ref across Turn T+1+.
    const claimedBaseOwner = new Map<string, string>();
    const handled = new Set<number>();
    for (const i of idxs) {
      const id = messages[i]!.id;
      const base = baseIdOf(id);
      const sticky = prevRemints?.[base];
      if (
        sticky !== undefined &&
        (!claimedBaseOwner.has(sticky) || claimedBaseOwner.get(sticky) === base)
      ) {
        const hash = id.indexOf("#");
        const tail = hash > 0 ? id.slice(hash) : "";
        const minted = `${sticky}${tail}`;
        if (minted !== id) {
          next[i] = { ...messages[i]!, id: minted };
          changed = true;
        }
        claimedBaseOwner.set(sticky, base);
        nextRemints[base] = sticky;
        handled.add(i);
      }
    }

    // Reserve all target bases held by Pass 1 and all un-reminted bases.
    const reservedBases = new Set<string>(claimedBaseOwner.keys());
    const unremintedBases = new Set<string>();
    const needsFresh = new Set<number>();
    for (const i of idxs) {
      if (handled.has(i)) continue;
      const id = messages[i]!.id;
      const base = baseIdOf(id);
      const collisionWithSticky = claimedBaseOwner.has(base);
      // Hosts that strip thinking blocks on one turn (e.g. model switch or
      // keep:0) and restore them on the next leave a covered reasoning core
      // absent from `prior` while its folded companion stayed in `prior`;
      // re-minting it would leak historical thinking past prune.
      const freshCollision =
        !prior.has(id) &&
        (coveredBases.has(base) || (inactiveBases.has(base) && rootContinues)) &&
        !(
          messages[i]!.contentType === "reasoning" &&
          reasoningCompanionWillBePruned(
            messages,
            i,
            coveredBases,
            prior,
            prevRemints,
          )
        );
      if (collisionWithSticky || freshCollision) {
        needsFresh.add(i);
      } else {
        reservedBases.add(base);
        unremintedBases.add(base);
      }
    }

    // Pass 2: mint fresh "_k" suffixes for newly colliding instances.
    let k = 1;
    const pass2MintedByBase = new Map<string, string>();
    for (const i of idxs) {
      if (!needsFresh.has(i)) continue;
      const id = messages[i]!.id;
      const base = baseIdOf(id);
      const hash = id.indexOf("#");
      const tail = hash > 0 ? id.slice(hash) : "";
      let mintedBase = pass2MintedByBase.get(base);
      if (mintedBase === undefined) {
        while (
          coveredBases.has(`${root}_${k}`) ||
          inactiveBases.has(`${root}_${k}`) ||
          reservedBases.has(`${root}_${k}`) ||
          prior.has(`${root}_${k}`) ||
          prevTargets.has(`${root}_${k}`)
        ) {
          k++;
        }
        mintedBase = `${root}_${k}`;
        k++;
        reservedBases.add(mintedBase);
        pass2MintedByBase.set(base, mintedBase);
        if (!unremintedBases.has(base)) {
          nextRemints[base] = mintedBase;
        }
      }
      next[i] = { ...messages[i]!, id: `${mintedBase}${tail}` };
      changed = true;
    }
  }
  const remintMap =
    Object.keys(nextRemints).length > 0 ? nextRemints : undefined;
  return { messages: changed ? next : messages, remintMap };
}

export function remintCoveredLiveIds(
  messages: CoreMessage[],
  state: CompressionState,
): CoreMessage[] {
  return reconcileCoveredLiveIds(messages, state).messages;
}

/**
 * Apply `state.remintMap` bindings idempotently to a message array.
 * Used when raw pre-remint host messages are passed outside `processTurn`
 * (e.g. `applyCompression`, `collectBlockContent`, `storeCoveredOriginals`).
 *
 * Strict idempotence on single and chained (`A -> B`, `B -> C`) remints as
 * well as post-prune subsets: a message at `base` is reminted only if every
 * reverse predecessor along `predOf` (`target -> source`) is also present in
 * `messages`, ensuring already-reminted arrays are returned untouched.
 */
export function applyStickyRemints(
  messages: CoreMessage[],
  remintMap?: Record<string, string>,
): CoreMessage[] {
  if (!remintMap) return messages;
  const entries = Object.entries(remintMap);
  if (entries.length === 0) return messages;

  const presentBases = new Set<string>();
  for (const m of messages) presentBases.add(baseIdOf(m.id));

  const predOf = new Map<string, string>();
  for (const [source, target] of entries) {
    if (target !== source && !predOf.has(target)) {
      predOf.set(target, source);
    }
  }

  const isPreRemintBase = (base: string): boolean => {
    let cur = base;
    const visited = new Set<string>();
    while (true) {
      if (visited.has(cur)) return false;
      visited.add(cur);
      const pred = predOf.get(cur);
      if (pred === undefined) return true;
      if (!presentBases.has(pred)) return false;
      cur = pred;
    }
  };

  let changed = false;
  const out = messages.map((m) => {
    const base = baseIdOf(m.id);
    const sticky = remintMap[base];
    if (!sticky || sticky === base || !isPreRemintBase(base)) return m;
    const hash = m.id.indexOf("#");
    const tail = hash > 0 ? m.id.slice(hash) : "";
    changed = true;
    return { ...m, id: `${sticky}${tail}` };
  });
  return changed ? out : messages;
}
