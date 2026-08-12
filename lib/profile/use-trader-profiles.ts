"use client";

import { useMemo } from "react";

import { useProfiles } from "@/lib/profile/use-profiles";
import { traderWallet } from "@/lib/trade-display";
import type { Trade } from "@/lib/types";

/**
 * Trade rows joined to claimed /social identities.
 *
 * Both live-feed surfaces (the My Nest widget and the full page) want the same
 * three things — name the wallet, keep only community members, and know when
 * the answer is not in yet — so the join lives here once rather than twice.
 *
 * Resolution rides lib/profile/use-profiles: one batched request per distinct
 * wallet set, ~60s TTL, negative caching for unclaimed wallets, shared module
 * cache. Addresses come from EVERY row passed in, not the visible slice, so a
 * filtered view can look past what happens to be on screen.
 */
export function useTraderProfiles(trades: readonly Trade[]) {
  const addresses = useMemo(() => {
    const out = new Set<string>();
    for (const t of trades) {
      const w = traderWallet(t);
      if (w) out.add(w);
    }
    return [...out];
  }, [trades]);

  const { profileFor } = useProfiles(addresses);

  /**
   * True only while NOTHING has resolved yet. `profileFor` answers undefined
   * for "not asked yet" and null for "confirmed unclaimed", and the difference
   * matters here: filtering on an unresolved set would render an empty feed
   * and read as "no community trades" when the truth is "not known yet".
   * Callers show a waiting line for this and an empty state only after.
   */
  const resolving =
    addresses.length > 0 && addresses.every((a) => profileFor(a) === undefined);

  /** Keep only rows whose trader has actually claimed a profile. */
  const claimedOnly = (list: readonly Trade[]): Trade[] =>
    list.filter((t) => {
      const w = traderWallet(t);
      return w ? Boolean(profileFor(w)) : false;
    });

  /** Distinct claimed wallets in the set — powers the honest empty state. */
  const claimedWallets = addresses.filter((a) => Boolean(profileFor(a))).length;

  return { profileFor, claimedOnly, resolving, claimedWallets };
}
