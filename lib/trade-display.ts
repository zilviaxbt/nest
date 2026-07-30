import type { Trade } from "@/lib/types";

const KNOWN_ROUTERS = new Set(
  [
    process.env.NEXT_PUBLIC_DEX_ROUTER_ADDRESS,
    // Common Uniswap V2 router patterns (lowercase before add)
  ]
    .filter((a): a is string => !!a && /^0x[a-fA-F0-9]{40}$/.test(a))
    .map((a) => a.toLowerCase()),
);

export type TradeSizeTier = {
  emoji: string;
  label: string;
  minUsd: number;
};

export function tradeSizeTier(usd: number | null | undefined): TradeSizeTier | null {
  if (usd == null || usd <= 0) return null;
  const abs = Math.abs(usd);
  if (abs < 10) return { emoji: "🦐", label: "Shrimp", minUsd: 0 };
  if (abs < 100) return { emoji: "🐟", label: "Fish", minUsd: 10 };
  if (abs < 1_000) return { emoji: "🐠", label: "Small", minUsd: 100 };
  if (abs < 10_000) return { emoji: "🐬", label: "Dolphin", minUsd: 1_000 };
  if (abs < 100_000) return { emoji: "🐋", label: "Whale", minUsd: 10_000 };
  return { emoji: "🐋", label: "Mega", minUsd: 100_000 };
}

/** Resolve the EOA that initiated the trade (not the router contract). */
export function traderWallet(t: Trade): string {
  const sender = (t.sender ?? "").trim().toLowerCase();
  const recipient = (t.recipient ?? "").trim().toLowerCase();
  const creator = (t.creator ?? "").trim().toLowerCase();

  if (sender && KNOWN_ROUTERS.has(sender) && recipient) return recipient;
  if (recipient && sender && sender !== recipient) {
    if (KNOWN_ROUTERS.has(sender)) return recipient;
    // Swap event `sender` is often the router even when not in our allowlist.
    return recipient;
  }
  return recipient || sender || creator;
}

export function isRoutedSwap(t: Trade): boolean {
  const sender = (t.sender ?? "").trim().toLowerCase();
  const recipient = (t.recipient ?? "").trim().toLowerCase();
  if (!sender || !recipient || sender === recipient) return false;
  if (KNOWN_ROUTERS.has(sender)) return true;
  const trader = traderWallet(t);
  return trader !== sender && trader === recipient;
}

export type WalletTradeMeta = {
  count: number;
  totalUsd: number;
  /** First appearance in the loaded trade window (chronological). */
  isNewInWindow: boolean;
  isTopTrader: boolean;
};

export function buildWalletTradeMeta(trades: Trade[], topN = 3): Map<string, WalletTradeMeta> {
  const chronological = [...trades].reverse();
  const count = new Map<string, number>();
  const totalUsd = new Map<string, number>();

  for (const t of chronological) {
    const w = traderWallet(t);
    if (!w) continue;
    count.set(w, (count.get(w) ?? 0) + 1);
    const usd = Math.abs(toNum(t.usd_volume) ?? 0);
    totalUsd.set(w, (totalUsd.get(w) ?? 0) + usd);
  }

  const topWallets = new Set(
    [...totalUsd.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, topN)
      .map(([w]) => w),
  );

  const seenOnce = new Set<string>();
  const newWallets = new Set<string>();
  for (const t of chronological) {
    const w = traderWallet(t);
    if (!w || seenOnce.has(w)) continue;
    seenOnce.add(w);
    newWallets.add(w);
  }

  const out = new Map<string, WalletTradeMeta>();
  for (const [w, c] of count) {
    out.set(w, {
      count: c,
      totalUsd: totalUsd.get(w) ?? 0,
      isNewInWindow: newWallets.has(w) && c === 1,
      isTopTrader: topWallets.has(w),
    });
  }
  return out;
}

export type PriceImpact = {
  bps: number;
  unfavorable: boolean;
};

/** Execution price vs current spot (approximate slippage / impact). */
export function priceImpactVsSpot(
  executionUsd: number | null,
  spotUsd: number | null,
  isBuy: boolean,
): PriceImpact | null {
  if (executionUsd == null || spotUsd == null || executionUsd <= 0 || spotUsd <= 0) {
    return null;
  }
  const bps = ((executionUsd - spotUsd) / spotUsd) * 10_000;
  const unfavorable = isBuy ? bps > 0 : bps < 0;
  return { bps: Math.abs(bps), unfavorable };
}

export function formatImpactBps(impact: PriceImpact | null): string {
  if (impact == null) return "—";
  if (impact.bps < 0.5) return "<1 bps";
  if (impact.bps >= 100) return `${(impact.bps / 100).toFixed(1)}%`;
  return `${impact.bps.toFixed(0)} bps`;
}

export function walletTags(
  meta: WalletTradeMeta | undefined,
  routed: boolean,
): string[] {
  const tags: string[] = [];
  if (routed) tags.push("Router");
  if (meta?.isTopTrader) tags.push("Top");
  if (meta?.isNewInWindow) tags.push("New");
  else if (meta && meta.count >= 3) tags.push("Repeat");
  return tags;
}

/** Stable identity for a swap row (used for live-update flash). */
export function tradeRowKey(t: Trade): string {
  const ext = t as Trade & { logIndex?: number | null };
  const logIndex = t.tx_in_block ?? t.op_index ?? ext.logIndex ?? null;
  if (t.tx_number && logIndex != null) {
    return `${t.tx_number}|${logIndex}`;
  }
  return [
    t.tx_number ?? "",
    t.block_number ?? "",
    logIndex ?? "",
    t.swap_token_0_amt ?? "",
    t.swap_token_1_amt ?? "",
    t.created_at ?? "",
  ].join("|");
}

/** Drop duplicate swap rows (same tx + log index). */
export function dedupeTrades(trades: Trade[]): Trade[] {
  const seen = new Set<string>();
  const out: Trade[] = [];
  for (const t of trades) {
    const k = tradeRowKey(t);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(t);
  }
  return out;
}

function toNum(v: string | number | null | undefined): number | null {
  if (v == null) return null;
  const n = typeof v === "string" ? parseFloat(v) : v;
  return Number.isNaN(n) ? null : n;
}
