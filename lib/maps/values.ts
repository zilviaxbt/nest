import { MAX_POSITION_USD } from "@/lib/prices/position-cap";
import type { TokenHolding } from "./types";

export function finiteUsd(value: number | string | null | undefined): number | null {
  if (value == null || (typeof value === "string" && !value.trim())) return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

/**
 * Quantity times unit price, or null when either is unknown or the product is
 * past the position cap WalletService applies, so a dust-pool spot price times
 * a large balance cannot show a phantom whale. The native row is valued
 * upstream (the backend's nativeUsd, or WalletService's own valueUsd), so,
 * as in WalletService, it is never capped.
 */
export function holdingValueUsd(balance: number, unitPrice: number | null | undefined): number | null {
  const price = finiteUsd(unitPrice);
  const value = price == null ? null : finiteUsd(balance * price);
  return value != null && value > MAX_POSITION_USD ? null : value;
}

interface LiveHolding {
  assetId: string;
  symbol: string;
  balance: number;
  priceUsd?: number | null;
  valueUsd?: number | null;
}

/** Fresh balances replace matching indexed quantities while preserving metadata. */
export function mergeWalletHoldings(indexed: TokenHolding[], live: LiveHolding[]): TokenHolding[] {
  const merged = new Map(indexed.map(t => [t.tokenAddress.toLowerCase(), t]));
  for (const row of live) {
    if (!row.assetId || !Number.isFinite(row.balance) || row.balance < 0) continue;
    const key = row.assetId.toLowerCase();
    const previous = merged.get(key);
    merged.set(key, {
      ...previous,
      tokenAddress: row.assetId,
      symbol: row.symbol || previous?.symbol || row.assetId,
      name: previous?.name ?? row.symbol,
      balance: String(row.balance),
      balanceUsd: finiteUsd(row.valueUsd) ?? holdingValueUsd(row.balance, row.priceUsd),
    });
  }
  return [...merged.values()].filter(t => Number(t.balance) > 0).sort((a, b) =>
    (b.balanceUsd ?? 0) - (a.balanceUsd ?? 0) || Number(b.balance) - Number(a.balance),
  );
}
