/**
 * Domain models — the shapes Nest stores and serves.
 *
 * All numeric on-chain values that can exceed JS safe-integer range are stored as
 * decimal strings (reserves, raw amounts). Derived analytics that are safe as
 * floats (USD prices, volumes) are numbers.
 */

export interface Token {
  /** Lowercased contract address (primary key). */
  address: string;
  symbol: string;
  name: string;
  decimals: number;
  /** Raw total supply (base units) as a decimal string; "0" if unknown. */
  totalSupply: string;
  /** Block at which we first saw this token. */
  firstSeenBlock: number;
  /**
   * Resolved logo URL from on-chain `logo()` (NOXA launchpad tokens).
   * `null`/`undefined` = not checked yet; `""` = checked, none available.
   */
  logoUrl?: string | null;
}

/**
 * Per-(trader, pair) clamp-PnL accumulator — the persistent, chain-ordered
 * mirror of the wallet-service oversell ruling (owner policy 2026-08-23):
 * tracked inventory floors at zero; sells realize only on the covered
 * portion at lifetime average cost; unseen basis scores NOTHING. Quantities
 * are DERIVED as amountUsd / priceUsd — the only derivation swap_archive can
 * support for history, so live ingest uses it too and both share units (the
 * realized formula cancels the unit anyway, so no decimals lookup is needed).
 * Fed at ingest in the same transaction as the swap insert; seeded from
 * swap_archive by scripts/seed-trader-pnl.mjs.
 */
export interface TraderPnlRow {
  trader: string;
  /**
   * The traded token, NOT a pool. A coin is one position across all of its
   * pools (owner ruling 2026-08-23) — see ClampPnlRollupService.
   */
  token: string;
  boughtQty: number;
  boughtUsd: number;
  soldQty: number;
  soldUsd: number;
  /** Clamp state: tracked inventory, floored at zero; an unpriced sell moves it into `retiredQty`. */
  positionQty: number;
  /**
   * Inventory an unpriced sell retired that no later sell has drawn down yet
   * (amendment 2026-10-07). Nothing knows whether it is still held. A sell the
   * tracked position cannot cover draws on it at the lifetime average cost and
   * realizes a loss, never a gain, so retirement can only lower `realizedPnl`
   * against the 2026-08-23 rule over the same trades.
   */
  retiredQty: number;
  realizedPnl: number;
  tradeCount: number;
  /**
   * Of `tradeCount`, how many carried a usable USD amount AND price and so
   * scored. Roughly 80% of board-relevant trades chain-wide. A swap the
   * indexer did not price is counted but scores nothing (an unpriced sell
   * still retires `positionQty`, unless its known USD value is dust); its own
   * result, a gain or a loss, is unknown. Surfaced so the board can state its
   * own coverage instead of implying completeness.
   */
  pricedTradeCount: number;
  /**
   * Chain position of the newest swap applied to this row. The clamp is
   * order-sensitive, and GapReplayer replays skipped ranges through the live
   * pipeline — delivering OLD swaps after newer ones have already scored.
   * Applying those in arrival order can realize a sell against basis that did
   * not exist yet, i.e. invent profit. Swaps at or below this watermark are
   * therefore refused (see ClampPnlRollupService).
   */
  lastBlock: number;
  /**
   * Set when such an out-of-order swap was refused: this row is missing
   * trades and understates. Cleared by a full re-seed, which replays the
   * archive in true chain order.
   */
  stale: boolean;
  firstTs: number;
  lastTs: number;
}

/** One row of the periodically-refreshed global Top Traders board. */
export interface TraderLeaderboardRow {
  trader: string;
  realizedPnl: number;
  volumeUsd: number;
  tradeCount: number;
  /** Of `tradeCount`, the trades that actually scored (see TraderPnlRow). */
  pricedTradeCount: number;
  /** Distinct tokens traded. */
  tokenCount: number;
  /** Tokens with positive / negative realized PnL (the "Tokens up" inputs). */
  winTokens: number;
  lossTokens: number;
  lastTs: number;
  /**
   * When this row last CHANGED (Postgres; the SQLite twin restamps every row
   * each refresh). Not the board's freshness — that is
   * ITraderPnlRepository.leaderboardComputedTs.
   */
  computedTs: number;
  /**
   * Why this wallet reads as automated ("high-frequency", "broad-sweeper",
   * "single-pair market maker"), or null for an apparently human trader. A
   * behavioural heuristic over public activity, never an identity claim — see
   * services/automatedTrader.ts. Hidden by default on the board because the
   * machines out-earn people by orders of magnitude and drown out the traders
   * anyone would actually want to follow.
   */
  automatedReason: string | null;
}

/** AMM protocol family of a pool. */
export type PairVersion = "v2" | "v3" | "v4";

export interface Pair {
  /**
   * Lowercased pair contract address (primary key). For V4 pools — which live
   * inside a singleton PoolManager and have no contract of their own — this is
   * a SYNTHETIC address: the first 20 bytes of the PoolId. Never eth_call it.
   */
  address: string;
  token0: string;
  token1: string;
  /** Factory that created the pair (lowercased). */
  factory: string;
  createdBlock: number;
  /**
   * Latest reserves (raw, as decimal strings). For V2 these are the AMM reserves;
   * for V3 these are the pool contract's raw token balances (used for TVL).
   */
  reserve0: string;
  reserve1: string;
  /** AMM version — determines how price is derived (reserves vs sqrtPriceX96). */
  version: PairVersion;
  /** V3 only: current sqrt price (Q64.96) as a decimal string; null for V2. */
  sqrtPriceX96: string | null;
  /**
   * Fee in hundredths of a basis point (500 = 0.05%, 3000 = 0.30%, 10000 = 1%).
   *
   * 3000 for every V2 pair. For V3 it varies per pool — two pools for the same
   * token pair routinely differ — and it is also the pool selector for a mint, so
   * it is read from the pool rather than assumed. Null on rows written before this
   * column existed, and on a V3 pool that would not answer `fee()`.
   */
  feeTier: number | null;
  /** Block/timestamp the reserves were last updated at. */
  lastBlock: number;
  lastTs: number;
  /**
   * V4 only: the full 32-byte PoolId (keccak256 of the PoolKey) this row's
   * synthetic address was derived from. Null for v2/v3. Kept for state
   * repair (StateView/extsload) and operator joins against raw logs — the
   * 20-byte prefix in `address` is not reversible.
   */
  poolId?: string | null;
}

export interface Swap {
  /** Globally unique id: `${blockNumber}-${logIndex}`. */
  id: string;
  pair: string;
  block: number;
  ts: number;
  txHash: string;
  logIndex: number;
  sender: string;
  recipient: string;
  amount0In: string;
  amount1In: string;
  amount0Out: string;
  amount1Out: string;
  /** Price of the non-native token in native (WETH) terms at swap time. */
  price: number | null;
  /** Price of the non-native token in USD at swap time, if derivable. */
  priceUsd: number | null;
  /** Native-token (WETH) value traded, if determinable. */
  amountNative: number | null;
  /** USD value traded, if a native/USD reference is available. */
  amountUsd: number | null;
}

/** A token launch observed from a launchpad factory (e.g. NOXA `TokenLaunched`). */
/**
 * What became of one launch — the deployer safety score's raw material
 * (docs/proposals/deployer-safety-score.md). Written by LaunchOutcomeJob;
 * status semantics live in services/deployerScore.ts and are published to
 * the UI verbatim. Named for what the chain shows, never for intent.
 */
export interface LaunchOutcome {
  token: string;
  deployer: string;
  pool: string | null;
  launchedTs: number;
  /** Highest candle high since launch; null when no price history survives. */
  peakPrice: number | null;
  lastPrice: number | null;
  /** Peak → last, 0..100; null without price history. */
  drawdownPct: number | null;
  lastTradeTs: number | null;
  liquidityUsd: number | null;
  /** `young` = under the maturity window and not collapsed — not track record yet. */
  status: "active" | "inactive" | "collapsed" | "young";
  computedTs: number;
}

/**
 * A token launch. `firstSeenMs` is the wall-clock millisecond at which OUR
 * writer first inserted the row — the detection receipt behind the
 * "indexed Ns after block" chip (services/launchReceipts.ts). Null on rows
 * written before receipts existed; never backfilled.
 */
export interface Launch {
  /** Launched token address (lowercased, primary key). */
  token: string;
  /** Address that deployed/created the launch. */
  deployer: string;
  /** The AMM pool/pair created for the launch. */
  pool: string;
  /** The quote token paired against (usually WETH). */
  pairToken: string;
  /** Factory that emitted the launch event (lowercased). */
  factory: string;
  block: number;
  ts: number;
  txHash: string;
  /** Raw initial buy amount from the launch event (decimal string). */
  initialBuyAmount: string;
  /** Detection receipt (see the interface doc). Stamped at insert; nullable. */
  firstSeenMs?: number | null;
}

/** OHLC candle (computed from swaps). USD-denominated throughout. */
export interface Candle {
  /** Bucket start (unix seconds). */
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  /**
   * Volume in USD. Swaps without a USD valuation contribute nothing — never
   * substituted with native amounts — so the series stays single-unit even
   * across a USD-pricing outage (the bucket simply under-reports or is absent).
   */
  volume: number;
}
