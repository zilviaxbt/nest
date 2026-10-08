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

/** A native/USD reading serves callers for this long (wall time), as the one cached rate did. */
const NATIVE_USD_TTL_MS = 15_000;

/**
 * ...and only to a caller whose clock is within this many seconds of the clock
 * the reading was judged at. A catch-up covers ~340 s of chain time per wall
 * second (3,400 blk/s), so the wall-time TTL alone would let one reading stand
 * for about 85 minutes of trades.
 */
const NATIVE_USD_CLOCK_SLACK_SEC = 60;

/**
 * Readings kept side by side. One indexer process values the live tail, gap
 * replays from days ago and wall-clock jobs at the same time; a single slot
 * would be recomputed on every switch between them.
 */
const NATIVE_USD_READINGS_MAX = 8;

/**
 * Liveness: the reference pool must have traded within this many seconds
 * before the clock. The old recent-128 candidate cap enforced this by
 * accident; without it, the first deploy of the stable-anchored query elected
 * a pool claiming 99k WETH that had been dead for a month and moved nativeUsd
 * 23% (2424 → 1857) — deep, in-band, and wrong. Depth measures conviction only
 * when arbitrage is actively holding the price; a pool nobody trades has
 * neither. The real reference trades many times a minute, so a day is
 * generous; if NOTHING qualifies the honest answer is null, not a corpse.
 */
const MAX_REFERENCE_AGE_SEC = 86_400;

/**
 * ...and no more than this many seconds after it. The reference state is the
 * pool after its latest stored trade; a state that far in a trade's future
 * (a gap replay of an old range) is not the rate that trade executed at, so
 * valueSwap leaves the figures that need a rate to its caller, who completes
 * them at the trade's own rate (DeferredRate). The bound is the deepest
 * qualifying candidate's: a shallower pool fresh at the trade does not stand
 * in for it (computeNativeUsd). HistoricalNativeUsd allows the same 900 s.
 * The same bound decides whether a pool row is still the pool the trade met
 * (valueStableQuoted, stateMetTrade).
 */
const MAX_REFERENCE_LEAD_SEC = 900;

/** Is `atTs` a usable trade time (finite and positive)? See clockOf. */
function isTradeTime(atTs?: number): atTs is number {
  return atTs !== undefined && Number.isFinite(atTs) && atTs > 0;
}

/**
 * The clock a native/USD reading is judged at, in unix seconds: the trade's
 * block time when one is given, else the wall clock. A missing or
 * non-positive time (a fixture or a node that answered 0) falls back to the
 * wall clock, which is the behaviour before trade-time judging existed.
 */
function clockOf(atTs?: number): number {
  return isTradeTime(atTs) ? Math.floor(atTs) : Math.floor(Date.now() / 1000);
}

/** One native/USD computation, judged at one clock. */
interface NativeUsdReading {
  readonly ethUsd: number | null;
  /** The pool the rate came from, lowercased; null when no pool qualified. */
  readonly pool: string | null;
  /**
   * A trusted candidate's stored state lay more than MAX_REFERENCE_LEAD_SEC
   * past the clock. Stored state only moves forward, so a null reading with
   * this set (a gap replay of an old range: no candidate was fresh, or the
   * deepest lay ahead of a shallower fresh one; see computeNativeUsd) stays
   * null at that clock and is kept like a value. A null without it (every
   * candidate too old) ends with the reference's next stored trade; see
   * nativeUsdAt.
   */
  readonly ahead: boolean;
}

/** A kept native/USD reading (see PriceService.nativeUsdReadings). */
interface KeptNativeUsdReading {
  readonly clock: number;
  /** Judged at the wall clock: no trade time was given. */
  readonly wall: boolean;
  readonly at: number;
  readonly reading: Promise<NativeUsdReading>;
  /** The reading once it has settled; until then it is shared as pending. */
  settled?: NativeUsdReading;
}

/**
 * May the kept reading `k` answer a caller at `clock` (one within the TTL and
 * the clock slack)? A pending reading, a rate and a null whose reference lies
 * ahead all may. A null whose reference is merely too old serves only a
 * wall-clock caller in the same second: the trade that ends it is the
 * reference's next one, and the ingestion path valuing trades at that clock is
 * the one that stores it, so its next window must read again. After a
 * skip-ahead past a day, keeping it for the TTL left ~15 s of the tail (the
 * whole 400-block warmup) without USD.
 */
function servesClock(k: KeptNativeUsdReading, clock: number, wall: boolean): boolean {
  const r = k.settled;
  if (!r || r.ethUsd !== null || r.ahead) return true;
  return wall && k.wall && clock === k.clock;
}

export interface SwapValuation {
  price: number | null;
  priceUsd: number | null;
  amountNative: number | null;
  amountUsd: number | null;
  /** Set only when the figures that need a rate are left to the caller (see DeferredRate). */
  rateDeferred?: DeferredRate;
}

/**
 * Why a valuation left the figures that need a native/USD rate unset for its
 * caller: the reference's stored state lay more than MAX_REFERENCE_LEAD_SEC
 * after the trade (a gap replay of an old range), so no reading is the rate
 * the trade executed at. The caller completes it with valuationAtRate, at the
 * trade's own rate (SwapIndexer at flush, from HistoricalNativeUsd over the
 * stored reference trades and the flush's own). Live trades and catch-ups
 * never carry one.
 *  - "native": a WETH pool. amountUsd is amountNative at the rate. priceUsd
 *    is price at the rate only when `priceUsd` is true: the price was checked
 *    against the pool as the trade met it (stateMetTrade).
 *  - "stable": a pool quoted in a stablecoin known by address. Its USD needs
 *    no rate (valueStableQuoted); amountNative is amountUsd over the rate.
 */
export type DeferredRate =
  | { readonly kind: "native"; readonly priceUsd: boolean }
  | { readonly kind: "stable" };

/**
 * A valuation whose rate was deferred (SwapValuation.rateDeferred), completed
 * at `ethUsd`, the native/USD rate in force at the trade; null leaves the
 * figures that need a rate unpriced. Each figure is valueSwap's own product,
 * with its operands in its order, so a swap completed here at a rate stores
 * exactly what valueSwap stores for it when that rate is the live one. The
 * result carries no rateDeferred; a valuation without one comes back as it was.
 */
export function valuationAtRate(v: SwapValuation, ethUsd: number | null): SwapValuation {
  const { price, priceUsd, amountNative, amountUsd } = v;
  const deferred = v.rateDeferred;
  if (!deferred || ethUsd === null) return { price, priceUsd, amountNative, amountUsd };
  if (deferred.kind === "native") {
    return {
      price,
      priceUsd: deferred.priceUsd && price !== null ? price * ethUsd : null,
      amountNative,
      amountUsd: amountNative !== null ? amountNative * ethUsd : null,
    };
  }
  return {
    price,
    priceUsd,
    amountNative: ethUsd > 0 && amountUsd !== null ? amountUsd / ethUsd : null,
    amountUsd,
  };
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
 *  - The native/USD rate is derived from the deepest trusted WETH/stable pool,
 *    so even USD figures are sourced entirely from the chain.
 *  - A stablecoin known by ADDRESS is worth exactly 1/rate in native and is
 *    never routed, and a swap against one is valued from its leg.
 */
export class PriceService {
  private readonly wnative: string;
  private readonly stablecoins: Set<string>;
  /** Stable sides the native/USD reference may use: KNOWN_STABLECOIN_ADDRESSES ∪ configured. */
  private readonly referenceStables: Set<string>;
  /** V2/V3 factories a native/USD reference pool may come from (DexConfig.trustedFactories). */
  private readonly trustedFactories: Set<string>;
  private readonly minLiquidityNative: number;

  /**
   * Native/USD readings, oldest first. Each was judged at one clock (see
   * clockOf) and serves a caller while it is younger than NATIVE_USD_TTL_MS
   * and the caller's clock is within NATIVE_USD_CLOCK_SLACK_SEC of its own.
   * A pending reading is shared the same way, so concurrent callers at one
   * clock run a single computation. A null reading whose reference lies ahead
   * of its clock is kept like any other: every replayed swap would otherwise
   * pay its own computation. One whose reference is merely too old is not
   * served to a later window of trades (servesClock).
   */
  private readonly nativeUsdReadings: KeptNativeUsdReading[] = [];

  /**
   * The trusted reference candidates the stable-anchored query last found,
   * rediscovered every NATIVE_USD_TTL_MS. A reading between rediscoveries
   * re-reads only these rows, by address: a catch-up passes the clock slack
   * several times a wall second, and the candidate query costs tens of
   * milliseconds on the full pairs table.
   */
  private referenceDiscovery: { readonly at: number; readonly pools: Promise<Pair[]> } | null = null;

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
    if (this.referenceStables.has(t)) return this.stablePriceNative();

    const cached = this.priceMemo.get(t);
    const now = Date.now();
    if (cached && now - cached.at < PRICE_TTL_MS) return cached.value;

    const { value } = await this.priceNativeRec(t, MAX_HOPS, new Set([t]));
    this.priceMemo.set(t, { value, at: now });
    return value;
  }

  /**
   * The native price of a stablecoin known by ADDRESS: exactly 1 / native-USD
   * (it is worth $1, and the USD reference is itself ETH/stable), or null
   * without a rate. Its own pools are never walked. USDG alone has ~218k of
   * them, and the deepest-route rule elected fake-deep junk among them: in one
   * hour of 2026-10-06 the walked native price of USDG took 125 values from
   * 0.000368 to 53.45 WETH against a true ~0.000389. A token that only CALLS
   * itself a stablecoin gets none of this and is walked like any other.
   * Judged at the wall clock: the walk's memos are shared by every caller, so
   * one trade's block time must not decide another caller's answer.
   */
  private async stablePriceNative(): Promise<number | null> {
    const ethUsd = await this.getNativeUsd();
    return ethUsd !== null && ethUsd > 0 ? 1 / ethUsd : null;
  }

  /**
   * Recursive router: price `token` in native by trying each of its pairs. If the
   * other side is not WETH, recurse to price that side (fewer hops), multiplying
   * through. The route backed by the deepest native-equivalent liquidity wins.
   * A stablecoin known by address ends a route the way WETH does, at any depth:
   * it is priced by stablePriceNative, never recursed into.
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
      } else if (this.referenceStables.has(other)) {
        // No route through the stable's own pools, so nothing for a cached
        // hit to collide with: empty deps, as for a direct WETH pool.
        otherPriceNative = await this.stablePriceNative();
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

  /**
   * Native (WETH) price in USD, from the deepest trusted WETH/stable pool.
   *
   * `atTs` is the trade's block time (unix s) when a swap is being valued. The
   * reference pool's freshness is then judged against the trade, not the wall
   * clock: a catch-up running days behind still finds the reference its own
   * flushes keep current (on 09-15..09-19 the wall-clock rule found none and
   * 14.5M swaps were stored without USD), and a gap replay of an old range
   * finds none instead of today's rate, nor a shallower pool's last price when
   * the deepest lies ahead (computeNativeUsd). Omitted, as the API omits it,
   * the clock is the wall clock and nothing changes.
   */
  public async getNativeUsd(atTs?: number): Promise<number | null> {
    return (await this.nativeUsdAt(clockOf(atTs), !isTradeTime(atTs))).ethUsd;
  }

  /**
   * The reading for `clock`: a kept one that may answer it, else a new
   * computation, kept for the callers after this one. `wall` says the clock
   * is the wall clock rather than a trade's block time (see servesClock).
   */
  private nativeUsdAt(clock: number, wall: boolean): Promise<NativeUsdReading> {
    const now = Date.now();
    const kept = this.nativeUsdReadings;
    // Newest first, dropping the expired on the way.
    for (let i = kept.length - 1; i >= 0; i--) {
      const k = kept[i];
      if (now - k.at >= NATIVE_USD_TTL_MS) kept.splice(i, 1);
      else if (Math.abs(clock - k.clock) <= NATIVE_USD_CLOCK_SLACK_SEC && servesClock(k, clock, wall)) {
        return k.reading;
      }
    }
    const entry: KeptNativeUsdReading = { clock, wall, at: now, reading: this.computeNativeUsd(clock) };
    kept.push(entry);
    if (kept.length > NATIVE_USD_READINGS_MAX) kept.shift();
    const drop = () => {
      const i = kept.indexOf(entry);
      if (i >= 0) kept.splice(i, 1);
    };
    // Registered before any caller awaits the reading, so this runs first.
    entry.reading.then(
      (reading) => {
        entry.settled = reading;
        // A trade-time null that only aged out can serve nobody (servesClock).
        if (!wall && reading.ethUsd === null && !reading.ahead) drop();
      },
      // A failed computation is not kept: the next caller retries rather than
      // being served the rejection for the rest of the TTL.
      drop,
    );
    return entry.reading;
  }

  /**
   * The reading at `clock`, over `candidates` when the caller has read them
   * (else referencePools()). The reference is the deepest trusted candidate
   * that meets the depth floor and the plausibility band and last traded no
   * more than a day before the clock. When that one's stored state lies more
   * than MAX_REFERENCE_LEAD_SEC past the clock (a gap replay of an old range),
   * the reading is null, though a shallower candidate is fresh there: that
   * pool's state is the one its last trade left, which can be hours old or pushed
   * anywhere in the band and left (in the week to 2026-10-08 the box's three
   * thinnest trusted WETH/USDG pools each went more than an hour without a
   * trade 40 to 51 times), and the rate the trade met is the reference's at
   * its time (DeferredRate). A candidate lying ahead that the depth or band
   * rule rejects counts for nothing here, as at the wall clock.
   */
  private async computeNativeUsd(clock: number, candidates?: readonly Pair[]): Promise<NativeUsdReading> {
    // Reject scam "USDC" pools that invent absurd ETH/USD (we've seen ~$635M/ETH).
    const MIN_ETH_USD = 50;
    const MAX_ETH_USD = 50_000;
    const MIN_DEPTH_NATIVE = Math.max(this.minLiquidityNative, 0.05);

    let best: { ethUsd: number; depth: number; pool: string } | null = null;
    let ahead = false;
    /** WETH depth of the deepest qualifying candidate lying ahead of the clock (0: none). */
    let aheadDepth = 0;
    for (const pair of candidates ?? (await this.referencePools())) {
      // Freshness, both ways, against the clock (see the two constants).
      if (clock - pair.lastTs > MAX_REFERENCE_AGE_SEC) continue;
      const liesAhead = pair.lastTs - clock > MAX_REFERENCE_LEAD_SEC;
      if (liesAhead) ahead = true;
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
      if (liesAhead) aheadDepth = Math.max(aheadDepth, wethReserve);
      else if (!best || wethReserve > best.depth) best = { ethUsd, depth: wethReserve, pool: pair.address };
    }
    // The reference lies ahead: no shallower pool's state is the trade's rate.
    if (best && aheadDepth > best.depth) best = null;
    return { ethUsd: best?.ethUsd ?? null, pool: best?.pool.toLowerCase() ?? null, ahead };
  }

  /**
   * The trusted reference candidates, each with its current stored state.
   *
   * Direct WETH↔stable reserve ratios only. Never walk the full token graph —
   * auto-detecting every "USDC"/"USDG" symbol and pricing each was freezing Nest.
   * Anchored on the stable side: listByToken(wnative) matched ~93% of the
   * pairs table, which planned as a parallel seq scan + disk sort (~880ms,
   * 65MB spill) every 15s — and its LIMIT 128 by last_ts meant the deepest
   * WETH/stable pool only stayed eligible while it kept trading recently.
   * The stable-anchored query is a handful of index probes and has no LIMIT
   * cliff. The symbols only widen what it fetches: a candidate is judged by
   * isReferenceCandidate, which a symbol cannot satisfy.
   *
   * That query runs at most once per NATIVE_USD_TTL_MS, the cadence the one
   * cached rate gave it. A reading in between re-reads the trusted pools it
   * found by address: what qualifies them (tokens, factory, PoolId) does not
   * change between trades, only their reserves, price and last trade time.
   */
  private async referencePools(): Promise<Pair[]> {
    const now = Date.now();
    const found = this.referenceDiscovery;
    if (found && now - found.at < NATIVE_USD_TTL_MS) {
      const pools = await found.pools;
      if (pools.length === 0) return pools;
      const current = await this.pairs.getMany(pools.map((p) => p.address));
      return pools.flatMap((p) => current.get(p.address) ?? []);
    }
    const pools = this.pairs
      .listStableCounterparties(this.wnative, [...STABLE_SYMBOLS], [...this.referenceStables])
      .then((candidates) => candidates.filter((p) => this.isReferenceCandidate(p)));
    const discovery = { at: now, pools };
    this.referenceDiscovery = discovery;
    pools.catch(() => {
      if (this.referenceDiscovery === discovery) this.referenceDiscovery = null;
    });
    return pools;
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
   *
   * Judged at the wall clock. `atTs`, the newest trade time the caller wants
   * rates for, is only a fallback for when the wall clock finds none: in a
   * catch-up more than a day behind, the pool that is the reference at that
   * time (its stored trades there are the catch-up's). It is never the first
   * judge, because a refill of a days-old swap lies more than 900 s behind the
   * reference's latest trade and would find no pool at all.
   *
   * When neither finds one and a trusted candidate's stored state lies more
   * than 900 s after `atTs`, no reference has traded in the day before the
   * wall clock, yet `atTs` is older than the store's latest reference trade:
   * a gap replay or a refill drained while the whole store is more than a
   * day behind the wall clock (a frozen or resyncing node, the live tail at
   * its head), as the replays of 09-15..09-22 and 09-25..09-30 were. The
   * reference is then the pool the wall clock would name were the store
   * current, judged at the newest stored state among the candidates
   * (referencePoolAtStoredHead).
   */
  public async nativeUsdReferencePool(atTs?: number): Promise<string | null> {
    const pool = (await this.nativeUsdAt(clockOf(), true)).pool;
    if (pool !== null || !isTradeTime(atTs)) return pool;
    const atTrade = await this.nativeUsdAt(clockOf(atTs), false);
    if (atTrade.pool !== null || !atTrade.ahead) return atTrade.pool;
    return this.referencePoolAtStoredHead();
  }

  /**
   * The reference judged at the newest last_ts among the trusted candidates,
   * the time the store itself has reached, by the depth, band and one-day
   * liveness rules the wall clock applies: a deep pool that stopped trading
   * more than a day before the store's newest reference trade is not named.
   * One read of the candidates serves both the clock and the judging, so a
   * flush that stores a newer reference trade in between cannot leave the
   * newest candidate more than 900 s ahead of the clock it set.
   */
  private async referencePoolAtStoredHead(): Promise<string | null> {
    const candidates = (await this.referencePools()).filter((p) => this.isReferenceCandidate(p));
    if (candidates.length === 0) return null;
    const head = candidates.reduce((newest, p) => Math.max(newest, p.lastTs), candidates[0].lastTs);
    return (await this.computeNativeUsd(head, candidates)).pool;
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
   *
   * A stablecoin known by address facing a token other than WETH is worth
   * 1 / native-USD, as in the walk. Read as this pool's ratio times the other
   * token's walked price, it took that token's deepest route, which can be
   * junk: in review, a pool of 25,000 USDG against 10,000 X had $2.5B of
   * liquidity once X had a fake-deep route, and a pool where USDG is token0,
   * whose base is USDG, priced it at $100,000. Facing WETH it keeps this
   * pool's own ratio, which no walk enters.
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

    if (this.referenceStables.has(t)) {
      // The floor reads the stable's own reserve at that price, which is what
      // the other side's floor reads too, so both sides pass it or neither does.
      const stableNative = await this.stablePriceNative();
      if (stableNative === null || tokenReserve * stableNative < this.minLiquidityNative) return null;
      return stableNative;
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
   * A v4 swap brings the pool as that swap left it instead (SwapIndexer), since
   * the cached v4 row never expires, and so does a v3 swap on a pool without
   * WETH, since a v3 row's balances are read at the chain head; a replayed v3
   * swap on a WETH pool is checked against that state too (valueSwap). A gap
   * replay is handed today's row; the stable-quoted branch then stores no
   * price rather than check one against it (valueStableQuoted), and a WETH
   * pool's replayed price gets no USD from it (stateMetTrade).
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
   * Without `at` it is valued at the pool the caller passes (as stored, or as
   * the swap left it: every v4 swap, and a v3 swap on a pool without WETH),
   * at the rate whose reference is fresh at `tradeTs`, the trade's block time
   * (see getNativeUsd; omitted, the wall clock). A stable-quoted price is
   * checked only against a pool state from no more than 900 s after
   * `tradeTs` (valueStableQuoted). With `at` (a
   * refill of an old swap) nothing current may leak in: the rate is
   * `at.ethUsd`, the dust check runs against the trade-time reserves the
   * caller put on `pair`, and a non-native pair gets no routed native/USD
   * amount, because routing it would walk today's pool graph. A stablecoin
   * leg needs no routing, so a stable-quoted pair is valued from it on both
   * paths (valueStableQuoted).
   *
   * Without `at`, a trade whose reference state lies more than 900 s in its
   * future (a gap replay of an old range) has no current rate. Its WETH-pool
   * or stable-quoted valuation then carries `rateDeferred`, and the figures
   * that need a rate stay null for the caller to complete at the trade's own
   * rate (valuationAtRate). Such a WETH-pool price is checked against
   * `tradeState`, the pool as the swap left it, when the caller has it while
   * `pair` is the stored row (a v3 swap); everywhere else `tradeState` is unused.
   */
  public async valueSwap(
    pair: Pair,
    amount0In: string,
    amount1In: string,
    amount0Out: string,
    amount1Out: string,
    at?: HistoricalValuation,
    tradeTs?: number,
    tradeState?: Pair,
  ): Promise<SwapValuation> {
    let ethUsd: number | null;
    let deferredAt: number | undefined;
    if (at) {
      ethUsd = at.ethUsd;
    } else {
      const reading = await this.nativeUsdAt(clockOf(tradeTs), !isTradeTime(tradeTs));
      ethUsd = reading.ethUsd;
      if (ethUsd === null && reading.ahead && isTradeTime(tradeTs)) deferredAt = tradeTs;
    }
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
      // A replayed swap that reported its own post-swap state is checked
      // against that, not against the row: a replayed pool's row is today's,
      // and a v3 row's reserves are token balances read at the chain head.
      // The live tail's v3 WETH swaps keep the row's check.
      const basis = deferredAt !== undefined && tradeState ? tradeState : pair;
      // Reject dust/rounding trades whose execution price is wildly off the
      // pool's reserve ratio (e.g. 1e-6 WETH swaps). They otherwise poison the
      // OHLC candles and the 24h open/close used for % change.
      if (price !== null && !await this.priceNearReserveRatio(basis, this.wnative, price)) {
        price = null;
      }
      const valuation: SwapValuation = {
        price,
        priceUsd: price !== null && ethUsd !== null ? price * ethUsd : null,
        amountNative: wethAdj,
        amountUsd: ethUsd !== null ? wethAdj * ethUsd : null,
      };
      if (deferredAt !== undefined) {
        valuation.rateDeferred = {
          kind: "native",
          priceUsd: price !== null && (basis === tradeState || stateMetTrade(basis, deferredAt)),
        };
      }
      return valuation;
    }

    // Non-native pair quoted in a stablecoin known by address: valued from its leg.
    if (this.referenceStables.has(pair.token1) || this.referenceStables.has(pair.token0)) {
      return this.valueStableQuoted(
        pair,
        amount0In,
        amount1In,
        amount0Out,
        amount1Out,
        ethUsd,
        tradeTs,
        deferredAt !== undefined,
      );
    }

    // Any other non-native pair: value via the other side's native price when available.
    const t0Adj = rawToNumber(sum(amount0In, amount0Out), await this.decimals(pair.token0));
    const t1Adj = rawToNumber(sum(amount1In, amount1Out), await this.decimals(pair.token1));
    // "price" here is token0 priced in token1 (execution ratio): how much
    // token1 one token0 fetched — token1 volume over token0 volume, matching
    // the WETH branch above (quote volume / base volume). It was inverted
    // (t0Adj / t1Adj = token1 priced in token0), which flipped every non-WETH
    // pair's candles/price direction.
    const price = t0Adj > 0 ? t1Adj / t0Adj : null;
    if (at) return { price, priceUsd: null, amountNative: null, amountUsd: null };
    // The walk prices a stablecoin at the WALL-clock rate (stablePriceNative).
    // In a catch-up more than a day behind that rate is missing while the
    // trade's own is not: the walk then skips every route through a
    // stablecoin, its next-deepest route can be junk, and the trade's rate
    // would store that junk as USD (with no rate at all, none was stored).
    // Such a swap gets no native or USD amount, as a refill of this pair does.
    if (ethUsd !== null && (await this.getNativeUsd()) === null) {
      return { price, priceUsd: null, amountNative: null, amountUsd: null };
    }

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

  /**
   * A non-native swap with a stablecoin known by ADDRESS on either side
   * (KNOWN_STABLECOIN_ADDRESSES or STABLECOIN_ADDRESSES, never a symbol) is
   * valued from that leg. Routing the stable through the pool graph instead
   * stored 91% of USDG-as-token1 swaps more than 10x high (one 13.68-USDG buy
   * at $16.9B, 2026-10-06).
   *  - A leg is a side's NET movement, what the trader moved. V3 and v4
   *    amounts move each token one way only; a v2 swap can send a token in
   *    and take it out in the same call (a flash round trip), and summing the
   *    two counts the borrowed amount as traded: a sale of 4,000 X for
   *    10,000 USDG that round-trips another 245,000 through the pair read as
   *    $500,000 at 50x the price, inside the band, and Top Traders realized
   *    $490,000 of PnL on it.
   *  - amountUsd is the stable leg at $1 a unit. It needs no native/USD rate,
   *    so these pools keep their USD through a catch-up that has none.
   *  - amountNative is that leg over `ethUsd` (the live rate, or the trade's
   *    own on a refill); null without one. A gap replay of an old range has
   *    no current rate (`deferRate`): its amountNative is left to the caller,
   *    who divides the leg by the trade's own rate (valuationAtRate).
   *  - priceUsd is stable per base, and only where the stable is token1:
   *    every reader of price_usd takes a non-native pool's base to be token0
   *    (SwapIndexer.baseIsToken0, the trader seed, the alerts). Where the
   *    stable is token0 it IS that base, so the pool stays without priceUsd
   *    until the orientation rule itself changes. With a stable on both
   *    sides, token1 quotes. A zero leg on either side prices nothing. The
   *    price must pass the 50x reserve-ratio band the WETH branch applies,
   *    and nothing more: no depth or fee floor, as for a WETH pool.
   *  - The band is judged only against the pool as the trade met it. A pool
   *    row stored more than MAX_REFERENCE_LEAD_SEC after `tradeTs` is not
   *    that pool (a gap replay is handed today's row), so the swap gets no
   *    priceUsd, as a refill without trade-time reserves gets none. Judged
   *    against today's row, a replayed print was kept or dropped by how far
   *    the token had moved since: an honest one dropped after a move of more
   *    than 50x, a dust print far off its own pool kept when today's matched.
   *    A v3 or v4 swap brings its own post-swap state, stamped with its time
   *    (SwapIndexer). This rule cannot date a v3 row: its reserves are token
   *    balances read at the chain head, at discovery and by V3StateRefresher,
   *    under a last_ts that follows its swaps.
   *  - price is the token1-per-token0 ratio, of these same net legs.
   * A stable whose token row is not indexed yet has no decimals to read its
   * leg with (the 18 fallback would misstate 6-decimal USDG by 10^12), so the
   * swap stays unpriced, as NftSaleNormalizer leaves such a sale.
   */
  private async valueStableQuoted(
    pair: Pair,
    amount0In: string,
    amount1In: string,
    amount0Out: string,
    amount1Out: string,
    ethUsd: number | null,
    tradeTs?: number,
    deferRate = false,
  ): Promise<SwapValuation> {
    const t0Adj = rawToNumber(net(amount0In, amount0Out), await this.decimals(pair.token0));
    const t1Adj = rawToNumber(net(amount1In, amount1Out), await this.decimals(pair.token1));
    const price = t0Adj > 0 ? t1Adj / t0Adj : null;
    const quoteIsToken1 = this.referenceStables.has(pair.token1);
    const stable = quoteIsToken1 ? pair.token1 : pair.token0;
    if (!(await this.tokenMeta(stable))) return { price, priceUsd: null, amountNative: null, amountUsd: null };

    const stableAdj = quoteIsToken1 ? t1Adj : t0Adj;
    const baseAdj = quoteIsToken1 ? t0Adj : t1Adj;
    let priceUsd = quoteIsToken1 && baseAdj > 0 && stableAdj > 0 ? stableAdj / baseAdj : null;
    const rowTooNew = isTradeTime(tradeTs) && pair.lastTs - tradeTs > MAX_REFERENCE_LEAD_SEC;
    if (priceUsd !== null && rowTooNew) priceUsd = null;
    if (priceUsd !== null && !(await this.priceNearReserveRatio(pair, stable, priceUsd))) priceUsd = null;
    const valuation: SwapValuation = {
      price,
      priceUsd,
      amountNative: ethUsd !== null && ethUsd > 0 ? stableAdj / ethUsd : null,
      amountUsd: stableAdj,
    };
    if (deferRate) valuation.rateDeferred = { kind: "stable" };
    return valuation;
  }
}

/**
 * Is `state`, the pool a WETH-pool swap's price was checked against, the pool
 * as a trade at `tradeTs` met it? A stored row is when it is from no more than
 * MAX_REFERENCE_LEAD_SEC after the trade, the rule a stable-quoted price
 * follows, and a v4 swap's own post-swap state carries the trade's time. A v3
 * row never is: its reserves are token balances read at the chain head, under
 * a last_ts that follows its swaps (valueStableQuoted). A v2 row a gap replay
 * first stores holds the head's reserves under the window's time and passes;
 * that is the same gap the stable-quoted branch has.
 */
function stateMetTrade(state: Pair, tradeTs: number): boolean {
  return state.version !== "v3" && state.lastTs - tradeTs <= MAX_REFERENCE_LEAD_SEC;
}

/** Sum two non-negative integer decimal strings, returning a decimal string. */
function sum(a: string, b: string): string {
  try {
    return (BigInt(a) + BigInt(b)).toString();
  } catch {
    return "0";
  }
}

/** |in − out| of two non-negative integer decimal strings: a side's net movement. */
function net(amountIn: string, amountOut: string): string {
  try {
    const d = BigInt(amountIn) - BigInt(amountOut);
    return (d < 0n ? -d : d).toString();
  } catch {
    return "0";
  }
}
