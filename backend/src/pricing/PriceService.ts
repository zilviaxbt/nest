import type { IPairRepository, ITokenRepository } from "../interfaces";
import type { DexConfig, Pair, PairVersion, Token } from "../types";
import { rawToNumber } from "../utils";

/**
 * Concentrated-liquidity families price via sqrtPriceX96 (Q64.96), not the
 * reserve ratio. V4 shares v3's math exactly; its "reserves" are virtual
 * (derived from L and sqrtP by the SwapIndexer), so the ratio is *close* at
 * the current tick but sqrtPriceX96 is the truth — same reason as v3.
 */
function isConcentrated(version: PairVersion): boolean {
  return version === "v3" || version === "v4";
}

/**
 * Stablecoins whose ADDRESS on Robinhood Chain is documented by their issuer.
 * Only these, plus operator-configured STABLECOIN_ADDRESSES, may be the stable
 * side of the native/USD reference pool: anyone can deploy a token that calls
 * itself USDC, nobody can deploy one at these addresses.
 *  - USDG (Global Dollar, Paxos): 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168,
 *    listed for "Robinhood Mainnet" at docs.paxos.com/guides/stablecoin/usdg/mainnet.
 */
export const KNOWN_STABLECOIN_ADDRESSES: readonly string[] = ["0x5fc5360d0400a0fd4f2af552add042d716f1d168"];

/**
 * Stablecoins known by ADDRESS, lowercased: KNOWN_STABLECOIN_ADDRESSES plus the
 * operator's STABLECOIN_ADDRESSES (DexConfig.stablecoins). The stable side the
 * native/USD reference may use, and the only ERC-20s an NFT sale is valued in
 * (NftSaleNormalizer). A symbol never qualifies a token here.
 */
export function stablecoinsByAddress(configured: readonly string[]): Set<string> {
  return new Set([...KNOWN_STABLECOIN_ADDRESSES, ...configured.map((s) => s.toLowerCase())]);
}

/**
 * The v4 pools, by PoolId, that may be the native/USD reference. A v4 pool
 * cannot qualify by its origin: the allowlisted PoolManager's initialize() is
 * open to anyone, and a v4 pool's stored reserves are virtual, derived from
 * the liquidity and price on its latest Swap. One transaction can move an
 * empty WETH/USDG pool to any price, flash-add a one-tick position there and
 * swap a wei through it, leaving a stored depth far above the real market's
 * with no capital left behind. Every other v4 pool is ignored here; the
 * reference then falls back to the trusted V2/V3 pools.
 *  - 0xbac3aa3b…bde551: native ETH/USDG, hooks 0x06a889870c8f83640d6816319f72e2aa579b6080,
 *    created at block 41,259,014; the reference /api/stats was serving on 2026-10-07.
 */
export const KNOWN_NATIVE_USD_V4_POOLS: readonly string[] = [
  "0xbac3aa3b91584a53a579b3c999a56756e954e59247e497bad1d25a4334bde551",
];
const NATIVE_USD_V4_POOLS: ReadonlySet<string> = new Set(KNOWN_NATIVE_USD_V4_POOLS);

/**
 * Symbols we treat as ~$1 stablecoins for listings (isStablecoin) and to widen
 * the native/USD candidate query. A symbol alone never makes a pool the USD
 * reference; see KNOWN_STABLECOIN_ADDRESSES.
 * Exported so the SQL-side listing rebuild binds the SAME list the in-process
 * isStablecoin() decision uses (one source of truth, no drift).
 */
export const STABLE_SYMBOLS = new Set([
  "USDC",
  "USDT",
  "DAI",
  "USDBC",
  "USDE",
  "FDUSD",
  "TUSD",
  "USDD",
  "USDS",
  "PYUSD",
  "USDG",
  "GUSD",
  "USDX",
]);

/** How many intermediary hops to allow when routing a price to WETH. */
const MAX_HOPS = 2;
/** Short cache so an API listing does not re-walk the graph per token. */
const PRICE_TTL_MS = 4000;
/**
 * A reserve below this (human-readable) is treated as empty. Some pools are
 * seeded with literal dust (e.g. 1 wei = 1e-18) which yields an absurd reserve
 * ratio — and thus astronomically wrong prices/market caps. No real market
 * prices a token above ~$1e9/unit, so this can never exclude a genuine pool.
 */
const DUST_RESERVE = 1e-9;

/**
 * Hard ceiling on a plausible per-token price, denominated in native (WETH).
 * 1e6 WETH/token (~$2B at current prices) is four-plus orders of magnitude
 * above any real asset; prices beyond it are always pool artifacts — a V3 pool
 * initialized at a fantasy sqrtPriceX96, or a near-dust V2 reserve ratio. We
 * observed live "prices" of 8e44 USD from exactly these shapes, which valued a
 * junk airdrop at more money than has ever existed and wrecked every USD total
 * it touched. A route past the ceiling is skipped (a sane pool can still win);
 * the resulting null renders as "unpriced", which is the honest answer.
 */
const MAX_PLAUSIBLE_PRICE_NATIVE = 1e6;

/**
 * V3-only sanity: sqrtPriceX96 is state, not a market — anyone can initialize
 * a pool at any price with near-zero backing. If valuing the pool's own token
 * reserve at the claimed spot price exceeds its native-side depth by more than
 * this factor, the price is fiction (one-sided concentrated ranges legitimately
 * skew a few orders of magnitude; forty is not legitimate).
 */
const V3_PRICE_RESERVE_SLACK = 1e6;

/**
 * Hard cap on memoized token rows — oldest (insertion-order) evicted past this.
 *
 * Must stay ABOVE the indexed token count or the memo thrashes by construction:
 * at 50k against ~121k tokens, a full pass over the token set evicted entries
 * before they could ever be reused, so every caller paid a fresh single-row
 * SELECT. Each entry is two scalars, so headroom here is measured in megabytes.
 */
const TOKEN_MEMO_MAX = 400_000;

/**
 * Cap on recursion-memo entries (same FIFO idiom as the token memo). Entries
 * expire by TTL logically; the cap only bounds the Map's footprint.
 */
const REC_PRICE_MEMO_MAX = 400_000;

export interface SwapValuation {
  price: number | null;
  priceUsd: number | null;
  amountNative: number | null;
  amountUsd: number | null;
}

export interface Liquidity {
  native: number | null;
  usd: number | null;
}

/**
 * Valuation context for a swap valued long after it traded (V4SwapReconciler
 * refills). `ethUsd` is the native/USD rate in force at the trade (null = no
 * trustworthy historical rate: the swap is written unpriced in USD), and the
 * `pair` handed to valueSwap must carry the pool's reserves AT the trade.
 */
export interface HistoricalValuation {
  readonly ethUsd: number | null;
}

/**
 * Derives all pricing purely from on-chain reserves — no external price feeds.
 *
 *  - Token prices are quoted in the wrapped-native token (WETH), routing through
 *    intermediary tokens (e.g. VIRTUAL) when there is no direct WETH pair. The
 *    route with the deepest liquidity wins.
 *  - The native/USD rate is derived from the deepest stablecoin's own WETH-routed
 *    price, so even USD figures are sourced entirely from the chain.
 */
export class PriceService {
  private readonly wnative: string;
  private readonly stablecoins: Set<string>;
  /** Stable sides the native/USD reference may use: KNOWN_STABLECOIN_ADDRESSES ∪ configured. */
  private readonly referenceStables: Set<string>;
  /** V2/V3 factories a native/USD reference pool may come from (DexConfig.trustedFactories). */
  private readonly trustedFactories: Set<string>;
  private readonly minLiquidityNative: number;

  private cachedNativeUsd: number | null = null;
  private cachedNativeUsdAt = 0;
  /** Pool the last native/USD computation elected (null when none qualified). */
  private cachedReferencePool: string | null = null;
  private readonly nativeUsdTtlMs = 15000;

  private readonly priceMemo = new Map<string, { value: number | null; at: number }>();

  /**
   * Memo for priceNativeRec, keyed `token:hopsLeft` (same TTL as priceMemo).
   *
   * Without it the router re-priced every intermediary on every branch: a token
   * with 128 pairs recursed into up to 127 sub-tokens, each fanning its own
   * listByToken — ~129 pair queries and ~16k materialized rows PER TOKEN per
   * 4s window. Under ingestion (valueSwap prices both sides of every non-WETH
   * swap) that pinned the indexer's main thread at ~100% and the DEX live tail
   * stalled into a permanent skip-ahead loop (2026-08-22).
   *
   * SOUNDNESS — the cached value depends on the caller's `visited` set, so a
   * naive (token, hops) key can reintroduce exactly the cycles `visited`
   * exists to prevent: X memoized via its X/B pool, then served while pricing
   * B itself, values B through B's own pool (adversarial review demonstrated a
   * 100,000x error this way). Two rules make the memo safe:
   *   1. Each entry records `deps` — the tokens on its winning route. A hit is
   *      served only when deps ∩ visited = ∅; otherwise the walk recomputes
   *      under the caller's real exclusions. Direct-WETH routes have empty
   *      deps and are reusable everywhere — the common hub case.
   *   2. Nulls are never cached here (a null is "every route failed under MY
   *      exclusions" — there is no route whose deps could vouch for it).
   * Depth stays in the key so a shallow answer never masquerades as full.
   * Residual imprecision: a hit may reflect a route set narrowed by a
   * different context, so WHICH sane route wins can differ for up to 4s —
   * the same variance the top-level priceMemo already has across callers.
   */
  private readonly recPriceMemo = new Map<
    string,
    { value: number; deps: readonly string[]; at: number }
  >();

  /** In-flight native-USD recompute, shared so TTL expiry cannot stampede. */
  private nativeUsdInflight: Promise<number | null> | null = null;

  /**
   * Memoized token metadata (decimals + symbol-derived stable flag). An ERC-20's
   * decimals and symbol are immutable once the token row is indexed, so entries
   * never expire — only the size cap bounds memory. This sits under both the
   * indexer's valueSwap and nearly every hot API endpoint (buildPairDTO →
   * pairLiquidity), which previously paid a token SELECT per decimals() call.
   *
   * Two things must never go through this map:
   *  - Unknown tokens: a repo miss is NOT cached, or a token indexed later would
   *    be stuck with the 18-decimals fallback forever.
   *  - Mutable state (prices, reserves): those keep their own short-TTL caches.
   */
  private readonly tokenMemo = new Map<string, { decimals: number; stable: boolean }>();

  constructor(
    private readonly pairs: IPairRepository,
    private readonly tokens: ITokenRepository,
    dex: DexConfig,
  ) {
    this.wnative = dex.wrappedNative.toLowerCase();
    this.stablecoins = new Set(dex.stablecoins.map((s) => s.toLowerCase()));
    this.referenceStables = stablecoinsByAddress(dex.stablecoins);
    this.trustedFactories = new Set(dex.trustedFactories.map((f) => f.toLowerCase()));
    this.minLiquidityNative = dex.minLiquidityNative;
  }

  /**
   * Seed the token memo from rows a caller has ALREADY batch-loaded.
   *
   * Callers that filter a large pair set (listablePairs, TokenListingService)
   * otherwise fall through to `tokenMeta`'s one-row-per-token SELECT, which is
   * ~88k sequential round trips on this dataset and was the whole of the 49s
   * cold /api/pairs rebuild. This is metadata a caller usually holds already.
   *
   * Only rows that EXIST are seeded. A token absent from `tokens` is
   * deliberately not memoized (see tokenMeta) — caching that negative would
   * pin it as "unknown" past the point where the indexer discovers it.
   */
  public primeTokens(rows: Iterable<Token>): void {
    for (const token of rows) {
      if (!token?.address || this.tokenMemo.has(token.address)) continue;
      const sym = token.symbol?.toUpperCase();
      this.tokenMemo.set(token.address, {
        decimals: token.decimals,
        stable: sym ? STABLE_SYMBOLS.has(sym) : false,
      });
    }
    this.evictTokenMemo();
  }

  /** FIFO trim to TOKEN_MEMO_MAX. */
  private evictTokenMemo(): void {
    while (this.tokenMemo.size > TOKEN_MEMO_MAX) {
      const oldest = this.tokenMemo.keys().next().value;
      if (oldest === undefined) break;
      this.tokenMemo.delete(oldest);
    }
  }

  /** Immutable metadata for an indexed token, memoized forever; miss = not indexed. */
  private async tokenMeta(address: string): Promise<{ decimals: number; stable: boolean } | undefined> {
    const hit = this.tokenMemo.get(address);
    if (hit) return hit;

    const token = await this.tokens.get(address);
    if (!token) return undefined; // not indexed yet — deliberately not cached

    const sym = token.symbol?.toUpperCase();
    const meta = { decimals: token.decimals, stable: sym ? STABLE_SYMBOLS.has(sym) : false };
    this.tokenMemo.set(address, meta);
    this.evictTokenMemo();
    return meta;
  }

  private async decimals(address: string): Promise<number> {
    return (await this.tokenMeta(address))?.decimals ?? 18;
  }

  private async isStable(address: string): Promise<boolean> {
    if (this.stablecoins.has(address)) return true;
    return (await this.tokenMeta(address))?.stable ?? false;
  }

  /** Public: is this token a stablecoin (by configured address or known symbol)? */
  public async isStablecoin(address: string): Promise<boolean> {
    return this.isStable(address.toLowerCase());
  }

  private async reserveOf(pair: Pair, token: string): Promise<number> {
    if (pair.token0 === token) return rawToNumber(pair.reserve0, await this.decimals(token));
    if (pair.token1 === token) return rawToNumber(pair.reserve1, await this.decimals(token));
    return 0;
  }

  private otherSide(pair: Pair, token: string): string {
    return pair.token0 === token ? pair.token1 : pair.token0;
  }

  /**
   * Human spot price of `token` denominated in the pair's other token, for a V3
   * pool. Uniswap V3 encodes price in `sqrtPriceX96`:
   *   price(token1 per token0, raw) = (sqrtPriceX96 / 2^96)^2
   * which we adjust for token decimals to get a human-readable ratio.
   */
  private async v3TokenInOther(pair: Pair, token: string): Promise<number | null> {
    if (!pair.sqrtPriceX96) return null;
    const sqrt = Number(BigInt(pair.sqrtPriceX96)) / 2 ** 96;
    if (!Number.isFinite(sqrt) || sqrt <= 0) return null;
    const dec0 = await this.decimals(pair.token0);
    const dec1 = await this.decimals(pair.token1);
    // token1 (human) per 1 token0 (human).
    const token1PerToken0 = sqrt * sqrt * 10 ** (dec0 - dec1);
    if (!Number.isFinite(token1PerToken0) || token1PerToken0 <= 0) return null;
    return token === pair.token0 ? token1PerToken0 : 1 / token1PerToken0;
  }

  /**
   * Spot price of a token in native (WETH), via the deepest route (max MAX_HOPS
   * intermediaries). Memoized briefly to keep API listings fast.
   */
  public async tokenPriceNative(token: string): Promise<number | null> {
    const t = token.toLowerCase();
    if (t === this.wnative) return 1;

    const cached = this.priceMemo.get(t);
    const now = Date.now();
    if (cached && now - cached.at < PRICE_TTL_MS) return cached.value;

    const { value } = await this.priceNativeRec(t, MAX_HOPS, new Set([t]));
    this.priceMemo.set(t, { value, at: now });
    return value;
  }

  /**
   * Recursive router: price `token` in native by trying each of its pairs. If the
   * other side is not WETH, recurse to price that side (fewer hops), multiplying
   * through. The route backed by the deepest native-equivalent liquidity wins.
   */
  private async priceNativeRec(
    token: string,
    hopsLeft: number,
    visited: Set<string>,
  ): Promise<{ value: number | null; deps: readonly string[] }> {
    const memoKey = `${token}:${hopsLeft}`;
    const hit = this.recPriceMemo.get(memoKey);
    if (hit && Date.now() - hit.at < PRICE_TTL_MS && !hit.deps.some((d) => visited.has(d))) {
      return { value: hit.value, deps: hit.deps };
    }

    let best: number | null = null;
    let bestDepth = -1;
    let bestDeps: readonly string[] = [];

    for (const pair of await this.pairs.listByToken(token)) {
      const other = this.otherSide(pair, token);
      if (visited.has(other)) continue;

      const tokenReserve = await this.reserveOf(pair, token);
      const otherReserve = await this.reserveOf(pair, other);
      // Skip dust/empty pools: a near-zero reserve on either side makes the
      // reserve ratio (and therefore the price) meaningless.
      if (tokenReserve < DUST_RESERVE || otherReserve < DUST_RESERVE) continue;

      let otherPriceNative: number | null;
      let otherDeps: readonly string[];
      if (other === this.wnative) {
        otherPriceNative = 1;
        otherDeps = [];
      } else if (hopsLeft > 0) {
        const sub = await this.priceNativeRec(other, hopsLeft - 1, new Set(visited).add(other));
        otherPriceNative = sub.value;
        otherDeps = [other, ...sub.deps];
      } else {
        otherPriceNative = null;
        otherDeps = [];
      }
      if (otherPriceNative === null) continue;

      const depthNative = otherReserve * otherPriceNative; // liquidity depth, in WETH
      // Ignore dust/empty pools: a pool holding a negligible reserve (e.g. 1 wei)
      // produces a garbage price and thus an absurd market cap.
      if (depthNative < this.minLiquidityNative) continue;

      // Price of `token` denominated in `other`:
      //  - V3/V4: derived from sqrtPriceX96 (concentrated liquidity — the
      //    reserve ratio is NOT the spot price; v4 shares v3's Q64.96 math).
      //  - V2: the constant-product reserve ratio.
      const tokenInOther = isConcentrated(pair.version)
        ? await this.v3TokenInOther(pair, token)
        : otherReserve / tokenReserve;
      if (tokenInOther === null || !Number.isFinite(tokenInOther) || tokenInOther <= 0) continue;

      const price = tokenInOther * otherPriceNative;
      // Artifact guards — see the constants' doc comments. Skip the route, not
      // the token: a healthier pool later in the list can still price it.
      if (price > MAX_PLAUSIBLE_PRICE_NATIVE) continue;
      if (isConcentrated(pair.version) && tokenReserve * price > depthNative * V3_PRICE_RESERVE_SLACK) {
        continue;
      }
      if (depthNative > bestDepth) {
        bestDepth = depthNative;
        best = price;
        bestDeps = otherDeps;
      }
    }

    // Nulls stay UNcached here by design (rule 2 in the memo doc above —
    // considered again during the 2026-08-31 storm and rejected again: a
    // null is context-dependent on `visited`, and serving it across contexts
    // is the demonstrated 100,000x-error class). The DB-side cost of the
    // re-walks is carried by PgPairRepository's listByToken TTL cache
    // instead, which is context-free and therefore sound.
    if (best !== null) {
      this.recPriceMemo.set(memoKey, { value: best, deps: bestDeps, at: Date.now() });
      while (this.recPriceMemo.size > REC_PRICE_MEMO_MAX) {
        const oldest = this.recPriceMemo.keys().next().value;
        if (oldest === undefined) break;
        this.recPriceMemo.delete(oldest);
      }
    }
    return { value: best, deps: bestDeps };
  }

  /** Native (WETH) price in USD, from the deepest WETH/stable pool reserves. */
  public async getNativeUsd(): Promise<number | null> {
    const now = Date.now();
    if (this.cachedNativeUsd !== null && now - this.cachedNativeUsdAt < this.nativeUsdTtlMs) {
      return this.cachedNativeUsd;
    }
    // Single-flight: on TTL expiry, concurrent callers share one recompute
    // instead of each launching its own WETH↔stable walk.
    this.nativeUsdInflight ??= this.computeNativeUsd().finally(() => {
      this.nativeUsdInflight = null;
    });
    return this.nativeUsdInflight;
  }

  private async computeNativeUsd(): Promise<number | null> {
    const now = Date.now();
    // Reject scam "USDC" pools that invent absurd ETH/USD (we've seen ~$635M/ETH).
    const MIN_ETH_USD = 50;
    const MAX_ETH_USD = 50_000;
    const MIN_DEPTH_NATIVE = Math.max(this.minLiquidityNative, 0.05);
    // Liveness: the reference pool must have traded recently. The old
    // recent-128 candidate cap enforced this by accident; without it, the
    // first deploy of the stable-anchored query elected a pool claiming 99k
    // WETH that had been dead for a month and moved nativeUsd 23% (2424 →
    // 1857) — deep, in-band, and wrong. Depth measures conviction only when
    // arbitrage is actively holding the price; a pool nobody trades has
    // neither. The real reference trades many times a minute, so a day is
    // generous; if NOTHING qualifies the honest answer is null, not a corpse.
    const MAX_REFERENCE_AGE_SEC = 86_400;
    const nowSec = Math.floor(now / 1000);

    // Direct WETH↔stable reserve ratios only. Never walk the full token graph —
    // auto-detecting every "USDC"/"USDG" symbol and pricing each was freezing Nest.
    // Anchored on the stable side: listByToken(wnative) matched ~93% of the
    // pairs table, which planned as a parallel seq scan + disk sort (~880ms,
    // 65MB spill) every 15s — and its LIMIT 128 by last_ts meant the deepest
    // WETH/stable pool only stayed eligible while it kept trading recently.
    // The stable-anchored query is a handful of index probes and has no LIMIT
    // cliff. The symbols only widen what it fetches: a candidate is judged by
    // isReferenceCandidate, which a symbol cannot satisfy.
    let best: { ethUsd: number; depth: number; pool: string } | null = null;
    const candidates = await this.pairs.listStableCounterparties(
      this.wnative,
      [...STABLE_SYMBOLS],
      [...this.referenceStables],
    );
    for (const pair of candidates) {
      if (nowSec - pair.lastTs > MAX_REFERENCE_AGE_SEC) continue;
      if (!this.isReferenceCandidate(pair)) continue;
      const stable = this.otherSide(pair, this.wnative);

      const wethReserve = await this.reserveOf(pair, this.wnative);
      const stableReserve = await this.reserveOf(pair, stable);
      if (wethReserve < MIN_DEPTH_NATIVE || stableReserve < DUST_RESERVE) continue;

      let ethUsd: number | null = null;
      if (isConcentrated(pair.version)) {
        const stablePerWeth = await this.v3TokenInOther(pair, this.wnative);
        if (stablePerWeth !== null) ethUsd = stablePerWeth;
      } else {
        ethUsd = stableReserve / wethReserve;
      }
      if (ethUsd === null || !Number.isFinite(ethUsd) || ethUsd < MIN_ETH_USD || ethUsd > MAX_ETH_USD) {
        continue;
      }
      if (!best || wethReserve > best.depth) best = { ethUsd, depth: wethReserve, pool: pair.address };
    }

    this.cachedNativeUsd = best?.ethUsd ?? null;
    this.cachedReferencePool = best?.pool.toLowerCase() ?? null;
    this.cachedNativeUsdAt = now;
    return this.cachedNativeUsd;
  }

  /**
   * May this pool be the native/USD reference? Its stable side must be a
   * stablecoin known by ADDRESS (KNOWN_STABLECOIN_ADDRESSES or configured), and
   * the pool must have a trusted origin: a V2/V3 pool from a trusted factory,
   * or a v4 pool listed by PoolId in KNOWN_NATIVE_USD_V4_POOLS. Without both,
   * one counterfeit pool or one token named "USDC" could set the site-wide
   * rate anywhere inside the plausibility band.
   */
  private isReferenceCandidate(pair: Pair): boolean {
    if (!this.referenceStables.has(this.otherSide(pair, this.wnative))) return false;
    // A v4 row's factory column holds its hooks address, which anyone picks.
    if (pair.version === "v4") return NATIVE_USD_V4_POOLS.has(pair.poolId?.toLowerCase() ?? "");
    return this.trustedFactories.has(pair.factory);
  }

  /**
   * The WETH/stable pool getNativeUsd() currently derives the rate from (null
   * when none qualifies). Its stored swaps' native-ratio price is WETH per
   * stable, so 1/price is the native/USD rate at each of its trades — the
   * chain-derived history HistoricalNativeUsd reads.
   */
  public async nativeUsdReferencePool(): Promise<string | null> {
    await this.getNativeUsd();
    return this.cachedReferencePool;
  }

  public async tokenPriceUsd(token: string): Promise<number | null> {
    const native = await this.tokenPriceNative(token);
    const ethUsd = await this.getNativeUsd();
    if (native === null || ethUsd === null) return null;
    return native * ethUsd;
  }

  /**
   * Spot price of `token` in native using ONLY this pool (no graph walk).
   * Used by the screener so `/listed-tokens` stays a few DB reads, not O(tokens×pairs).
   */
  public async spotPriceNativeFromPair(pair: Pair, token: string): Promise<number | null> {
    const t = token.toLowerCase();
    if (t !== pair.token0 && t !== pair.token1) return null;
    if (t === this.wnative) return 1;

    const other = this.otherSide(pair, t);
    const tokenReserve = await this.reserveOf(pair, t);
    const otherReserve = await this.reserveOf(pair, other);
    if (tokenReserve < DUST_RESERVE || otherReserve < DUST_RESERVE) return null;

    const tokenInOther = isConcentrated(pair.version)
      ? await this.v3TokenInOther(pair, t)
      : otherReserve / tokenReserve;
    if (tokenInOther === null || !Number.isFinite(tokenInOther) || tokenInOther <= 0) return null;

    if (other === this.wnative) {
      if (otherReserve < this.minLiquidityNative) return null;
      return tokenInOther;
    }

    const otherNative = await this.tokenPriceNative(other);
    if (otherNative === null) return null;
    if (otherReserve * otherNative < this.minLiquidityNative) return null;
    return tokenInOther * otherNative;
  }

  public async spotPriceUsdFromPair(pair: Pair, token: string): Promise<number | null> {
    const native = await this.spotPriceNativeFromPair(pair, token);
    const ethUsd = await this.getNativeUsd();
    if (native === null || ethUsd === null) return null;
    return native * ethUsd;
  }

  /** Total liquidity of a pair, valuing each side in native then USD. */
  public async pairLiquidity(pair: Pair): Promise<Liquidity> {
    const ethUsd = await this.getNativeUsd();
    const r0 = rawToNumber(pair.reserve0, await this.decimals(pair.token0));
    const r1 = rawToNumber(pair.reserve1, await this.decimals(pair.token1));

    // Fast path for WETH pairs: 2 × WETH reserve (avoids graph walk on the base).
    if (pair.token0 === this.wnative || pair.token1 === this.wnative) {
      const wethReserve = pair.token0 === this.wnative ? r0 : r1;
      const native = wethReserve * 2;
      return {
        native,
        usd: ethUsd !== null ? native * ethUsd : null,
      };
    }

    // One-hop via this pool only (no recursive graph walk). Token pages and
    // pair DTOs call this per pool; full routing here used to time them out.
    const price0 = await this.spotPriceNativeFromPair(pair, pair.token0);
    const price1 = await this.spotPriceNativeFromPair(pair, pair.token1);

    let native: number | null = null;
    if (price0 !== null && price1 !== null) native = r0 * price0 + r1 * price1;
    else if (price0 !== null) native = r0 * price0 * 2;
    else if (price1 !== null) native = r1 * price1 * 2;

    return {
      native,
      usd: native !== null && ethUsd !== null ? native * ethUsd : null,
    };
  }

  /**
   * Sanity-check a swap's execution price of `token` (in the other side's units)
   * against the pool's current reserve ratio. Real trades stay within a generous
   * band; dust/rounding artifacts (off by 100x–10000x) are rejected. Returns true
   * when the ratio can't be established (nothing to check against).
   *
   * The `pair` row may arrive via PairService's ~5s cache with reserves from a
   * previous batch flush — fine here: FACTOR=50 is a 50x band, and no real pool
   * moves anywhere near that in 5 seconds. The check targets 100x+ artifacts.
   */
  private async priceNearReserveRatio(pair: Pair, quoteToken: string, price: number): Promise<boolean> {
    const FACTOR = 50;
    const tokenAddr = this.otherSide(pair, quoteToken);
    const quoteReserve = await this.reserveOf(pair, quoteToken);
    const tokenReserve = await this.reserveOf(pair, tokenAddr);
    if (quoteReserve < DUST_RESERVE || tokenReserve < DUST_RESERVE) return true;
    const refPrice = quoteReserve / tokenReserve; // quote per token, from reserves
    if (!Number.isFinite(refPrice) || refPrice <= 0 || !Number.isFinite(price) || price <= 0) {
      return true;
    }
    const ratio = price / refPrice;
    return ratio <= FACTOR && ratio >= 1 / FACTOR;
  }

  /**
   * Value a swap: execution price of the non-native token and traded volume.
   * Without `at` it is valued NOW (current rate, `pair` as currently stored) —
   * the live tail, where now is the trade. With `at` (a refill of an old
   * swap) nothing current may leak in: the rate is `at.ethUsd`, the dust check
   * runs against the trade-time reserves the caller put on `pair`, and a
   * non-native pair gets no native/USD amount, because routing it would walk
   * today's pool graph.
   */
  public async valueSwap(
    pair: Pair,
    amount0In: string,
    amount1In: string,
    amount0Out: string,
    amount1Out: string,
    at?: HistoricalValuation,
  ): Promise<SwapValuation> {
    const ethUsd = at ? at.ethUsd : await this.getNativeUsd();
    const wethIsToken0 = pair.token0 === this.wnative;
    const wethIsToken1 = pair.token1 === this.wnative;

    if (wethIsToken0 || wethIsToken1) {
      const wethDec = await this.decimals(this.wnative);
      const tokenAddr = wethIsToken0 ? pair.token1 : pair.token0;
      const tokenDec = await this.decimals(tokenAddr);

      const wethRaw = wethIsToken0 ? sum(amount0In, amount0Out) : sum(amount1In, amount1Out);
      const tokenRaw = wethIsToken0 ? sum(amount1In, amount1Out) : sum(amount0In, amount0Out);

      const wethAdj = rawToNumber(wethRaw, wethDec);
      const tokenAdj = rawToNumber(tokenRaw, tokenDec);

      let price = tokenAdj > 0 ? wethAdj / tokenAdj : null;
      // Reject dust/rounding trades whose execution price is wildly off the
      // pool's reserve ratio (e.g. 1e-6 WETH swaps). They otherwise poison the
      // OHLC candles and the 24h open/close used for % change.
      if (price !== null && !await this.priceNearReserveRatio(pair, this.wnative, price)) {
        price = null;
      }
      return {
        price,
        priceUsd: price !== null && ethUsd !== null ? price * ethUsd : null,
        amountNative: wethAdj,
        amountUsd: ethUsd !== null ? wethAdj * ethUsd : null,
      };
    }

    // Non-native pair: value via the other side's native price when available.
    const t0Adj = rawToNumber(sum(amount0In, amount0Out), await this.decimals(pair.token0));
    const t1Adj = rawToNumber(sum(amount1In, amount1Out), await this.decimals(pair.token1));
    // "price" here is token0 priced in token1 (execution ratio): how much
    // token1 one token0 fetched — token1 volume over token0 volume, matching
    // the WETH branch above (quote volume / base volume). It was inverted
    // (t0Adj / t1Adj = token1 priced in token0), which flipped every non-WETH
    // pair's candles/price direction.
    const price = t0Adj > 0 ? t1Adj / t0Adj : null;
    if (at) return { price, priceUsd: null, amountNative: null, amountUsd: null };

    const price1Native = await this.tokenPriceNative(pair.token1);
    const price0Native = await this.tokenPriceNative(pair.token0);
    let amountNative: number | null = null;
    if (price1Native !== null) amountNative = t1Adj * price1Native;
    else if (price0Native !== null) amountNative = t0Adj * price0Native;

    return {
      price,
      priceUsd: null,
      amountNative,
      amountUsd: amountNative !== null && ethUsd !== null ? amountNative * ethUsd : null,
    };
  }
}

/** Sum two non-negative integer decimal strings, returning a decimal string. */
function sum(a: string, b: string): string {
  try {
    return (BigInt(a) + BigInt(b)).toString();
  } catch {
    return "0";
  }
}
