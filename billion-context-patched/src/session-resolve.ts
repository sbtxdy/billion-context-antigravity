// #2944 v2 / #7525 GA: order-primary session resolution — wire-neutral,
// content-blind.
//
// GA retirement (owner ruling 2026-11-23, following #7525's percent:100
// rollout of trustStampedId): the stamped id is the conversation key,
// unconditionally. The content-evidence ladder that used to sit under it —
// recorded order skeletons, the tag-change migration rungs, the
// |sub:aux / |sub:<fp> / |sub:task:<skel8> fork lanes, and the #5719
// msgid-rescue rung — could no longer change the key once the flag was on
// for every install (every reachable return was the raw id except the
// client-declared #5095 lane token), so the ladder is gone, with it the
// skeleton persistence of #3397 (src/order-persist.ts) and the legacy
// ladder file (src/persona-anchor.ts). The escape hatch
// (BILI_ROLLOUT_TRUST_STAMPED_ID=0) retires with it; reverting to
// fork-lane behavior is now a git-level operation.
//
// What remains is exactly the wire-visible key contract:
//
//   1. A valid #5095 dispatch lane token (the bili SubagentStart hook's
//      per-dispatch token riding the first user message) keys the request
//      onto its own per-dispatch lane:
//            <rawId>|sub:<fp16(personaTag)>:t:<token>
//      (two-segment <rawId>|sub:t:<token> when the tag is empty) —
//      byte-identical to the pre-retirement lane-token keys, so persisted
//      per-dispatch sessions keep their keys across the upgrade.
//   2. Everything else rides the stamped id verbatim.
//
// Unstamped (anonymous) traffic never reaches this resolver: the caller
// provenance contract (client-minted, unambiguous id — the id table in the
// old v2 header) is enforced upstream, and identity-less requests stay on
// the anonymous prefix-affinity ladder (src/prefix-affinity.ts), which this
// retirement does not touch.

export type SessionOrderResolution = {
    key: string;
    /** "raw" = the stamped id rides verbatim; "derived-persona" = a valid
     *  #5095 lane token keyed its own per-dispatch lane. */
    action: "raw" | "derived-persona";
    /** Human-readable reason for the derived branch (log surface). */
    reason?: string;
};

export function resolveSessionOrder(rawId: string, _personaTag?: string, _laneToken?: string): SessionOrderResolution {
    return { key: rawId, action: "raw", reason: "client-stamped id rides verbatim (trust-stamped-id GA, #7525)" };
}

/** #5686 visibility seam (optional): observers of state-changing outcomes.
 *  The raw path is the steady state (silent); derived lanes are the
 *  incident class. The callback is best-effort: a throwing observer must
 *  never break resolution. */
type SessionResolveObserver = (rawId: string, r: SessionOrderResolution) => void;

/** handle.ts wiring adapter: raw id + the request's persona tag in, the
 *  conversation key out. */
export function personaConversationOrder(rawId: string, personaTag?: string, laneToken?: string, onResolve?: SessionResolveObserver): string {
    const res = resolveSessionOrder(rawId, personaTag, laneToken);
    if (onResolve !== undefined) {
        try {
            onResolve(rawId, res);
        } catch {
            // observer hook — diagnostics only
        }
    }
    return res.key;
}
