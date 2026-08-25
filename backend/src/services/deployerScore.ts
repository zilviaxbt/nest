/**
 * The deployer safety vocabulary (mandate #4, design at
 * docs/proposals/deployer-safety-score.md) — the automatedTrader.ts pattern:
 * every threshold in one module, published to the UI verbatim, behaviour
 * never intent, and the SQL and TS forms pinned together by test.
 *
 * A launch's STATUS names what the chain shows:
 *   collapsed — drawdown ≥ 95% AND (no trade for 7 days OR liquidity < $100)
 *   inactive  — no trade for 14 days, whatever the price did
 *   young     — under 7 days old and not collapsed: too new to have proven
 *               anything either way, so it is NOT track record yet. Collapses
 *               count at any age (a rug is proven bad immediately); survival
 *               only counts once the token has outlived the collapse window.
 *               Without this, a spammer's same-hour siblings all score
 *               "active" and self-certify the wallet as established.
 *   active    — everything else
 *
 * A deployer's TIER is four defined words over their JUDGED outcome counts
 * (young rows are excluded from every count):
 *   first-launch — no judged prior history ("" deployers render "deployer unknown")
 *   established  — ≥ 2 judged prior launches, none collapsed
 *   mixed        — some collapses in history, below the high-risk bar (the
 *                  deployer may or may not also have active launches)
 *   high-risk    — ≥ 2 collapsed AND collapsed > active
 * No composite number: a 0-100 invites gaming and hides its inputs; four
 * words with visible counts do not.
 */

export const OUTCOME_COLLAPSE_DRAWDOWN_PCT = 95;
export const OUTCOME_COLLAPSE_QUIET_SEC = 7 * 86_400;
export const OUTCOME_COLLAPSE_MIN_LIQUIDITY_USD = 100;
export const OUTCOME_INACTIVE_QUIET_SEC = 14 * 86_400;
/** A launch younger than this that has not collapsed is `young` — unjudged. */
export const OUTCOME_MATURITY_SEC = 7 * 86_400;

export type LaunchOutcomeStatus = "active" | "inactive" | "collapsed" | "young";

export function launchOutcomeStatus(input: {
  nowSec: number;
  launchedTs: number;
  drawdownPct: number | null;
  lastTradeTs: number | null;
  liquidityUsd: number | null;
}): LaunchOutcomeStatus {
  const quiet = input.lastTradeTs != null ? input.nowSec - input.lastTradeTs : null;
  const collapsedPrice =
    input.drawdownPct != null && input.drawdownPct >= OUTCOME_COLLAPSE_DRAWDOWN_PCT;
  const dead =
    (quiet != null && quiet >= OUTCOME_COLLAPSE_QUIET_SEC) ||
    (input.liquidityUsd != null && input.liquidityUsd < OUTCOME_COLLAPSE_MIN_LIQUIDITY_USD);
  if (collapsedPrice && dead) return "collapsed";
  if (input.nowSec - input.launchedTs < OUTCOME_MATURITY_SEC) return "young";
  if (quiet != null && quiet >= OUTCOME_INACTIVE_QUIET_SEC) return "inactive";
  return "active";
}

/**
 * A collapse can only heal through new on-chain life. Refreshes rebuild the
 * last price from a bounded candle window, and a token dead longer than that
 * window has no candles left — the naive recompute would return a null
 * drawdown and quietly launder 'collapsed' into 'inactive' (or 'active'),
 * erasing a rug from its deployer's record. So a previously-collapsed row
 * keeps its collapse unless the token has actually traded since the collapse
 * was recorded; only fresh trades earn a re-judgement.
 */
export function applyCollapseLatch(input: {
  priorStatus: LaunchOutcomeStatus | null;
  computed: LaunchOutcomeStatus;
  priorLastTradeTs: number | null;
  lastTradeTs: number | null;
}): LaunchOutcomeStatus {
  if (input.priorStatus !== "collapsed" || input.computed === "collapsed") return input.computed;
  const freshLife =
    input.lastTradeTs != null &&
    (input.priorLastTradeTs == null || input.lastTradeTs > input.priorLastTradeTs);
  return freshLife ? input.computed : "collapsed";
}

export type DeployerTier = "first-launch" | "established" | "mixed" | "high-risk";

export interface DeployerSummary {
  deployer: string;
  /** Judged outcomes only — young rows never count toward any of these. */
  launches: number;
  active: number;
  inactive: number;
  collapsed: number;
}

/**
 * Tier over PRIOR history — the launch being looked at is excluded by the
 * caller (a brand-new token must not count itself as an "active" credit).
 */
export function deployerTier(s: {
  launches: number;
  active: number;
  collapsed: number;
}): DeployerTier {
  if (s.launches <= 0) return "first-launch";
  if (s.collapsed >= 2 && s.collapsed > s.active) return "high-risk";
  if (s.collapsed > 0) return "mixed";
  if (s.launches >= 2) return "established";
  // One prior launch, not collapsed: not enough history to call established.
  return "first-launch";
}

export interface DeployerHistoryView {
  tier: DeployerTier;
  launches: number;
  active: number;
  inactive: number;
  collapsed: number;
  totalPrior: number;
  rawPrior: number;
}

/**
 * A deployer's PRIOR record for one launch — THE shared implementation
 * (launch cards via AnalyticsService, alert fires via AlertsEvaluator; one
 * math, one set of honesty rules). The launch's own token is subtracted from
 * exactly the bucket its outcome sits in; the subtraction only trusts an own
 * row naming the SAME deployer; `launches` is recomputed as the bucket sum so
 * the invariant holds mid-race; a young own row subtracts nothing. Null only
 * when the deployer is unknown ("").
 */
export function computeDeployerHistory(input: {
  summary?: { deployer: string; launches: number; active: number; inactive: number; collapsed: number };
  own?: { deployer: string; status: LaunchOutcomeStatus };
  population?: { raw: number; judgeable: number };
  deployer: string;
  launchTs: number;
  nowSec: number;
}): DeployerHistoryView | null {
  const { summary, own, population, deployer, launchTs, nowSec } = input;
  if (!deployer) return null;
  const key = deployer.toLowerCase();
  const sub = own && own.deployer === key ? own.status : null;
  const active = Math.max(0, (summary?.active ?? 0) - (sub === "active" ? 1 : 0));
  const inactive = Math.max(0, (summary?.inactive ?? 0) - (sub === "inactive" ? 1 : 0));
  const collapsed = Math.max(0, (summary?.collapsed ?? 0) - (sub === "collapsed" ? 1 : 0));
  const launches = active + inactive + collapsed;
  // The own token is always one of the deployer's launches rows; it counts in
  // the judgeable population only once mature or already collapsed.
  const ownJudgeable = sub === "collapsed" || nowSec - launchTs >= OUTCOME_MATURITY_SEC;
  const rawPrior = Math.max(0, (population?.raw ?? 1) - 1);
  const totalPrior = Math.max(0, (population?.judgeable ?? 0) - (ownJudgeable ? 1 : 0));
  return {
    tier: deployerTier({ launches, active, collapsed }),
    launches,
    active,
    inactive,
    collapsed,
    totalPrior,
    rawPrior,
  };
}

/**
 * Whether a launch's deployer history satisfies a tier ALERT subscription —
 * stricter than the display tier, because an alert is a claim pushed at
 * someone rather than a chip they inspect:
 *
 * - `first-launch` matches only a TRULY empty record (rawPrior 0). The tier
 *   label alone also covers one-clean-prior and all-young shapes; alerting
 *   "first launch" on those would be false.
 * - `established` matches only at FULL coverage — a partially-scored clean
 *   record must not page anyone as established (partial data may never claim
 *   cleanliness).
 * - `mixed` / `high-risk` match on the tier as computed: they are driven by
 *   collapses, which partial coverage can only UNDERCOUNT — so a match is
 *   safe (we may miss, we never falsely accuse).
 * - No history (unknown deployer, probe skipped) matches nothing.
 */
export function tierMatchesForAlert(
  history: DeployerHistoryView | null,
  tier: DeployerTier,
): boolean {
  if (!history) return false;
  switch (tier) {
    case "first-launch":
      return history.rawPrior === 0;
    case "established":
      return history.tier === "established" && history.launches >= history.totalPrior;
    case "mixed":
      return history.tier === "mixed";
    case "high-risk":
      return history.tier === "high-risk";
    default:
      return false;
  }
}

/** Published with every enriched launch row, like AUTOMATED_CRITERIA. */
export const DEPLOYER_SCORE_CRITERIA = {
  collapseDrawdownPct: OUTCOME_COLLAPSE_DRAWDOWN_PCT,
  collapseQuietDays: OUTCOME_COLLAPSE_QUIET_SEC / 86_400,
  collapseMinLiquidityUsd: OUTCOME_COLLAPSE_MIN_LIQUIDITY_USD,
  inactiveQuietDays: OUTCOME_INACTIVE_QUIET_SEC / 86_400,
  maturityDays: OUTCOME_MATURITY_SEC / 86_400,
} as const;
