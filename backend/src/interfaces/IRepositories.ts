import type {
  Candle,
  Launch,
  LaunchOutcome,
  Pair,
  PairVersion,
  Swap,
  Token,
  TraderLeaderboardRow,
  TraderPnlRow,
} from "../types";

/**
 * DEX product persistence contract.
 *
 * Every repository here (including `meta`) is **async** so the same consumers
 * run against either SQLite (via {@link createSqliteDexAdapter}) or Postgres
 * (via {@link createPgDexRepositories}), selected by `DEX_DB_BACKEND`.
 *
 * `meta` used to stay synchronous and SQLite-backed while the data tables moved
 * to Postgres — a durability inversion: the swap data commits with
 * `synchronous_commit=off`, so a crash could persist a SQLite watermark whose
 * Postgres data vanished, and nothing ever replayed those blocks. It now rides
 * the same store as the data (Postgres `dex_meta` on the postgres backend,
 * following the explorer's async-meta shape), so a lost WAL suffix always takes
 * the watermark down WITH the data — recovery replays instead of skipping.
 */

/** Persistence for tokens. */
export interface ITokenRepository {
  upsert(token: Token): Promise<void>;
  get(address: string): Promise<Token | undefined>;
  getMany(addresses: string[]): Promise<Map<string, Token>>;
  /**
   * The newest `limit` tokens by first_seen_block, which is the block of the
   * sighting event, not the time of resolution: a row first resolved by gap
   * replay or a backfill carries a historical block and sits outside any
   * bounded window of this read.
   */
  list(limit?: number): Promise<Token[]>;
  /**
   * Up to `limit` tokens whose address sorts after `afterAddress`, in address
   * order. A keyset walk over the primary key: it reaches every row, which no
   * first_seen_block-ordered read with a limit does.
   */
  listAfter(afterAddress: string, limit: number): Promise<Token[]>;
  count(): Promise<number>;
  search(query: string, limit: number): Promise<Token[]>;
  /** Tokens whose on-chain logo has not been checked yet. */
  listUncheckedLogos(limit: number): Promise<Token[]>;
  /**
   * Tokens with no logo after on-chain check (logo_url = ''). When
   * `checkedBefore` (epoch seconds) is given, rows whose DexScreener attempt
   * is newer than it are excluded — the persistent negative cache that stops
   * every restart from re-grinding the same definitive misses.
   */
  listEmptyLogos(limit: number, checkedBefore?: number): Promise<Token[]>;
  /**
   * Same eligibility as `listEmptyLogos` but ordered by the token's best 24h
   * pair volume DESC instead of newest-first — the sweep's priority lane, so
   * the tokens people actually see stop queuing behind hundreds of thousands
   * of never-traded mints (2026-08-22: 89 of the top-100 volume pairs had
   * never even been checked because WETH-era tokens sat LAST in the
   * newest-first order). Only tokens with a pair_stats_24h row qualify.
   */
  listEmptyLogosByVolume(limit: number, checkedBefore?: number): Promise<Token[]>;
  /**
   * Of `addresses`, the ones still worth a DexScreener attempt: no stored
   * logo AND not negative-cached fresher than `checkedBefore`. The on-demand
   * enrich path filters through this so API traffic can't re-grind
   * definitive misses.
   */
  filterLogoEligible(addresses: string[], checkedBefore?: number): Promise<string[]>;
  /** Tokens without a resolved logo URL (NULL or ''). */
  listWithoutLogo(limit: number): Promise<Token[]>;
  /** Store a resolved logo URL, or "" when none exists on-chain. */
  updateLogo(address: string, logoUrl: string): Promise<void>;
  /** Stamp a DexScreener attempt (hit or definitive miss) at `checkedAt` epoch seconds. */
  markLogoChecked(addresses: string[], checkedAt: number): Promise<void>;
}

/** Persistence for pairs. */
export interface IPairRepository {
  /** Insert a pair; on conflict only a missing fee tier or PoolId is filled, and only when the identity matches. */
  upsert(pair: Pair): Promise<void>;
  /**
   * Set the factory of a stored V2 pair that has none (factory = ''), when its
   * tokens are `token0`/`token1`; true when a row changed. The one identity
   * change the pair store takes: PairService calls it only with a trusted
   * factory's own PairCreated for that pool.
   */
  fillMissingFactory(address: string, token0: string, token1: string, factory: string): Promise<boolean>;
  get(address: string): Promise<Pair | undefined>;
  /** Batch point-get — one query, keyed by (lowercased) address. */
  getMany(addresses: string[]): Promise<Map<string, Pair>>;
  updateReserves(
    address: string,
    reserve0: string,
    reserve1: string,
    block: number,
    ts: number,
  ): Promise<void>;
  /** Refresh full V3 state (spot price + token balances) atomically. */
  updateV3State(
    address: string,
    sqrtPriceX96: string,
    reserve0: string,
    reserve1: string,
    block: number,
    ts: number,
  ): Promise<void>;
  /** Update only a V3 pool's spot price (cheap, applied per swap). */
  updateSqrtPrice(address: string, sqrtPriceX96: string, block: number, ts: number): Promise<void>;
  list(limit?: number): Promise<Pair[]>;
  /**
   * The `limit` pairs of one version with the newest activity (last_ts),
   * newest first: the pools V3StateRefresher re-reads. No index serves this
   * order, so it is one sequential scan with a top-N sort. On production on
   * 2026-10-07 that planned cheaper than the newest-created read it replaced,
   * and it is meant for the refresher's cadence, not for request paths.
   */
  listRecentlyActive(version: PairVersion, limit: number): Promise<Pair[]>;
  /**
   * The `limit` pairs of one version quoted in `quote` with the largest stored
   * reserve of `quote`, deepest first, compared as numbers: the other pools
   * V3StateRefresher re-reads, so that a deep pool which has stopped trading,
   * or whose last swap came through gap replay, cannot keep balances it no
   * longer holds. Like listRecentlyActive, one sequential scan with a top-N
   * sort, for the refresher's cadence and not for request paths.
   */
  listDeepestByQuote(version: PairVersion, quote: string, limit: number): Promise<Pair[]>;
  /** All pairs that include the given token address (capped; for pricing). */
  listByToken(token: string): Promise<Pair[]>;
  /** Optional: pairs-by-token cache counters (PG only; absent on stores without the cache). */
  listByTokenCacheStats?(reset?: boolean): { hits: number; misses: number; expired: number; evictions: number; size: number; joined?: number };
  /** All pairs quoted in the given asset (uncapped; for screener listings). */
  listByQuote(token: string, limit?: number): Promise<Pair[]>;
  /**
   * Pairs of `token` whose counterparty is a stablecoin — matched by upper-cased
   * symbol or configured address. Anchored on the small stable side so the query
   * never scans the token's full pair set: listByToken(wnative) matches ~93% of
   * the pairs table and plans as a parallel seq scan. Used for the native/USD
   * reference rate.
   */
  listStableCounterparties(token: string, stableSymbols: string[], stableAddresses: string[]): Promise<Pair[]>;
  count(): Promise<number>;
}

/** Aggregated per-pair stats over a rolling time window. */
export interface PairWindowStats {
  pair: string;
  volumeUsd: number;
  volumeNative: number;
  txCount: number;
  priceOpen: number | null;
  priceClose: number | null;
}

/** One ranked trader for a pair (from the persistent per-pair rollup). */
export interface TraderStatsRow {
  trader: string;
  buyVolumeUsd: number;
  sellVolumeUsd: number;
  buyCount: number;
  sellCount: number;
  netNative: number;
  firstTs: number;
  lastTs: number;
}

/** A compact swap row from the permanent archive (survives raw-swap pruning). */
export interface ArchivedSwap {
  txHash: string;
  logIndex: number;
  pair: string;
  trader: string;
  /** "buy" | "sell" from the base token's perspective. */
  side: string;
  amountUsd: number | null;
  amountNative: number | null;
  priceUsd: number | null;
  ts: number;
  block: number;
}

/** One stored execution price of a pool (ISwapRepository.priceTrail), with its chain position. */
export interface PriceTrailRow {
  ts: number;
  price: number;
  block: number;
  logIndex: number;
}

/** Persistence for swaps + derived queries (candles, recent trades, stats). */
export interface ISwapRepository {
  insert(swap: Swap): Promise<void>;
  /**
   * Insert a batch, returning the ids of the rows that were GENUINELY new
   * (the PK dedupes re-ingested rows). Callers that derive additive rollups
   * from a batch (SwapIndexer) must feed the rollups only these — a swap that
   * already existed has, by construction, already been rolled up, and folding
   * it in again would double-count its volume. That is what makes gap replay
   * safe to run through the exact same pipeline as live ingestion.
   */
  insertMany(swaps: Swap[]): Promise<string[]>;
  /** Most recent swaps for a pair. */
  recentByPair(pair: string, limit: number): Promise<Swap[]>;
  /** Most recent swaps across all pairs. */
  recent(limit: number, sinceTs?: number, minUsd?: number): Promise<Swap[]>;
  /** Most recent swaps involving a wallet as sender or recipient. */
  recentByWallet(wallet: string, limit: number): Promise<Swap[]>;
  /**
   * All swaps with block in the inclusive [fromBlock, toBlock] window, ordered
   * block ASC, log_index ASC (the alerts evaluator's stream tail — bounded by
   * ALERTS_BATCH_BLOCKS, served by idx_swaps_block).
   */
  listByBlockRange(fromBlock: number, toBlock: number): Promise<Swap[]>;
  /**
   * One pool's native-ratio execution prices (`swaps.price`) around a time
   * span — the raw material of a historical native/USD rate
   * (HistoricalNativeUsd). Returns the `before` latest rows with ts in
   * [lookbackFromTs, fromTs), then at most `limit` rows with ts in
   * [fromTs, toTs], ascending by (ts, block, log_index). Only rows with
   * price > 0 and amount_native >= minNative qualify. Both legs are bounded
   * ranges on idx_swaps_pair_ts. Each row carries its chain position, so a
   * caller can merge trades it has not stored yet in the same order and
   * without counting one twice (HistoricalNativeUsd.ratesAt).
   */
  priceTrail(
    pair: string,
    span: { readonly lookbackFromTs: number; readonly fromTs: number; readonly toTs: number },
    opts: { readonly minNative: number; readonly before: number; readonly limit: number },
  ): Promise<PriceTrailRow[]>;
  /**
   * OHLC candles for a pair at an interval (seconds), within [from,to],
   * derived from retained raw swaps. Strictly USD-denominated: swaps without a
   * USD valuation are excluded entirely (price AND volume) rather than
   * substituted with native-ratio values, so a USD-pricing outage yields an
   * honestly missing bucket instead of a candle whose low/high mix units.
   * Each bucket also carries the chain position of the swaps that set its
   * open/close, so a rebuild seeds the candles table's out-of-order guards.
   */
  candles(
    pair: string,
    intervalSec: number,
    from: number,
    to: number,
  ): Promise<
    Array<
      Candle & {
        openBlock: number;
        openLogIndex: number;
        closeBlock: number;
        closeLogIndex: number;
      }
    >
  >;
  /** Rolling-window stats per pair since a given timestamp. */
  windowStats(sinceTs: number): Promise<Map<string, PairWindowStats>>;
  count(): Promise<number>;
  /** Delete swaps older than `ts` (unix seconds). Returns rows removed. */
  pruneOlderThan(ts: number): Promise<number>;
  /** Delete up to `limit` swaps older than `ts` in one bounded transaction. */
  pruneOlderThanChunk(ts: number, limit: number): Promise<number>;
  /** Distinct pair addresses that have at least one swap. */
  distinctPairs(): Promise<string[]>;
  /**
   * Raw swap legs (plus ts + price) for buy/sell + multi-window rollups in a time
   * window. `ts`/`price`/`priceUsd` let callers bucket into sub-windows (5m/1h/6h/24h)
   * and derive per-window price change without a second query.
   */
  activityRows(
    pair: string,
    sinceTs: number,
  ): Promise<
    Array<{
      ts: number;
      amount0In: string;
      amount1In: string;
      amount0Out: string;
      amount1Out: string;
      amountUsd: number | null;
      amountNative: number | null;
      price: number | null;
      priceUsd: number | null;
      sender: string;
      recipient: string;
    }>
  >;
  /**
   * DexScreener-shaped multi-window stats for one pair, aggregated in SQL. `cutoffs`
   * are window start timestamps (longest last); `baseIsToken0` sets buy orientation.
   */
  pairWindowStats(
    pair: string,
    cutoffs: readonly [number, number, number, number],
    baseIsToken0: boolean,
  ): Promise<{
    lastTs: number;
    windows: Array<{
      volumeUsd: number;
      volumeNative: number;
      txns: number;
      buys: number;
      sells: number;
      buyVolumeUsd: number;
      sellVolumeUsd: number;
      makers: number;
      openPrice: number | null;
      closePrice: number | null;
    }>;
  }>;
  /** Single-window buy/sell activity for a pair (DISTINCT buyers/sellers), in SQL. */
  pairActivityStats(
    pair: string,
    sinceTs: number,
    baseIsToken0: boolean,
  ): Promise<{
    buys: number;
    sells: number;
    buyVolumeUsd: number;
    sellVolumeUsd: number;
    buyers: number;
    sellers: number;
  }>;
  /** Min/max swap timestamps in the table. */
  swapTimeBounds(): Promise<{ minTs: number; maxTs: number } | null>;
  /**
   * Aggregate swaps into hourly buckets (for one-time backfill). Each bucket
   * carries the chain position of the swap that set priceOpen/priceClose (null
   * when that swap had no price), seeding pair_hourly's out-of-order guards.
   */
  hourlyBuckets(
    from: number,
    to: number,
  ): Promise<
    Array<{
      pair: string;
      hour: number;
      volumeUsd: number;
      volumeNative: number;
      txCount: number;
      priceOpen: number | null;
      priceClose: number | null;
      openBlock: number | null;
      openLogIndex: number | null;
      closeBlock: number | null;
      closeLogIndex: number | null;
    }>
  >;
}

/** Persistence for launchpad launches. */
export interface ILaunchRepository {
  /** Insert or update a launch (idempotent by token address). */
  upsert(launch: Launch): Promise<void>;
  /**
   * Insert a launch ONLY when no row exists for the token (ON CONFLICT DO
   * NOTHING). The synthesized (pair-discovery) path uses this so it can never
   * overwrite a richer row written from a real TokenLaunched event — that
   * event path keeps using {@link upsert}, which wins on conflict.
   */
  insertIfAbsent(launch: Launch): Promise<void>;
  get(token: string): Promise<Launch | undefined>;
  /** Most recent launches, newest first. */
  list(limit: number): Promise<Launch[]>;
  count(): Promise<number>;
  /**
   * Launches attributed to any of `factories` (lowercased) with ts >= sinceTs.
   * Powers the per-pad status counters; an empty factory list returns 0.
   */
  countByFactorySince(factories: readonly string[], sinceTs: number): Promise<number>;
  /** Recent launches by block time (newest first) — detection-receipt stats. */
  listSince(sinceTs: number, limit: number): Promise<Launch[]>;
  /** One deployer's launches, newest first (idx_launches_deployer). */
  listByDeployer(deployer: string, limit: number): Promise<Launch[]>;
  /**
   * Launches with fromBlock <= block <= toBlock in chain order (block ASC) —
   * the alerts evaluator's launch-stream window read (idx_launches_block).
   */
  listByBlockRange(fromBlock: number, toBlock: number): Promise<Launch[]>;
  /**
   * LaunchImageJob queue: launches whose token has no logo and whose creation
   * calldata has not been scanned (image_scan_ts IS NULL), newest first.
   * Launches without a full creation tx hash are left out until one is known.
   */
  listImageScanQueue(limit: number): Promise<Launch[]>;
  /**
   * Stamp a launch's calldata scan (verdict is final — calldata is
   * immutable). Stamped rows leave the listImageScanQueue forever.
   */
  markImageScanned(token: string, ts: number): Promise<void>;
}

/**
 * Per-launch outcomes for the deployer safety score (see LaunchOutcome and
 * services/deployerScore.ts). Written by LaunchOutcomeJob only.
 */
export interface ILaunchOutcomeRepository {
  upsertMany(rows: LaunchOutcome[]): Promise<void>;
  /** Point-reads for a page of tokens (lowercased), keyed by token. */
  getMany(tokens: string[]): Promise<Map<string, LaunchOutcome>>;
  /** Newest launches with NO outcome row yet — fresh tokens score fastest. */
  listMissing(limit: number): Promise<Launch[]>;
  /**
   * Outcomes due a refresh: active and young rows older than an hour (young
   * must graduate promptly), settled (inactive/collapsed) older than seven days.
   */
  listRefreshDue(nowSec: number, limit: number): Promise<LaunchOutcome[]>;
  /**
   * JUDGED outcome counts per deployer over the given (lowercased) addresses —
   * young rows count toward nothing (an hours-old sibling launch must never
   * vouch for its deployer), so active+inactive+collapsed === launches.
   */
  summaryByDeployers(deployers: string[]): Promise<
    Array<{
      deployer: string;
      launches: number;
      active: number;
      inactive: number;
      collapsed: number;
    }>
  >;
  /**
   * Per deployer, from the launches table itself: `raw` = launches ever made;
   * `judgeable` = old enough to judge (past the maturity window) or already
   * collapsed. Coverage claims compare scored history against `judgeable`, so
   * they never depend on how far the outcome backfill has walked.
   */
  historyPopulationByDeployers(
    deployers: string[],
    nowSec: number,
  ): Promise<Map<string, { raw: number; judgeable: number }>>;
  count(): Promise<number>;
}

/**
 * Simple key/value store for indexer bookkeeping (e.g. last processed block).
 *
 * Async like its peers (see the module doc above): on the postgres backend it
 * is the `dex_meta` table — durable in the same WAL stream as the data the
 * watermarks attest to; on the sqlite backend it is the shared `meta` table.
 * Same shape as the explorer's IExplorerMeta.
 */
export interface IMetaRepository {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<void>;
  getNumber(key: string): Promise<number | undefined>;
  setNumber(key: string, value: number): Promise<void>;
}

/**
 * One flush batch's worth of swaps folded into a single OHLC bucket delta.
 * Produced by CandleRollupService; rows handed to a repository are unique by
 * (pair, intervalSec, time) — that pre-merge is what makes a multi-row
 * INSERT..ON CONFLICT legal (Postgres rejects a statement whose conflict
 * target is hit twice).
 */
export interface CandleBucketDelta {
  pair: string;
  intervalSec: number;
  /** Bucket start (unix seconds). */
  time: number;
  /** Batch open — the price of the chain-earliest swap folded in. */
  open: number;
  high: number;
  low: number;
  close: number;
  /** Summed volume of every swap folded into this delta. */
  volume: number;
  /**
   * Chain position (block, logIndex) of the swap supplying `open` / `close`.
   * Deltas arrive OUT OF CHAIN ORDER across flushes (GapReplayer drains skipped
   * ranges long after the live tail passed them; the history backfill walks
   * BACKWARD), so the store compares these against the persisted guard columns:
   * `open` wins only when chain-EARLIER than the recorded open position,
   * `close` only when chain-LATER than the recorded close position.
   */
  openBlock: number;
  openLogIndex: number;
  closeBlock: number;
  closeLogIndex: number;
}

/**
 * Optional chain positions carried by a full-row candle upsert (the
 * CandleBackfiller rebuild). When present they reset the row's guard columns to
 * the rebuilt open/close positions; when absent the guards reset to NULL —
 * "position unknown, the first position-carrying write claims it".
 */
export interface CandleSeedPositions {
  openBlock?: number | null;
  openLogIndex?: number | null;
  closeBlock?: number | null;
  closeLogIndex?: number | null;
}

/** Persistence for pre-aggregated OHLC candles (survives swap pruning). */
export interface ICandleRepository {
  /**
   * Apply one flush's folded bucket deltas in a single batched write.
   * On an existing bucket: widen high/low, add volume, and settle open/close by
   * CHAIN POSITION — `open` is replaced only when the delta's open position is
   * earlier than the row's recorded one, `close` only when later. A row whose
   * guard columns are NULL (written before the guards existed, or by a rebuild
   * without positions) treats its position as unknown: the first
   * position-carrying write claims it. This is what keeps a GapReplayer batch —
   * replayed long after the live tail passed the same bucket — from
   * overwriting the true close with a chain-older price.
   */
  touchMany(deltas: CandleBucketDelta[]): Promise<void>;
  list(pair: string, intervalSec: number, from: number, to: number): Promise<Candle[]>;
  /**
   * The NEWEST `limit` buckets for a pair/interval, returned in ascending time
   * order. Exists because `list(pair, interval, 0, now)` + a head slice keeps
   * the OLDEST buckets — a series built that way stops advancing forever once
   * the pair outgrows the slice.
   */
  listRecent(pair: string, intervalSec: number, limit: number): Promise<Candle[]>;
  /**
   * Authoritative full-row replace (backfill rebuild). Overwrites OHLC *and*
   * the chain-position guard columns: to the row's positions when carried
   * (see {@link CandleSeedPositions}), to NULL ("unknown") otherwise.
   */
  upsertMany(
    rows: Array<Candle & { pair: string; intervalSec: number } & CandleSeedPositions>,
  ): Promise<void>;
  /**
   * Delete candles older than `cutoffTs`, optionally restricted to a set of
   * interval seconds (tiered retention: prune fine intervals, keep coarse ones).
   */
  pruneOlderThan(cutoffTs: number, intervals?: readonly number[]): Promise<number>;
  /**
   * Delete up to `limit` candles older than `cutoffTs` in one bounded
   * transaction (same backlog-draining contract as swaps.pruneOlderThanChunk).
   */
  pruneOlderThanChunk(cutoffTs: number, limit: number, intervals?: readonly number[]): Promise<number>;
  count(): Promise<number>;
}

/**
 * One flush batch's worth of swaps folded into a single hourly bucket delta.
 * Produced by VolumeRollupService; rows are unique by (pair, hour) for the
 * same ON CONFLICT reason as {@link CandleBucketDelta}.
 */
export interface PairHourlyDelta {
  pair: string;
  /** Hour bucket start (unix seconds). */
  hour: number;
  volumeUsd: number;
  volumeNative: number;
  /** Number of swaps folded in — tx_count advances by this much. */
  txCount: number;
  /** Price (native-ratio terms) of the chain-earliest PRICED swap, if any. */
  priceOpen: number | null;
  priceClose: number | null;
  /**
   * Chain position of the priced swap supplying priceOpen / priceClose; null
   * when the batch held no priced swap for that side. Same out-of-order guard
   * as {@link CandleBucketDelta}: price_open updates only on a chain-earlier
   * position, price_close only on a chain-later one, and a positionless delta
   * can never claim either.
   */
  openBlock: number | null;
  openLogIndex: number | null;
  closeBlock: number | null;
  closeLogIndex: number | null;
}

/** Hourly per-pair buckets for rolling 24h volume/price stats. */
export interface IPairHourlyRepository {
  /**
   * Apply one flush's folded hourly deltas in a single batched write.
   * On an existing bucket: add volumes, advance tx_count by the delta's
   * txCount, and settle price_open/price_close by chain position (earlier
   * claims open, later claims close; NULL recorded position = unknown, first
   * position-carrying write claims it — see ICandleRepository.touchMany).
   */
  touchMany(deltas: PairHourlyDelta[]): Promise<void>;
  rolling24h(sinceTs: number): Promise<Map<string, PairWindowStats>>;
  /** Rolling 24h stats for a small set of pairs (token page — avoids full-table scan). */
  rolling24hForPairs(sinceTs: number, pairs: readonly string[]): Promise<Map<string, PairWindowStats>>;
  /**
   * Persist a full 24h stats snapshot (refreshed with token listings) so list
   * endpoints avoid dual full `pair_hourly` scans on every cold request.
   */
  replaceMaterialized24h(stats: Iterable<PairWindowStats>): Promise<void>;
  /** Read the materialized 24h snapshot (empty map if none yet). */
  materialized24h(): Promise<Map<string, PairWindowStats>>;
  /**
   * Authoritative full-row replace (backfill rebuild). Overwrites the bucket
   * *and* its chain-position guards: to the carried positions when present,
   * to NULL ("unknown") otherwise.
   */
  upsertMany(
    rows: Array<
      {
        pair: string;
        hour: number;
        volumeUsd: number;
        volumeNative: number;
        txCount: number;
        priceOpen: number | null;
        priceClose: number | null;
      } & CandleSeedPositions
    >,
  ): Promise<void>;
  pruneOlderThan(cutoffHour: number): Promise<number>;
  count(): Promise<number>;
}

/** Pre-aggregated screener row for one base token. */
export interface TokenListingRow {
  address: string;
  primaryPool: string;
  volume24hUsd: number;
  volume24hNative: number;
  txns24h: number;
  priceChange24h: number | null;
  /**
   * USD liquidity. As READ: liquidityNative × the ETH/USD rate the last
   * rebuild recorded, for a row no writer has touched since that rate was
   * stamped (the stored column for a row with no native value, a row written
   * after the stamp, or while no usable rate is recorded). As WRITTEN: the
   * stored column — the rebuild stores liquidityNative × its own rate there,
   * for readers that predate the native column and as that fallback.
   */
  liquidityUsd: number | null;
  /**
   * Σ 2 × WETH reserve over the listed pairs (native units). NULL when the
   * rebuild found no liquidity (liquidityUsd NULL too) — or on a row written
   * before the column existed, which reads back its stored liquidityUsd.
   */
  liquidityNative: number | null;
  pairCount: number;
  lastTs: number;
  updatedAt: number;
}

/**
 * Everything the server-side listing rebuild needs from the caller. The
 * statement computes NO token prices and walks NO routes (mark-price law):
 * USD enters only through `ethUsd`, which the caller takes from
 * PriceService.getNativeUsd() and has already run through the degraded-pricing
 * guard (#42: null rate + positive floor = no rebuild at all).
 */
export interface TokenListingRebuildParams {
  /** Lowercase WRAPPED_NATIVE_ADDRESS. */
  wrappedNative: string;
  /** Effective listed quotes, lowercase, NEVER empty ([wrappedNative] when the whitelist is empty). */
  listedQuotes: readonly string[];
  excludeStableBases: boolean;
  /** dex.stablecoins, lowercase (may be empty). */
  stableAddresses: readonly string[];
  /** [...STABLE_SYMBOLS] (upper-case). */
  stableSymbols: readonly string[];
  /** PriceService.getNativeUsd(); the caller already applied guard #1. */
  ethUsd: number | null;
  /** Per-PAIR liquidity floor, applied before aggregation. */
  minLiquidityUsd: number;
  /** tokens.get(wrappedNative)?.decimals ?? 18 — raw; the bind helper sanitizes. */
  wethDecimals: number;
  /** floor(Date.now()/1000) → updated_at. */
  now: number;
}

export interface TokenListingRebuildResult {
  /** Fresh listing rows (= refresh() return when not refused). */
  rows: number;
  /** Any pair quoted in a listed asset existed (the JS `pairs.length > 0`). */
  hadCandidates: boolean;
  /** Rows inserted or actually updated (Pg: after the IS DISTINCT FROM guard; SQLite: = rows). */
  changed: number;
  /** Departed keys swept. */
  deleted: number;
}

/** Persistence for pre-aggregated token screener rows. */
export interface ITokenListingRepository {
  /**
   * In-place refresh (upsert + key-set sweep) in one transaction. `ethUsd` is
   * the rate the rows' liquidity was valued at, recorded in that same
   * transaction and stamped with the newest updatedAt the rows carry (readers
   * convert liquidityNative at it for rows not written since); omit it only
   * for rows that carry no native value (test seeds), which read back their
   * stored USD.
   */
  replaceAll(rows: TokenListingRow[], ethUsd?: number | null): Promise<void>;
  /**
   * SELECT-only twin of {@link rebuild}: the rows the rebuild WOULD write,
   * sorted by address. For parity tooling and tests; touches nothing.
   */
  computeRows(params: TokenListingRebuildParams): Promise<TokenListingRow[]>;
  /**
   * Server-side rebuild of token_listings in ONE transaction: candidates →
   * listability filters → per-pair liquidity/stats → per-base aggregation →
   * upsert (data-column change guard) → key-set sweep → the ETH/USD rate the
   * rows were valued at. Never wipes a nonempty market: zero fresh rows from a
   * market that has candidate pairs leaves the table (and the recorded rate)
   * untouched (guard #2, enforced inside the statement and mirrored by the
   * service).
   */
  rebuild(params: TokenListingRebuildParams): Promise<TokenListingRebuildResult>;
  /** "liquidity" orders by liquidityNative — the liquidityUsd order under the one recorded rate. */
  list(limit: number, sort?: "volume" | "liquidity" | "recent"): Promise<TokenListingRow[]>;
  /** Batch point-get — one query, keyed by (lowercased) token address. */
  getMany(addresses: string[]): Promise<Map<string, TokenListingRow>>;
  count(): Promise<number>;
}

/**
 * Persistent per-pair / per-trader rollup — powers top-trader leaderboards and
 * survives raw-swap pruning (updated incrementally at ingest).
 */
export interface ITraderStatsRepository {
  /** Apply a batch of per-swap deltas (upsert by (pair, trader)). */
  applyMany(
    deltas: Array<{
      pair: string;
      trader: string;
      buyVolumeUsd: number;
      sellVolumeUsd: number;
      buyCount: number;
      sellCount: number;
      netNative: number;
      ts: number;
    }>,
  ): Promise<void>;
  /** Top traders for a pair, ranked by total USD volume or net native flow. */
  topByPair(
    pair: string,
    limit: number,
    sort?: "volume" | "net",
  ): Promise<TraderStatsRow[]>;
  count(): Promise<number>;
}

/**
 * Persistent per-(trader, token) clamp-PnL accumulators (see TraderPnlRow).
 * The clamp is ORDER-SENSITIVE, so writers read current rows, apply swaps in
 * chain order in memory, and upsert whole rows — never additive deltas.
 * Single-writer by construction (SwapIndexer.flush is serialized).
 */
export interface ITraderPnlRepository {
  /** Fetch existing rows for the given keys (missing keys simply absent). */
  getMany(keys: Array<{ trader: string; token: string }>): Promise<TraderPnlRow[]>;
  /** Replace-or-insert whole accumulator rows (state-carrying upsert). */
  upsertMany(rows: TraderPnlRow[]): Promise<void>;
  /** Per-trader breakdown, biggest absolute realized PnL first. */
  byTrader(trader: string, limit: number): Promise<TraderPnlRow[]>;
  /**
   * The trader's OPEN positions (position_qty > 0), biggest basis first —
   * the unrealized-PnL pass prices exactly these (Nestfolio, 2026-08-27).
   * Bounded: heavy traders hold hundreds of dust rows; the cap plus the
   * basis ordering keeps the priced set the ones that matter.
   */
  openPositionsByTrader(trader: string, limit: number): Promise<TraderPnlRow[]>;
  /**
   * Totals across ALL of a trader's tokens. Summing the `byTrader` page
   * instead would silently total only the tokens that fitted on it, and
   * disagree with the board row above — the drill-down exists to corroborate
   * that figure, not to contradict it.
   */
  totalsByTrader(trader: string): Promise<{
    realizedPnl: number;
    volumeUsd: number;
    tradeCount: number;
    pricedTradeCount: number;
    tokenCount: number;
    winTokens: number;
    lossTokens: number;
    firstTs: number;
    lastTs: number;
  }>;
  /**
   * Recompute the global board from trader_pnl into trader_leaderboard in
   * one statement pass (refresh-job only — this scans the whole table).
   * Floors keep the board honest and the table small. `computedTs` becomes
   * the board's freshness ({@link leaderboardComputedTs}).
   *
   * Resolves to the number of board rows this refresh WROTE (inserted or
   * changed), not the board's size: Postgres skips rows whose figures did
   * not move, so a steady board resolves ~0, while the SQLite rollback twin
   * rewrites every row and returns them all. Never read 0 as "empty board"
   * or failure — a failed refresh throws.
   */
  refreshLeaderboard(opts: {
    minTrades: number;
    minVolumeUsd: number;
    computedTs: number;
  }): Promise<number>;
  /**
   * Read the refreshed board, biggest realized PnL first. Suspected automated
   * wallets are EXCLUDED unless `includeAutomated` — filtered in the query so
   * "top N" stays top N (see services/automatedTrader.ts).
   */
  leaderboard(limit: number, includeAutomated?: boolean): Promise<TraderLeaderboardRow[]>;
  /** How many eligible wallets the automated filter is holding back. */
  countAutomated(): Promise<number>;
  /**
   * Empty the board, freshness included (it then reads as never computed).
   * The read path has no seeded check, so withholding has to be a fact about
   * the table — see TraderLeaderboardJob.seeded.
   */
  clearLeaderboard(): Promise<void>;
  /**
   * When the board was last refreshed (unix seconds), or null if it was never
   * computed or is withheld. Board-level: on Postgres a row's computed_ts only
   * moves when that row changes, so it is not the board's freshness.
   */
  leaderboardComputedTs(): Promise<number | null>;
  count(): Promise<number>;
}

/** The archive's (tx_hash, log_index) primary key, as reported by insertMany. */
export interface ArchivedSwapKey {
  txHash: string;
  logIndex: number;
}

/**
 * Permanent compact swap archive (never pruned) for full per-address history.
 * One row per swap; `trader` is the effective swapper (recipient, else sender).
 */
export interface ISwapArchiveRepository {
  /**
   * Insert rows, reporting the keys that were genuinely NEW (the PK dedupes
   * re-sent rows) — the same contract as swaps.insertMany. Callers that feed
   * additive rollups from archived rows (SwapArchiveBackfiller) must use ONLY
   * the returned keys, or every restart re-counts already-rolled-up volume.
   */
  insertMany(rows: ArchivedSwap[]): Promise<ArchivedSwapKey[]>;
  /** Full swap history for a wallet, newest first, paginated by `beforeTs`. */
  byTrader(trader: string, limit: number, beforeTs?: number): Promise<ArchivedSwap[]>;
  /**
   * One trader's trades across a set of pools, CHAIN-ORDERED ascending — the
   * replay feed (a position plays forward). Pools, not token: the archive
   * stores the pool, and the caller resolves a token to its pools.
   */
  byTraderOnPairs(trader: string, pairs: string[], limit: number): Promise<ArchivedSwap[]>;
  /** Full swap history for a pair, newest first, paginated by `beforeTs`. */
  byPair(pair: string, limit: number, beforeTs?: number): Promise<ArchivedSwap[]>;
  /**
   * `${block}-${log_index}` (the swaps id shape) of every archived swap with
   * block in the inclusive [fromBlock, toBlock] — the V4SwapReconciler's
   * "already rolled up" read. The archive, not `swaps`, is the dedupe source:
   * it is never pruned, and SwapIndexer.flush archives every fresh v4 swap in
   * the same transaction as its rollups (a v4 swap always has a trader), so a
   * key here means "rolled up once" at any depth and under any retention
   * history. Without `filter` it is one idx_swap_archive_block_logi range
   * (index-only). With `filter` it is restricted to those pairs AND to
   * [fromTs, toTs], so idx_swap_archive_pair_ts serves it as one bounded range
   * per pair; the ts bounds must enclose the block window with slack (stored
   * ts are interpolated, see LogPoller.buildTimestampResolver).
   */
  keysInBlockRange(
    fromBlock: number,
    toBlock: number,
    filter?: { readonly pairs: readonly string[]; readonly fromTs: number; readonly toTs: number },
  ): Promise<string[]>;
  count(): Promise<number>;
  /** Lowest archived block (for backfill watermark reporting), or null. */
  minBlock(): Promise<number | null>;
}

/**
 * A block range the live tail skipped over (recorded the moment skip-ahead
 * rewrites the watermark) and has not yet replayed.
 */
export interface IngestGap {
  fromBlock: number;
  toBlock: number;
  /** When the skip happened (unix seconds). Diagnostic only. */
  createdTs: number;
}

/** A ledger row with its drain status (`parked` rows are invisible to `list()`). */
export interface IngestGapRow extends IngestGap {
  status: "pending" | "parked";
}

/**
 * Persistence for skipped live-tail block ranges awaiting replay.
 *
 * Rows are deleted on completion rather than flagged: a replayed gap carries no
 * information the swaps/rollup tables don't already hold, and delete-on-done
 * keeps "what does a restart still owe?" a plain `list()` with no filtering.
 * Ranges are keyed (from_block, to_block) so a crash between recording a gap
 * and rewriting the watermark — which re-records the same or an overlapping
 * range on restart — collapses or stays harmless (replay is idempotent).
 *
 * The one exception to delete-on-done: a gap whose chunk keeps failing past
 * GapReplayer's attempt cap is `park`ed (status='parked') instead of deleted —
 * the range is still owed, but it must not wedge the replay loop forever. A
 * parked row is invisible to `list()` and needs an operator to re-queue it
 * (UPDATE status back to 'pending') once the underlying fault is fixed.
 */
export interface IIngestGapRepository {
  /** Record a skipped range (idempotent on (from_block, to_block)). */
  record(gap: IngestGap): Promise<void>;
  /** All pending (non-parked) gaps, lowest range first. */
  list(): Promise<IngestGap[]>;
  /**
   * Every row, pending AND parked, lowest range first (read-only scans of the
   * whole ledger). Parked rows are owed blocks too: V4InitializePrepass scans
   * both, and V4SwapReconciler, which must leave every owed range to
   * GapReplayer, excludes both.
   */
  listAll(): Promise<IngestGapRow[]>;
  /**
   * Persist chunked replay progress by raising a gap's lower bound, so a
   * restart resumes after the last completed chunk instead of re-scanning the
   * whole range. The row is re-keyed: subsequent calls must use `newFromBlock`.
   */
  advance(fromBlock: number, toBlock: number, newFromBlock: number): Promise<void>;
  /** Remove a fully-replayed gap. */
  delete(fromBlock: number, toBlock: number): Promise<void>;
  /** Sideline a persistently-failing gap (kept, but excluded from list()). */
  park(fromBlock: number, toBlock: number): Promise<void>;
  count(): Promise<number>;
  /**
   * One-query backlog picture for the ops dashboard's drain campaign.
   * `aboveBlock` (the node's executed head) splits pending blocks into those
   * replayable now and those the node has not executed yet; a range straddling
   * it is split at the boundary. Omitted, every pending block is drainable.
   */
  summary(aboveBlock?: number): Promise<IngestGapSummary>;
}

/** Aggregate state of the gap backlog (both statuses), for ops surfaces. */
export interface IngestGapSummary {
  /** Ranges awaiting replay. */
  pending: number;
  /** Ranges sidelined for an operator (excluded from the drain loop). */
  parked: number;
  /** Total blocks across pending ranges — the real size of the debt. */
  pendingBlocks: number;
  /** Total blocks across parked ranges (owed, but out of the drain loop). */
  parkedBlocks: number;
  /** Lower bound of the oldest pending range, or null when clear. */
  oldestPendingFrom: number | null;
  /** Upper bound of the newest pending range, or null when clear. */
  newestPendingTo: number | null;
  /** Pending blocks at or below `aboveBlock`. drainable + blocked = pendingBlocks. */
  drainableBlocks: number;
  /** Pending blocks above `aboveBlock` (0 when no bound was given). */
  blockedBlocks: number;
}

/** Aggregate of all repositories, injected as one unit. */
export interface IRepositories {
  readonly tokens: ITokenRepository;
  readonly pairs: IPairRepository;
  readonly swaps: ISwapRepository;
  readonly candles: ICandleRepository;
  readonly pairHourly: IPairHourlyRepository;
  readonly tokenListings: ITokenListingRepository;
  readonly traderStats: ITraderStatsRepository;
  readonly traderPnl: ITraderPnlRepository;
  readonly swapArchive: ISwapArchiveRepository;
  readonly ingestGaps: IIngestGapRepository;
  readonly launches: ILaunchRepository;
  readonly launchOutcomes: ILaunchOutcomeRepository;
  /** Indexer bookkeeping, same store as the data tables (see module doc). */
  readonly meta: IMetaRepository;
  /**
   * Run `fn` inside a single transaction, batching many per-repo writes into
   * one commit — the DEX analogue of IExplorerRepositories.transaction.
   * `fn` receives a transaction-bound repository set (`tx`) whose writes all
   * land on the same connection/transaction; use `tx.swaps`, `tx.candles`,
   * etc. inside, not the outer repos. SwapIndexer.flush leans on this to make
   * the swap insert + all four rollups one atomic unit.
   *
   * IMPORTANT (SQLite backend): `fn` must only perform DB operations — do not
   * `await` slow work (RPC/IO) inside it, because SQLite shares one connection
   * and a long await would leave the write lock open across other work.
   */
  transaction<T>(fn: (tx: IRepositories) => Promise<T>): Promise<T>;
}
