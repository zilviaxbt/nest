import { describe, expect, it } from "vitest";

import {
  DEPLOYER_SCORE_CRITERIA,
  deployerTier,
  launchOutcomeStatus,
} from "./deployerScore";

const NOW = 1_800_000_000;
const day = 86_400;

describe("launchOutcomeStatus — named for what the chain shows", () => {
  it("collapsed needs BOTH the price collapse and the death signal", () => {
    // 97% down but still trading with liquidity: not collapsed — a coin can
    // crater and live. Behaviour, not a verdict.
    expect(
      launchOutcomeStatus({ nowSec: NOW, drawdownPct: 97, lastTradeTs: NOW - day, liquidityUsd: 5_000 }),
    ).toBe("active");
    // 97% down AND quiet for 8 days: collapsed.
    expect(
      launchOutcomeStatus({ nowSec: NOW, drawdownPct: 97, lastTradeTs: NOW - 8 * day, liquidityUsd: 5_000 }),
    ).toBe("collapsed");
    // 97% down AND liquidity gone, even if it traded today: collapsed.
    expect(
      launchOutcomeStatus({ nowSec: NOW, drawdownPct: 97, lastTradeTs: NOW - 3_600, liquidityUsd: 12 }),
    ).toBe("collapsed");
  });

  it("a dead-quiet pool without the drawdown is inactive, not collapsed", () => {
    expect(
      launchOutcomeStatus({ nowSec: NOW, drawdownPct: 40, lastTradeTs: NOW - 20 * day, liquidityUsd: 800 }),
    ).toBe("inactive");
  });

  it("unknowns degrade toward the mildest claim", () => {
    // No trade timestamp and no liquidity reading: nothing proves death.
    expect(
      launchOutcomeStatus({ nowSec: NOW, drawdownPct: 99, lastTradeTs: null, liquidityUsd: null }),
    ).toBe("active");
    // No price history at all: cannot be collapsed by definition.
    expect(
      launchOutcomeStatus({ nowSec: NOW, drawdownPct: null, lastTradeTs: NOW - 30 * day, liquidityUsd: 0 }),
    ).toBe("inactive");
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
    });
  });
});
