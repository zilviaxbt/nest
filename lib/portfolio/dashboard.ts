/**
 * Pure assemblers for the Nestfolio dashboard: merge the wallet's balance
 * list (chain truth for what is held), the trader_pnl breakdown (the
 * leaderboard's own realized/unrealized numbers) and the NFT holdings
 * rollup into the shapes the widgets render. No fetching, no DOM — every
 * merge rule here is node-tested.
 *
 * Null discipline (the em-dash law): null means "not knowable", and it is
 * NEVER coerced to 0. Zero is reserved for genuinely-zero facts (an empty
 * wallet's value, a closed position's unrealized PnL). A token the wallet
 * still holds while the engine's position is closed is not closed: its
 * unrealized reads unknown (see mergePositions).
 */

export interface BalanceInput {
  assetId: string;
  symbol: string;
  balance: number;
  priceUsd?: number | null;
  valueUsd?: number | null;
  image?: string | null;
}

/** One trader_pnl breakdown row (the traders/:address/pnl DTO, trimmed). */
export interface PnlTokenInput {
  token: string;
  symbol: string;
  logoUrl: string | null;
  realizedPnl: number;
  positionQty: number;
  avgCostUsd: number | null;
  currentPriceUsd: number | null;
  unrealizedPnl: number | null;
  stale: boolean;
}

export interface PnlTotalsInput {
  realizedPnl: number;
  unrealizedPnl: number | null;
  pricedPositions: number;
  unpricedPositions: number;
}

/** One addresses/:address/nft-holdings row (native-denominated est. value). */
export interface NftHoldingInput {
  contract: string;
  name: string | null;
  coverImage: string | null;
  heldCount: number;
  floorNative: number | null;
  floorSource: "listing" | "last_sale" | null;
  estValueNative: number | null;
}

export interface DashboardPosition {
  token: string;
  symbol: string;
  image: string | null;
  qty: number;
  priceUsd: number | null;
  valueUsd: number | null;
  /** 24h price change as a fraction (0.25 = +25%); null when unknown. */
  change24h: number | null;
  /**
   * trader_pnl numbers; null when this token has no PnL row at all. Unrealized
   * is also null when the wallet holds the token but the engine's position is
   * closed: the engine's "closed = 0" describes its own book, not this balance.
   */
  realizedPnl: number | null;
  unrealizedPnl: number | null;
  avgCostUsd: number | null;
  /** Unrealized gain over the open position's seen cost; null when unknowable. */
  gainPct: number | null;
  /** The PnL engine refused an out-of-order swap here; numbers understate. */
  stale: boolean;
  /** True when the row exists only in the PnL engine (not in the balance list). */
  engineOnly: boolean;
}

/**
 * Balances are the wallet truth for qty; PnL rows ride along by token
 * address. A PnL row with an open position but no balance entry (the
 * balance list is capped upstream) still surfaces, valued from the
 * engine's own qty × live price, flagged `engineOnly`.
 */
export function mergePositions(
  balances: BalanceInput[],
  pnlTokens: PnlTokenInput[],
  changes: Record<string, number | null> = {},
): DashboardPosition[] {
  const pnlByToken = new Map(pnlTokens.map((t) => [t.token.toLowerCase(), t]));
  const out: DashboardPosition[] = [];
  const seen = new Set<string>();

  for (const b of balances) {
    const key = b.assetId.toLowerCase();
    seen.add(key);
    const p = pnlByToken.get(key);
    const priceUsd = b.priceUsd ?? p?.currentPriceUsd ?? null;
    const valueUsd = b.valueUsd ?? (priceUsd !== null ? b.balance * priceUsd : null);
    // Held, but the engine's position is closed: an unpriced sell retired it,
    // or the tokens came back by plain transfer, which the engine never sees.
    // Its unrealized 0 means "closed", which this balance is not, so the
    // honest reading is unknown. (gainPct is already null at positionQty ≤ 0.)
    const heldButClosed = p !== undefined && b.balance > 0 && p.positionQty <= 0;
    out.push({
      token: key,
      symbol: b.symbol,
      image: b.image ?? p?.logoUrl ?? null,
      qty: b.balance,
      priceUsd,
      valueUsd,
      change24h: changes[key] ?? null,
      realizedPnl: p ? p.realizedPnl : null,
      unrealizedPnl: p && !heldButClosed ? p.unrealizedPnl : null,
      avgCostUsd: p ? p.avgCostUsd : null,
      gainPct: gainPct(p),
      stale: p?.stale ?? false,
      engineOnly: false,
    });
  }

  for (const p of pnlTokens) {
    const key = p.token.toLowerCase();
    if (seen.has(key) || p.positionQty <= 0) continue;
    const valueUsd = p.currentPriceUsd !== null ? p.positionQty * p.currentPriceUsd : null;
    out.push({
      token: key,
      symbol: p.symbol,
      image: p.logoUrl,
      qty: p.positionQty,
      priceUsd: p.currentPriceUsd,
      valueUsd,
      change24h: changes[key] ?? null,
      realizedPnl: p.realizedPnl,
      unrealizedPnl: p.unrealizedPnl,
      avgCostUsd: p.avgCostUsd,
      gainPct: gainPct(p),
      stale: p.stale,
      engineOnly: true,
    });
  }

  // Biggest value first; unvalued rows sink to the bottom, order-stable.
  return out.sort((a, b) => (b.valueUsd ?? -1) - (a.valueUsd ?? -1));
}

function gainPct(p: PnlTokenInput | undefined): number | null {
  if (!p || p.unrealizedPnl === null || p.avgCostUsd === null || p.positionQty <= 0) return null;
  const cost = p.positionQty * p.avgCostUsd;
  return cost > 0 ? p.unrealizedPnl / cost : null;
}

export interface NumbersStrip {
  /** Token value + NFT est. value; null only when NEITHER side is knowable. */
  netWorthUsd: number | null;
  tokensValueUsd: number | null;
  /** Floor × held, converted at the live ETH/USD rate — an estimate, labeled. */
  nftValueUsd: number | null;
  dayChangeUsd: number | null;
  dayChangePct: number | null;
  realizedPnl: number | null;
  unrealizedPnl: number | null;
  /** Seen-buys cost of the open positions we can price. */
  costBasisUsd: number | null;
  pricedPositions: number;
  unpricedPositions: number;
}

export function buildNumbersStrip(
  positions: DashboardPosition[],
  nfts: NftHoldingInput[],
  totals: PnlTotalsInput | null,
  ethUsd: number | null,
): NumbersStrip {
  const valued = positions.filter((p) => p.valueUsd !== null);
  // No positions at all → an empty wallet is worth a true 0; positions that
  // exist but cannot be valued → null, never a fake 0.
  const tokensValueUsd =
    positions.length === 0 ? 0 : valued.length === 0 ? null : valued.reduce((s, p) => s + (p.valueUsd ?? 0), 0);

  const nftValuedNative = nfts.filter((n) => n.estValueNative !== null);
  const nftValueUsd =
    nfts.length === 0
      ? 0
      : nftValuedNative.length === 0 || ethUsd === null
        ? null
        : nftValuedNative.reduce((s, n) => s + (n.estValueNative ?? 0), 0) * ethUsd;

  const netWorthUsd =
    tokensValueUsd === null && nftValueUsd === null ? null : (tokensValueUsd ?? 0) + (nftValueUsd ?? 0);

  // Day gain over the positions where both value and 24h change are known:
  // previous value = value / (1 + change), delta = value − previous.
  let dayDelta = 0;
  let prevTotal = 0;
  let dayKnown = false;
  for (const p of positions) {
    if (p.valueUsd === null || p.change24h === null || p.change24h <= -1) continue;
    const prev = p.valueUsd / (1 + p.change24h);
    dayDelta += p.valueUsd - prev;
    prevTotal += prev;
    dayKnown = true;
  }

  const openPriced = positions.filter(
    (p) => p.avgCostUsd !== null && p.unrealizedPnl !== null && p.qty > 0,
  );
  const costBasisUsd =
    openPriced.length === 0 ? null : openPriced.reduce((s, p) => s + p.qty * (p.avgCostUsd ?? 0), 0);

  return {
    netWorthUsd,
    tokensValueUsd,
    nftValueUsd,
    dayChangeUsd: dayKnown ? dayDelta : null,
    dayChangePct: dayKnown && prevTotal > 0 ? dayDelta / prevTotal : null,
    realizedPnl: totals ? totals.realizedPnl : null,
    unrealizedPnl: totals ? totals.unrealizedPnl : null,
    costBasisUsd,
    pricedPositions: totals?.pricedPositions ?? 0,
    unpricedPositions: totals?.unpricedPositions ?? 0,
  };
}

/** Movers ignore positions under this — a swinging $0.000034 bag is noise. */
export const MOVERS_MIN_VALUE_USD = 1;

/**
 * Highest 24h movers among HELD assets: ranked by |change| × value, so a
 * ±2% swing on the biggest bag can outrank a ±80% swing on dust. Only
 * positions with BOTH a value and a known change qualify, and dust under
 * {@link MOVERS_MIN_VALUE_USD} never lists (owner feedback 2026-08-29:
 * "$0.000034 held" rows cluttered the panel).
 */
export function pickMovers(positions: DashboardPosition[], limit = 6): DashboardPosition[] {
  return positions
    .filter(
      (p) =>
        p.valueUsd !== null &&
        p.valueUsd >= MOVERS_MIN_VALUE_USD &&
        p.change24h !== null &&
        p.change24h !== 0,
    )
    .sort(
      (a, b) =>
        Math.abs(b.change24h ?? 0) * (b.valueUsd ?? 0) - Math.abs(a.change24h ?? 0) * (a.valueUsd ?? 0),
    )
    .slice(0, Math.max(0, limit));
}

export interface PulseSplit {
  tokensUsd: number;
  nftUsd: number;
  /** Tokens' share of the valued whole (0..1); null when nothing is valued. */
  tokensShare: number | null;
}

/** The Pulse donut's split — valued parts only, no invented totals. */
export function buildPulseSplit(strip: NumbersStrip): PulseSplit {
  const tokensUsd = strip.tokensValueUsd ?? 0;
  const nftUsd = strip.nftValueUsd ?? 0;
  const total = tokensUsd + nftUsd;
  return { tokensUsd, nftUsd, tokensShare: total > 0 ? tokensUsd / total : null };
}
