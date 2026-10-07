import type { PairWindowStats, TokenListingRow } from "../interfaces";
import type { Pair, Token } from "../types";
import { rawToNumber } from "../utils";

/**
 * REFERENCE IMPLEMENTATION of the token_listings fold (S6–S11 of
 * TokenListingService.refresh as of staging ce3fd19, 2026-09-30), moved here
 * VERBATIM when the rebuild moved into SQL (listingRebuildSql.ts).
 *
 * It is kept for two reasons:
 *  1. the rollback path — TOKEN_LISTING_REBUILD = "in-process" in
 *     TokenListingService routes refresh() back through this function (with
 *     the LIST_BY_QUOTE_LIMIT cap it implies);
 *  2. the parity oracle — the vitest parity suite and the read-only
 *     production parity script (backend/scripts/listing-parity-check.mjs)
 *     compare the SQL statement's rows against these, bit for bit.
 *
 * DELETE after one clean production week on the SQL path (target: the first
 * follow-up PR after 2026-10-07), together with the switch, the service's
 * listablePairs()/LIST_BY_QUOTE_LIMIT warning, and the "in-process" test
 * branches. Nothing else may import it.
 *
 * Behavioral notes preserved on purpose (the SQL reproduces each):
 *  - `deepestLiq: -1` with a STRICT '>' while iterating pairs in last_ts DESC
 *    order ⇒ on equal liquidity the most recently active pair is primary;
 *  - price change uses JS truthiness (open > 0, close non-null/non-zero; a
 *    negative close passes);
 *  - the late `getToken` re-check catches a base indexed during the loop;
 *  - `liquidityUsd > 0 ? … : null`;
 *  - the setImmediate yields every 2,048 pairs (event-loop relief, 2026-09-22).
 *
 * One deliberate change since the move (2026-10-06, native liquidity — see
 * listingRebuildSql.ts): the fold also sums liquidity in native units, and a
 * row's liquidityUsd is that native sum × ethUsd instead of the sum of the
 * per-pair USD values (equal to the last ULP or two). Per-pair USD still
 * drives the floor and the primary pool, and the NULL decision is unchanged.
 */
export interface LegacyListingInput {
  /** Candidate pairs in listablePairs() order (quote index ASC, last_ts DESC). */
  pairs: readonly Pair[];
  /** The S7 batch: every token0/token1 of `pairs` that has a tokens row. */
  tokens: Map<string, Token>;
  /** rolling24h window stats keyed by pair address. */
  stats: Map<string, PairWindowStats>;
  ethUsd: number | null;
  /** updated_at stamp. */
  now: number;
  wnative: string;
  listedQuotes: ReadonlySet<string>;
  excludeStableBases: boolean;
  /** PriceService.isStablecoin — configured address OR known-stable symbol. */
  isStablecoin: (address: string) => Promise<boolean>;
  /** repos.tokens.get — the late re-check for bases missing from the batch. */
  getToken: (address: string) => Promise<Token | undefined | null>;
  /** Per-pair floor (dex.minListingLiquidityUsd). */
  minListingLiquidityUsd: number;
}

export async function legacyListingRows(input: LegacyListingInput): Promise<TokenListingRow[]> {
  const { pairs, tokens, stats, ethUsd, now, wnative, listedQuotes, excludeStableBases } = input;

  const byBase = new Map<
    string,
    {
      volume24hUsd: number;
      volume24hNative: number;
      txns24h: number;
      liquidityUsd: number;
      liquidityNative: number;
      lastTs: number;
      primaryPool: string;
      deepestLiq: number;
      priceChange24h: number | null;
      pairCount: number;
    }
  >();

  // EVENT-LOOP YIELDS (2026-09-22): with ~1M pairs post-spam-wave, this loop
  // runs for MINUTES. Its per-pair awaits resolve on the microtask queue, so
  // they never let timers or I/O run — on the indexer role that starved the
  // live poller into a permanent skip-ahead sawtooth (lag never reached the
  // ≤150 gate line, so gap replay could not open after the 09-22 sync). A
  // macrotask yield every 2,048 pairs lets the poller breathe at a cost of
  // ~500 setImmediate hops per refresh.
  let scanned = 0;
  for (const pair of pairs) {
    if ((++scanned & 0x7ff) === 0) await new Promise<void>((r) => setImmediate(r));
    if (!(await isListable(pair, wnative, listedQuotes, excludeStableBases, input.isStablecoin))) continue;

    const liquidityNative = wethLiquidityNative(pair, tokens, ethUsd, wnative);
    // wethLiquidityUsd() exactly as before: (reserve × 2) × rate, 0 without a rate.
    const liquidityUsd = ethUsd !== null ? liquidityNative * ethUsd : 0;
    if (liquidityUsd < input.minListingLiquidityUsd) continue;

    const pairStats = stats.get(pair.address);
    const base = baseToken(pair, wnative);
    const volNative = pairStats?.volumeNative ?? 0;
    const volUsd = ethUsd !== null ? volNative * ethUsd : (pairStats?.volumeUsd ?? 0);

    let priceChange24h: number | null = null;
    if (pairStats?.priceOpen && pairStats.priceClose && pairStats.priceOpen > 0) {
      priceChange24h = (pairStats.priceClose - pairStats.priceOpen) / pairStats.priceOpen;
    }

    const existing = byBase.get(base) ?? {
      volume24hUsd: 0,
      volume24hNative: 0,
      txns24h: 0,
      liquidityUsd: 0,
      liquidityNative: 0,
      lastTs: 0,
      primaryPool: pair.address,
      deepestLiq: -1,
      priceChange24h: null as number | null,
      pairCount: 0,
    };

    existing.volume24hUsd += volUsd;
    existing.volume24hNative += volNative;
    existing.txns24h += pairStats?.txCount ?? 0;
    existing.liquidityUsd += liquidityUsd;
    existing.liquidityNative += liquidityNative;
    existing.pairCount += 1;
    if (pair.lastTs > existing.lastTs) existing.lastTs = pair.lastTs;

    const liqRank = liquidityUsd;
    if (liqRank > existing.deepestLiq) {
      existing.deepestLiq = liqRank;
      existing.primaryPool = pair.address;
      existing.priceChange24h = priceChange24h;
    }

    byBase.set(base, existing);
  }

  const rows: TokenListingRow[] = [];
  let assembled = 0;
  for (const [address, agg] of byBase) {
    if ((++assembled & 0x7ff) === 0) await new Promise<void>((r) => setImmediate(r));
    if (!tokens.has(address) && !(await input.getToken(address))) continue;
    // NULL iff the USD sum is not > 0 (which also means a rate exists).
    const listed = agg.liquidityUsd > 0 && ethUsd !== null;
    rows.push({
      address,
      primaryPool: agg.primaryPool,
      volume24hUsd: agg.volume24hUsd,
      volume24hNative: agg.volume24hNative,
      txns24h: agg.txns24h,
      priceChange24h: agg.priceChange24h,
      liquidityUsd: listed ? agg.liquidityNative * ethUsd : null,
      liquidityNative: listed ? agg.liquidityNative : null,
      pairCount: agg.pairCount,
      lastTs: agg.lastTs,
      updatedAt: now,
    });
  }
  return rows;
}

/**
 * WETH TVL in native units = 2 × WETH reserve — no graph walk. 0 without a
 * rate, like the SQL CASE (and like the USD it is multiplied into).
 */
function wethLiquidityNative(
  pair: Pair,
  tokens: Map<string, { decimals: number }>,
  ethUsd: number | null,
  wnative: string,
): number {
  if (pair.token0 !== wnative && pair.token1 !== wnative) {
    // Non-WETH listed quotes: fall back to 0 here (rare); listing filter prefers WETH.
    return 0;
  }
  if (ethUsd === null) return 0;
  const weth = tokens.get(wnative);
  const decimals = weth?.decimals ?? 18;
  const wethReserve =
    pair.token0 === wnative
      ? rawToNumber(pair.reserve0, decimals)
      : rawToNumber(pair.reserve1, decimals);
  return wethReserve * 2;
}

async function isListable(
  pair: Pair,
  wnative: string,
  listedQuotes: ReadonlySet<string>,
  excludeStableBases: boolean,
  isStablecoin: (address: string) => Promise<boolean>,
): Promise<boolean> {
  if (listedQuotes.size > 0 && !listedQuotes.has(quoteToken(pair, wnative))) return false;
  if (excludeStableBases && (await isStablecoin(baseToken(pair, wnative)))) {
    return false;
  }
  return true;
}

function baseToken(pair: Pair, wnative: string): string {
  if (pair.token1 === wnative) return pair.token0;
  if (pair.token0 === wnative) return pair.token1;
  return pair.token0;
}

function quoteToken(pair: Pair, wnative: string): string {
  return baseToken(pair, wnative) === pair.token0 ? pair.token1 : pair.token0;
}
