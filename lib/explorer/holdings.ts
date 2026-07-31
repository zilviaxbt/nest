/**
 * Pure helpers for wallet token-holdings views (address/contract pages).
 * Kept out of JSX so ordering and USD math stay unit-testable.
 *
 * NOTE: indexed token_balances are double-precision approximations until the
 * NUMERIC migration lands — every value derived here is an estimate, and the
 * UI copy must not promise exactness.
 */
import { fromRaw } from "./format";
import type { AddressTokenBalance } from "./types";

type HoldingLike = Pick<AddressTokenBalance, "balance" | "decimals" | "priceUsd">;

/** Human-unit amount of one holding (raw base-unit balance scaled by decimals). */
export function holdingAmount(h: Pick<AddressTokenBalance, "balance" | "decimals">): number {
  return fromRaw(h.balance, h.decimals);
}

/** Estimated USD value, or null when the DEX has no price for the token. */
export function holdingValueUsd(h: HoldingLike): number | null {
  if (h.priceUsd == null || !Number.isFinite(h.priceUsd)) return null;
  const v = holdingAmount(h) * h.priceUsd;
  return Number.isFinite(v) ? v : null;
}

/**
 * Display order: priced holdings by USD value descending, then unpriced ones
 * by human-unit amount descending. Raw base-unit balances are NOT comparable
 * across tokens with different decimals, so sorting must scale first — the
 * backend's raw-balance ordering is only correct within a single token.
 */
export function sortHoldings<T extends HoldingLike>(tokens: readonly T[]): T[] {
  return [...tokens].sort((a, b) => {
    const av = holdingValueUsd(a);
    const bv = holdingValueUsd(b);
    if (av != null || bv != null) {
      if (av == null) return 1; // unpriced after priced
      if (bv == null) return -1;
      if (bv !== av) return bv - av;
    }
    return holdingAmount(b) - holdingAmount(a);
  });
}

/**
 * Sum of the priced holdings only; null when nothing is priced so callers can
 * render "—" instead of a misleading $0.
 */
export function holdingsTotalUsd(tokens: readonly HoldingLike[]): number | null {
  let sum = 0;
  let priced = false;
  for (const t of tokens) {
    const v = holdingValueUsd(t);
    if (v != null) {
      sum += v;
      priced = true;
    }
  }
  return priced ? sum : null;
}
