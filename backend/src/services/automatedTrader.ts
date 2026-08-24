/**
 * Telling automated wallets apart from people on the Top Traders board.
 *
 * The board ranks by realized PnL, and the top of it is entirely machines:
 * market makers and MEV/arb bots out-earn humans by orders of magnitude. That
 * ranking is CORRECT but useless for the thing the board is for — deciding
 * whose trades are worth following. So automated wallets are labelled and
 * hidden by default, never deleted: the number is real and stays inspectable.
 *
 * This is a HEURISTIC over public on-chain behaviour, not an identity claim,
 * and the UI must say "suspected" wherever it surfaces. Thresholds come from
 * the real distribution of the board (2026-08-23, 99,857 eligible traders):
 *
 *   trades  p50=17   p90=134  p99=3,720  p99.9=21,881  max=7,717,924
 *   tokens  p50=8    p90=52   p99=350    p99.9=2,104   max=61,756
 *
 * Two distinct machine signatures show up, and both need catching:
 *   - BREADTH: thousands of distinct tokens. The board leader traded 25,686.
 *     Nobody picks 25,686 coins by hand.
 *   - DEPTH: enormous trade counts concentrated on a handful of pairs —
 *     117,673 trades on ONE token. That is market making, not trading.
 *
 * Every threshold sits at or beyond the 99.9th percentile so ordinary active
 * traders are not swept up. When in doubt the wallet stays UNflagged: wrongly
 * calling a person a bot is the costlier error.
 */

/** trade_count at or above this is not a person clicking. */
export const BOT_MIN_TRADES = 50_000;
/** Distinct tokens at or above this is machine breadth. */
export const BOT_MIN_TOKENS = 1_000;
/** Trades-per-token at or above this, with real volume, is market making. */
export const BOT_MIN_TRADES_PER_TOKEN = 1_000;
export const BOT_GRINDER_MIN_TRADES = 10_000;
/**
 * Sustained trades per ACTIVE DAY (lifetime trades over lifetime span, floor
 * one day) at or above this is automation regardless of totals — added
 * 2026-08-24 after wallets trading 3–8×/minute passed the lifetime filters.
 * 1,500/day is a trade every 58 seconds around the clock; measured over the
 * live board: p50 = 3.3/day, p99 = 662, p99.9 = 2,760, and this line catches
 * 265 of ~100k eligible wallets (0.26%). Sits below p99.9 deliberately: the
 * usual when-in-doubt-unflagged margin is for ambiguous signals, and a
 * sustained sub-minute cadence is not ambiguous.
 */
export const BOT_MAX_TRADES_PER_DAY = 1_500;

/** Why a wallet was flagged — shown verbatim to the reader. */
export type AutomatedReason =
  | "high-frequency"
  | "broad-sweeper"
  | "single-pair market maker"
  | "sustained-rate";

/**
 * SQL that yields the reason (or NULL) from a trader_leaderboard row. Kept as
 * one exported fragment so the filter, the count of hidden rows and the label
 * can never drift apart.
 */
export const AUTOMATED_REASON_SQL = `CASE
  WHEN trade_count >= ${BOT_MIN_TRADES} THEN 'high-frequency'
  WHEN token_count >= ${BOT_MIN_TOKENS} THEN 'broad-sweeper'
  WHEN trade_count >= ${BOT_GRINDER_MIN_TRADES}
   AND token_count > 0
   AND trade_count / token_count >= ${BOT_MIN_TRADES_PER_TOKEN}
    THEN 'single-pair market maker'
  WHEN first_ts > 0
   AND trade_count / GREATEST((last_ts - first_ts) / 86400.0, 1.0) >= ${BOT_MAX_TRADES_PER_DAY}
    THEN 'sustained-rate'
  ELSE NULL
END`;

/** The same rule in TypeScript, for the SQLite mirror and for tests. */
export function automatedReason(row: {
  tradeCount: number;
  tokenCount: number;
  /** Lifetime span, unix seconds. 0/absent = unknown span, rate rule skipped. */
  firstTs?: number;
  lastTs?: number;
}): AutomatedReason | null {
  if (row.tradeCount >= BOT_MIN_TRADES) return "high-frequency";
  if (row.tokenCount >= BOT_MIN_TOKENS) return "broad-sweeper";
  if (
    row.tradeCount >= BOT_GRINDER_MIN_TRADES &&
    row.tokenCount > 0 &&
    Math.floor(row.tradeCount / row.tokenCount) >= BOT_MIN_TRADES_PER_TOKEN
  ) {
    return "single-pair market maker";
  }
  // Unknown span (first_ts 0 on rows from before the column) skips the rule —
  // it can only fail to flag, never wrongly flag.
  if (row.firstTs && row.firstTs > 0 && row.lastTs && row.lastTs >= row.firstTs) {
    const days = Math.max((row.lastTs - row.firstTs) / 86_400, 1);
    if (row.tradeCount / days >= BOT_MAX_TRADES_PER_DAY) return "sustained-rate";
  }
  return null;
}

/**
 * TEMPORARY, DEMO ONLY — pin one wallet at the top of the Top Traders board.
 *
 * Requested 2026-08-23 to preview how a CLAIMED wallet (avatar + display name
 * linking to its explorer profile) reads at #1, because no claimed wallet has
 * traded yet. The pinned row's PROFILE is real; its trading figures are
 * INVENTED, so it is served with `demo: true` and the UI stamps it "DEMO".
 *
 * A leaderboard whose entire claim is "verified on-chain, every number has a
 * receipt" cannot carry an unmarked fabricated row — that is precisely the
 * thing this product accuses its competition of. Hence: off unless
 * TRADER_BOARD_DEMO_PIN names an address, flagged in the payload, stamped in
 * the UI, and logged loudly on every boot that has it set.
 *
 * REMOVE BY: clearing TRADER_BOARD_DEMO_PIN in backend/.env (no redeploy of
 * code needed) and deleting this block plus its use in AnalyticsService.
 */
/**
 * Read LAZILY, never at module load: dotenv is configured inside
 * config/env.ts, and a top-level `process.env` read here evaluated before it
 * — so the pin silently did nothing on the first deploy.
 */
export function demoPinAddress(): string {
  const raw = (process.env.TRADER_BOARD_DEMO_PIN ?? "").trim().toLowerCase();
  return /^0x[0-9a-f]{40}$/.test(raw) ? raw : "";
}

/** Placeholder figures for the pinned demo row. Obvious, round, not a result. */
export const DEMO_PIN_ROW = {
  realizedPnl: 250_000,
  volumeUsd: 4_200_000,
  tradeCount: 1_284,
  pricedTradeCount: 1_190,
  tokenCount: 37,
  winTokens: 24,
  lossTokens: 13,
} as const;

/** Machine-readable description of the rule, published with the board. */
export const AUTOMATED_CRITERIA = {
  minTrades: BOT_MIN_TRADES,
  minTokens: BOT_MIN_TOKENS,
  minTradesPerToken: BOT_MIN_TRADES_PER_TOKEN,
  grinderMinTrades: BOT_GRINDER_MIN_TRADES,
  maxTradesPerDay: BOT_MAX_TRADES_PER_DAY,
} as const;
