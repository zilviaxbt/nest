import type { LiquidityTransaction } from "./pending";

/** Every line the transaction tracking can show, in one place for review. */
export const LIQUIDITY_STATUS_COPY = {
  pending: "Transaction submitted — awaiting confirmation",
  stuck: "Still pending after 10 minutes. Check your wallet before clearing it.",
  confirmed: "Transaction confirmed",
  reverted: "Transaction reverted",
  replaced: "Another transaction from your wallet replaced this one. Check your wallet before trying again.",
  dropped: "This transaction was not found on chain. Check your wallet before trying again.",
} as const;

/** What one surface knows about its owner's stored record. */
export type LiquidityTracking = {
  owner: string | null;
  record: LiquidityTransaction | null;
  /** Hashes this surface has seen pending. Only their endings are reported. */
  watched: readonly string[];
};

export const NO_LIQUIDITY_TRACKING: LiquidityTracking = { owner: null, record: null, watched: [] };

/**
 * Folds a fresh read of the stored record into a surface's tracking state. A
 * hash is watched from the first read that finds it pending; switching owner
 * starts over. Returns `prev` itself when nothing changed, so React can skip the
 * render.
 */
export function nextLiquidityTracking(
  prev: LiquidityTracking,
  owner: string | null,
  record: LiquidityTransaction | null,
): LiquidityTracking {
  const sameOwner = prev.owner === owner;
  const watched = sameOwner ? prev.watched : [];
  const nextWatched =
    record?.status === "pending" && !watched.includes(record.hash) ? [...watched, record.hash] : watched;
  if (sameOwner && prev.record === record && nextWatched === prev.watched) return prev;
  return { owner, record, watched: nextWatched };
}

/**
 * Stops reporting the record's ending once the surface has moved on from it: its
 * user started another action or reset the form. Until then the ending stood in
 * for whatever the surface said next, so a deposit rejected in the wallet right
 * after a confirmed one read "Transaction confirmed" with the old link. A record
 * still pending stays watched; its ending is news whenever it comes.
 */
export function acknowledgeLiquidityTracking(prev: LiquidityTracking): LiquidityTracking {
  const record = prev.record;
  if (!record || record.status === "pending" || !prev.watched.includes(record.hash)) return prev;
  return { ...prev, watched: prev.watched.filter((hash) => hash !== record.hash) };
}

/**
 * True when a form should clear the amounts it sent as `sentHash`, because that
 * transaction ended in a way that means it went through or may have: confirmed,
 * replaced (a wallet speed-up is a copy of it), not found, or cleared by a user
 * told to check their wallet first. A direct success clears them the same way;
 * only a revert, which moved nothing, keeps them for a retry. Without this, a
 * deposit that confirmed after its receipt wait ran out left its amounts in
 * place and Add enabled, one click from a second deposit.
 */
export function clearsSentAmounts(ended: LiquidityTransaction | null, sentHash: string | null): boolean {
  return ended != null && sentHash != null && ended.hash === sentHash &&
    ended.status !== "pending" && ended.status !== "reverted";
}

/**
 * The record that blocks sends, and the ended record worth reporting. An ended
 * record this surface never saw pending (one that ended before the surface
 * opened) is neither: showing it would put a stale "Transaction confirmed" and
 * an old link on every later visit.
 */
export function trackedLiquidityTransactions(
  tracking: LiquidityTracking,
  owner: string | null,
): { pending: LiquidityTransaction | null; resolved: LiquidityTransaction | null } {
  const record = tracking.owner === owner ? tracking.record : null;
  if (!record) return { pending: null, resolved: null };
  if (record.status === "pending") return { pending: record, resolved: null };
  return { pending: null, resolved: tracking.watched.includes(record.hash) ? record : null };
}

export type LiquidityStatusInput = {
  /** The surface's own action is in flight. */
  busy: boolean;
  /** The surface's own line, error and hash for its last action. */
  status: string | null;
  error: string | null;
  txHash: string | null;
  /** The last action's receipt wait ran out, and tracking took over its hash. */
  handoff: boolean;
  pending: LiquidityTransaction | null;
  resolved: LiquidityTransaction | null;
  /** The pending record is past LIQUIDITY_STUCK_AFTER_MS with no verdict. */
  stuck: boolean;
};

export type LiquidityStatusView = {
  /** The status line (success tone). */
  message: string | null;
  /** The error line (destructive tone). */
  error: string | null;
  /** The transaction to link. */
  hash: string | null;
  /** Offer the manual clear for a stuck record. */
  canClear: boolean;
  /** Set when this view reports a tracked record as confirmed, so balances can be re-read. */
  confirmedHash: string | null;
};

/**
 * What a liquidity surface shows under its action button.
 *
 * - While the surface's own action runs, only that action speaks, and only its
 *   own hash is linked (never an older stored one).
 * - Otherwise a pending record speaks, from this tab or another, and links its
 *   hash until it ends.
 * - An ended record speaks only if this surface watched it pending, its own
 *   flow has not already reported that hash ("Liquidity added" stands as is),
 *   and its user has not moved on since (acknowledgeLiquidityTracking).
 * - A reverted, replaced or dropped ending goes on the error line; success tone
 *   is for confirmations (docs/AURORA.md, UI-state tier).
 * - The surface's own error is never dropped: it is newer than any ending still
 *   reported, so it takes the error line.
 */
export function liquidityStatusView(input: LiquidityStatusInput): LiquidityStatusView {
  const quiet = { canClear: false, confirmedHash: null };
  if (input.busy) {
    return { message: input.status, error: input.error, hash: input.txHash, ...quiet };
  }
  if (input.pending) {
    return {
      message: input.stuck ? LIQUIDITY_STATUS_COPY.stuck : LIQUIDITY_STATUS_COPY.pending,
      error: input.error,
      hash: input.pending.hash,
      canClear: input.stuck,
      confirmedHash: null,
    };
  }
  const ended = input.resolved;
  if (ended && (input.handoff || ended.hash !== input.txHash)) {
    const own = input.error;
    switch (ended.status) {
      case "confirmed":
        return { message: LIQUIDITY_STATUS_COPY.confirmed, error: own, hash: ended.hash, canClear: false, confirmedHash: ended.hash };
      case "reverted":
        return { message: null, error: own ?? LIQUIDITY_STATUS_COPY.reverted, hash: ended.hash, ...quiet };
      case "replaced":
        return { message: null, error: own ?? LIQUIDITY_STATUS_COPY.replaced, hash: null, ...quiet };
      case "dropped":
        return { message: null, error: own ?? LIQUIDITY_STATUS_COPY.dropped, hash: null, ...quiet };
      default:
        // Cleared by the user, who has just been told to check their wallet.
        return { message: null, error: own, hash: null, ...quiet };
    }
  }
  return {
    // A handed-off hash the tracker is not following (the wallet switched account
    // meanwhile) still shows as submitted rather than vanishing.
    message: input.status ?? (input.handoff && input.txHash ? LIQUIDITY_STATUS_COPY.pending : null),
    error: input.error,
    hash: input.txHash,
    ...quiet,
  };
}
