import { describe, expect, it } from "vitest";

import {
  applyCollapseLatch,
  DEPLOYER_SCORE_CRITERIA,
  deployerTier,
  launchOutcomeStatus,
  tierMatchesForAlert,
} from "./deployerScore";

const NOW = 1_800_000_000;
const day = 86_400;
// A launch old enough that maturity never interferes with the case under test.
const OLD = NOW - 30 * day;

describe("launchOutcomeStatus — named for what the chain shows", () => {
  it("collapsed needs BOTH the price collapse and the death signal", () => {
    // 97% down but still trading with liquidity: not collapsed — a coin can
    // crater and live. Behaviour, not a verdict.
    expect(
      launchOutcomeStatus({ nowSec: NOW, launchedTs: OLD, drawdownPct: 97, lastTradeTs: NOW - day, liquidityUsd: 5_000 }),
    ).toBe("active");
    // 97% down AND quiet for 8 days: collapsed.
    expect(
      launchOutcomeStatus({ nowSec: NOW, launchedTs: OLD, drawdownPct: 97, lastTradeTs: NOW - 8 * day, liquidityUsd: 5_000 }),
    ).toBe("collapsed");
    // 97% down AND liquidity gone, even if it traded today: collapsed.
    expect(
      launchOutcomeStatus({ nowSec: NOW, launchedTs: OLD, drawdownPct: 97, lastTradeTs: NOW - 3_600, liquidityUsd: 12 }),
    ).toBe("collapsed");
  });

  it("a dead-quiet pool without the drawdown is inactive, not collapsed", () => {
    expect(
      launchOutcomeStatus({ nowSec: NOW, launchedTs: OLD, drawdownPct: 40, lastTradeTs: NOW - 20 * day, liquidityUsd: 800 }),
    ).toBe("inactive");
  });

  it("unknowns degrade toward the mildest claim", () => {
    // No trade timestamp and no liquidity reading: nothing proves death.
    expect(
      launchOutcomeStatus({ nowSec: NOW, launchedTs: OLD, drawdownPct: 99, lastTradeTs: null, liquidityUsd: null }),
    ).toBe("active");
    // No price history at all: cannot be collapsed by definition.
    expect(
      launchOutcomeStatus({ nowSec: NOW, launchedTs: OLD, drawdownPct: null, lastTradeTs: NOW - 30 * day, liquidityUsd: 0 }),
    ).toBe("inactive");
  });

  it("a token inside the maturity window is young, not active — hours-old siblings must not vouch", () => {
    // Launched an hour ago, trading happily: young — it has proven nothing.
    expect(
      launchOutcomeStatus({ nowSec: NOW, launchedTs: NOW - 3_600, drawdownPct: 5, lastTradeTs: NOW - 60, liquidityUsd: 9_000 }),
    ).toBe("young");
    // Six days old: still young. Seven days: judged.
    expect(
      launchOutcomeStatus({ nowSec: NOW, launchedTs: NOW - 6 * day, drawdownPct: 5, lastTradeTs: NOW - 60, liquidityUsd: 9_000 }),
    ).toBe("young");
    expect(
      launchOutcomeStatus({ nowSec: NOW, launchedTs: NOW - 7 * day, drawdownPct: 5, lastTradeTs: NOW - 60, liquidityUsd: 9_000 }),
    ).toBe("active");
  });

  it("a rug collapses at any age — youth never shields a proven-dead token", () => {
    // Launched this morning, 99% down, liquidity pulled: collapsed, not young.
    expect(
      launchOutcomeStatus({ nowSec: NOW, launchedTs: NOW - 8 * 3_600, drawdownPct: 99, lastTradeTs: NOW - 3_600, liquidityUsd: 3 }),
    ).toBe("collapsed");
  });
});

describe("applyCollapseLatch — a collapse only heals through new on-chain life", () => {
  it("holds the collapse when a refresh recomputes softer WITHOUT fresh trades", () => {
    // The laundering path: dead token's candles aged out of the scan window,
    // recompute says 'inactive' (or even 'active') off null price data.
    for (const computed of ["inactive", "active", "young"] as const) {
      expect(
        applyCollapseLatch({
          priorStatus: "collapsed", computed,
          priorLastTradeTs: NOW - 20 * day, lastTradeTs: NOW - 20 * day,
        }),
      ).toBe("collapsed");
    }
    // No trade data at all on either side: still latched.
    expect(
      applyCollapseLatch({ priorStatus: "collapsed", computed: "inactive", priorLastTradeTs: NOW - 20 * day, lastTradeTs: null }),
    ).toBe("collapsed");
  });

  it("releases only when the token has traded since the collapse was recorded", () => {
    expect(
      applyCollapseLatch({
        priorStatus: "collapsed", computed: "active",
        priorLastTradeTs: NOW - 20 * day, lastTradeTs: NOW - 60,
      }),
    ).toBe("active");
  });

  it("never interferes with non-collapsed priors or a recomputed collapse", () => {
    expect(
      applyCollapseLatch({ priorStatus: "active", computed: "inactive", priorLastTradeTs: NOW - day, lastTradeTs: NOW - day }),
    ).toBe("inactive");
    expect(
      applyCollapseLatch({ priorStatus: null, computed: "young", priorLastTradeTs: null, lastTradeTs: NOW }),
    ).toBe("young");
    expect(
      applyCollapseLatch({ priorStatus: "collapsed", computed: "collapsed", priorLastTradeTs: NOW - 20 * day, lastTradeTs: NOW - 20 * day }),
    ).toBe("collapsed");
  });
});

describe("deployerTier — four words over prior-history counts", () => {
  it("no history is first-launch; one clean prior is STILL first-launch", () => {
    expect(deployerTier({ launches: 0, active: 0, collapsed: 0 })).toBe("first-launch");
    // One prior launch is not a track record — established requires two.
    expect(deployerTier({ launches: 1, active: 1, collapsed: 0 })).toBe("first-launch");
  });

  it("established needs two clean priors; one collapse makes it mixed", () => {
    expect(deployerTier({ launches: 2, active: 2, collapsed: 0 })).toBe("established");
    expect(deployerTier({ launches: 3, active: 2, collapsed: 1 })).toBe("mixed");
  });

  it("high-risk needs repeated collapses OUTNUMBERING the survivors", () => {
    expect(deployerTier({ launches: 3, active: 0, collapsed: 3 })).toBe("high-risk");
    expect(deployerTier({ launches: 5, active: 1, collapsed: 4 })).toBe("high-risk");
    // 2 collapsed but 3 alive: mixed — the survivors outnumber the failures.
    expect(deployerTier({ launches: 5, active: 3, collapsed: 2 })).toBe("mixed");
  });
});

describe("published criteria", () => {
  it("matches the module constants the status function actually uses", () => {
    expect(DEPLOYER_SCORE_CRITERIA).toEqual({
      collapseDrawdownPct: 95,
      collapseQuietDays: 7,
      collapseMinLiquidityUsd: 100,
      inactiveQuietDays: 14,
      maturityDays: 7,
    });
  });
});

describe("tierMatchesForAlert — an alert is a pushed claim, held to a stricter bar", () => {
  const view = (over: Partial<import("./deployerScore").DeployerHistoryView> = {}) => ({
    tier: "mixed" as const, launches: 3, active: 1, inactive: 1, collapsed: 1,
    totalPrior: 3, rawPrior: 3, ...over,
  });

  it("first-launch requires a TRULY empty record", () => {
    expect(tierMatchesForAlert(view({ tier: "first-launch", launches: 0, active: 0, inactive: 0, collapsed: 0, totalPrior: 0, rawPrior: 0 }), "first-launch")).toBe(true);
    // One clean prior tiers as first-launch but is NOT a first launch.
    expect(tierMatchesForAlert(view({ tier: "first-launch", launches: 1, active: 1, inactive: 0, collapsed: 0, totalPrior: 1, rawPrior: 1 }), "first-launch")).toBe(false);
    // All-young spam tiers as first-launch but has 9 prior tokens.
    expect(tierMatchesForAlert(view({ tier: "first-launch", launches: 0, active: 0, inactive: 0, collapsed: 0, totalPrior: 0, rawPrior: 9 }), "first-launch")).toBe(false);
  });

  it("established requires FULL coverage — partial clean pages nobody", () => {
    expect(tierMatchesForAlert(view({ tier: "established", launches: 4, active: 4, inactive: 0, collapsed: 0, totalPrior: 4 }), "established")).toBe(true);
    expect(tierMatchesForAlert(view({ tier: "established", launches: 2, active: 2, inactive: 0, collapsed: 0, totalPrior: 40 }), "established")).toBe(false);
  });

  it("collapse-driven tiers match as computed — undercounts only, never false accusations", () => {
    expect(tierMatchesForAlert(view({ tier: "high-risk", collapsed: 4, active: 1, inactive: 0, launches: 5, totalPrior: 40 }), "high-risk")).toBe(true);
    expect(tierMatchesForAlert(view(), "mixed")).toBe(true);
    expect(tierMatchesForAlert(view(), "high-risk")).toBe(false);
  });

  it("no history matches nothing", () => {
    expect(tierMatchesForAlert(null, "first-launch")).toBe(false);
    expect(tierMatchesForAlert(null, "high-risk")).toBe(false);
  });
});
