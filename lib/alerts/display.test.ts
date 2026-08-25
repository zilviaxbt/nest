/**
 * The Alerts Center's vocabulary over server DTOs.
 *
 * Two things are load-bearing enough to pin: the kind ⇄ condition translation
 * (a wrong params key is a 400 from a .strict() schema, and a wrong direction on
 * a snapshot condition is the same), and the fired-row reading of a payload the
 * evaluator wrote — including the one place where absolute and signed values
 * diverge, TOKEN_PCT_MOVE.
 */

import { describe, expect, it } from "vitest";

import {
  ALERT_KIND_LABELS,
  CONDITION_BY_KIND,
  alertKindOf,
  alertParamsFor,
  alertTargetName,
  alertValueText,
  currentValueText,
  defaultRepeatFor,
  deployerRecordClause,
  describeAlertCondition,
  poolMetrics,
  toFiredView,
  toRuleView,
} from "./display";
import type { AlertNotificationDto, AlertRuleDto } from "@/lib/alerts-shared/types";
import type { Pool } from "@/lib/types";

const TOKEN = "0x020bfc65b39a3d0b1e1a1b1c1d1e1f2021222324";

function makeRule(overrides: Partial<AlertRuleDto> = {}): AlertRuleDto {
  return {
    id: 1,
    owner: "0xAbC0000000000000000000000000000000000001",
    targetType: "TOKEN",
    target: TOKEN,
    condition: "TOKEN_PRICE_CROSS",
    params: { threshold: 0.005, direction: "above" },
    // Server-stored display name; null here so the fixtures keep exercising the
    // address fallbacks. See toRuleView for the read order.
    label: null,
    channels: ["INBOX"],
    enabled: true,
    oneShot: true,
    cooldownSec: 0,
    createdAt: 1_700_000_000,
    updatedAt: 1_700_000_000,
    createdBlock: 100,
    lastFiredAt: null,
    fireCount: 0,
    ...overrides,
  };
}

function makeNotification(overrides: Partial<AlertNotificationDto> = {}): AlertNotificationDto {
  return {
    id: 9,
    ruleId: 1,
    owner: "0xAbC0000000000000000000000000000000000001",
    condition: "TOKEN_PRICE_CROSS",
    firedAt: 1_700_000_500,
    blockNumber: 200,
    payload: {
      stream: "swaps",
      token: TOKEN.toUpperCase(),
      crossedTo: "above",
      threshold: 0.005,
      priceUsd: 0.0052,
    },
    read: false,
    ...overrides,
  };
}

describe("kind ⇄ condition", () => {
  it("maps each segmented-control id onto its backend condition and back", () => {
    for (const kind of ["price-cross", "pct-move", "volume-spike"] as const) {
      expect(alertKindOf(CONDITION_BY_KIND[kind])).toBe(kind);
      expect(ALERT_KIND_LABELS[kind]).toBeTruthy();
    }
  });

  it("has no words for a condition armed elsewhere", () => {
    expect(alertKindOf("WALLET_ANY_TX")).toBeNull();
  });

  it("sends direction ONLY with the price cross — the others are .strict()", () => {
    expect(alertParamsFor("price-cross", 0.005, "below")).toEqual({
      threshold: 0.005,
      direction: "below",
    });
    expect(alertParamsFor("pct-move", 25, "above")).toEqual({ percent: 25 });
    expect(alertParamsFor("volume-spike", 1_000, "above")).toEqual({ minUsd: 1_000 });
  });
});

describe("toRuleView", () => {
  it("reads a live rule: unix seconds become ms, the target lowercases", () => {
    const view = toRuleView(makeRule({ target: TOKEN.toUpperCase() }));
    expect(view.target).toBe(TOKEN);
    expect(view.createdAt).toBe(1_700_000_000_000);
    expect(view.threshold).toBe(0.005);
    expect(view.direction).toBe("above");
    expect(view.muted).toBe(false);
    expect(view.spent).toBe(false);
  });

  it("calls a disabled-and-never-fired rule muted, not spent", () => {
    const view = toRuleView(makeRule({ enabled: false }));
    expect(view.muted).toBe(true);
    expect(view.spent).toBe(false);
  });

  it("calls a fired one-shot spent — it lives in Fired as its notification", () => {
    const view = toRuleView(makeRule({ enabled: false, lastFiredAt: 1_700_000_500 }));
    expect(view.spent).toBe(true);
    expect(view.muted).toBe(false);
  });

  it("a muted REPEATING rule stays mute-able: firing never retires it", () => {
    const view = toRuleView(
      makeRule({ enabled: false, oneShot: false, lastFiredAt: 1_700_000_500 }),
    );
    expect(view.spent).toBe(false);
    expect(view.muted).toBe(true);
  });

  it("keeps a foreign condition's threshold null rather than guessing", () => {
    const view = toRuleView(makeRule({ condition: "WALLET_ANY_TX", params: {} }));
    expect(view.kind).toBeNull();
    expect(view.threshold).toBeNull();
    expect(describeAlertCondition(view)).toBe("WALLET_ANY_TX");
  });
});

describe("defaultRepeatFor", () => {
  it("opens follow-a-wallet and launch rules as REPEATING", () => {
    // Following a trader is a subscription. One-shot would retire the rule
    // after their very next trade while the Follow button promises "every
    // trade this wallet makes" — the feature would look broken after one fire.
    expect(defaultRepeatFor("wallet-trade")).toBe("repeat");
    expect(defaultRepeatFor("launch-deployer")).toBe("repeat");
    expect(defaultRepeatFor("launch-name")).toBe("repeat");
  });

  it("keeps threshold rules one-shot — a level is crossed once", () => {
    expect(defaultRepeatFor("price-cross")).toBe("once");
    expect(defaultRepeatFor("pct-move")).toBe("once");
    expect(defaultRepeatFor("volume-spike")).toBe("once");
  });
});

describe("wallet-trade fired rows — the follow-a-trader payoff", () => {
  const WALLET = "0xDEAD00000000000000000000000000000000BEEF";
  const PAIR = "0xPa1r000000000000000000000000000000000001".toLowerCase();
  const walletFire = (payload: Record<string, unknown>) =>
    toFiredView(
      makeNotification({
        condition: "WALLET_TRADE",
        payload: { stream: "swaps", wallet: WALLET, pair: PAIR, ...payload },
      }),
    );

  it("identifies the row by the WALLET being followed, not the token it traded", () => {
    // The rule is "follow this trader"; labelling the row with the token makes
    // an unlabelled follow look like a token alert.
    const view = walletFire({ side: "buy", token: TOKEN, tokenSymbol: "PEPE", amountUsd: 123 });
    expect(view.target).toBe(WALLET.toLowerCase());
  });

  it("states the trade size once, in the summary", () => {
    const view = walletFire({ side: "buy", token: TOKEN, tokenSymbol: "PEPE", amountUsd: 123 });
    expect(view.summary).toBe("Bought $123.00 of PEPE");
    // `value` renders under "at", which means PRICE for every other kind —
    // printing the size there said it twice and mislabelled it.
    expect(view.value).toBeNull();
  });

  it("points the Trade CTA at the side that actually fired, and offers the wallet", () => {
    expect(walletFire({ side: "sell", tokenSymbol: "PEPE" }).cta).toEqual([
      { href: `/pair/${PAIR}?swap=sell`, label: "Trade" },
      { href: `/explorer/address/${WALLET.toLowerCase()}`, label: "Wallet" },
    ]);
  });

  it("opens the pair without pre-picking a side when the side is unknown", () => {
    // Guessing "buy" under a row that says "Sold" is the one wrong default
    // that costs the reader money.
    expect(walletFire({ tokenSymbol: "PEPE" }).cta[0]).toEqual({
      href: `/pair/${PAIR}`,
      label: "Trade",
    });
  });

  it("degrades honestly when the swap could not be priced", () => {
    // No size clause invented, and an unresolved symbol falls back to the
    // address rather than a placeholder.
    const view = walletFire({ side: "sell", token: TOKEN });
    expect(view.summary).toBe("Sold of 0x020bfc…222324");
    expect(view.value).toBeNull();
  });
});

describe("toFiredView", () => {
  it("reads the swap-stream price cross", () => {
    const view = toFiredView(makeNotification());
    expect(view.kind).toBe("price-cross");
    expect(view.target).toBe(TOKEN);
    expect(view.firedAt).toBe(1_700_000_500_000);
    expect(view.value).toBe(0.0052);
    expect(view.direction).toBe("above");
  });

  it("prefers the SIGNED changePct over the absolute value a pct move matched", () => {
    const view = toFiredView(
      makeNotification({
        condition: "TOKEN_PCT_MOVE",
        payload: {
          stream: "token_listings",
          token: TOKEN,
          metric: "pct_move_24h",
          value: 40,
          threshold: 25,
          changePct: -40,
        },
      }),
    );
    expect(view.value).toBe(-40);
    expect(alertValueText("pct-move", view.value as number)).toContain("40");
  });

  it("falls back to the matched value when changePct is absent", () => {
    const view = toFiredView(
      makeNotification({
        condition: "TOKEN_PCT_MOVE",
        payload: { stream: "token_listings", token: TOKEN, value: 40, threshold: 25 },
      }),
    );
    expect(view.value).toBe(40);
  });

  it("reads the volume snapshot", () => {
    const view = toFiredView(
      makeNotification({
        condition: "TOKEN_VOLUME",
        payload: {
          stream: "token_listings",
          token: TOKEN,
          metric: "volume_24h_usd",
          value: 1_240_000,
          threshold: 1_000_000,
        },
      }),
    );
    expect(view.kind).toBe("volume-spike");
    expect(view.value).toBe(1_240_000);
    expect(describeAlertCondition(view)).toBe("24h volume ≥ $1.00M");
  });

  it("leaves an absent token null instead of inventing one", () => {
    const view = toFiredView(makeNotification({ payload: {} }));
    expect(view.target).toBeNull();
    expect(view.value).toBeNull();
  });
});

/**
 * The name a row shows. The server's label is the ONLY one that survives a
 * rotated pools cache, a second device, and — for a fired row — the deletion of
 * the rule it came from, so it is read first and never invented.
 */
describe("names", () => {
  it("carries the rule's stored label through, and null when it has none", () => {
    expect(toRuleView(makeRule({ label: "CASHCAT / WETH" })).label).toBe("CASHCAT / WETH");
    expect(toRuleView(makeRule()).label).toBeNull();
  });

  it("reads the fire's OWN copy of the label — the inbox has no rule join", () => {
    const labelled = toFiredView(
      makeNotification({ payload: { token: TOKEN, label: "CASHCAT / WETH" } }),
    );
    expect(labelled.label).toBe("CASHCAT / WETH");

    // An unlabelled rule omits the key entirely; anything non-string is not a name.
    expect(toFiredView(makeNotification({ payload: { token: TOKEN } })).label).toBeNull();
    expect(toFiredView(makeNotification({ payload: { token: TOKEN, label: 12 } })).label).toBeNull();
    expect(toFiredView(makeNotification({ payload: { token: TOKEN, label: "" } })).label).toBeNull();
  });

  it("falls back label → address → em dash, and never past it", () => {
    expect(alertTargetName("CASHCAT / WETH", TOKEN)).toBe("CASHCAT / WETH");
    expect(alertTargetName(null, TOKEN)).toMatch(/^0x020bfc/);
    expect(alertTargetName(null, null)).toBe("—");
  });
});

describe("sentences", () => {
  it("describes conditions in each kind's unit", () => {
    expect(describeAlertCondition(toRuleView(makeRule()))).toBe("Price ≥ $0.005000");
    expect(
      describeAlertCondition(
        toRuleView(makeRule({ params: { threshold: 1.5, direction: "below" } })),
      ),
    ).toBe("Price ≤ $1.50");
    expect(
      describeAlertCondition(
        toRuleView(makeRule({ condition: "TOKEN_PCT_MOVE", params: { percent: 7.5 } })),
      ),
    ).toBe("24h move ≥ 7.5%");
    expect(
      describeAlertCondition(
        toRuleView(makeRule({ condition: "TOKEN_PCT_MOVE", params: { percent: 25 } })),
      ),
    ).toBe("24h move ≥ 25%");
    expect(
      describeAlertCondition(
        toRuleView(makeRule({ condition: "TOKEN_VOLUME", params: { minUsd: 1_240_000 } })),
      ),
    ).toBe("24h volume ≥ $1.24M");
  });

  it("formats observed values in the alert's own unit", () => {
    expect(alertValueText("price-cross", 0.0052)).toBe("$0.005200");
    expect(alertValueText("pct-move", -15)).toBe("−15%");
    expect(alertValueText("volume-spike", 500_000)).toBe("$500.0K");
  });

  it("reads the live 'now' value from the shared pools cache", () => {
    const pool = {
      pool_name: TOKEN,
      price_usd: "0.0061",
      price_change_24h: 12.5,
      volume_24h_usd: 900_000,
    } as unknown as Pool;
    const metrics = poolMetrics(pool);
    expect(currentValueText(toRuleView(makeRule()), metrics)).toBe("$0.006100");
    expect(
      currentValueText(
        toRuleView(makeRule({ condition: "TOKEN_VOLUME", params: { minUsd: 1_000 } })),
        metrics,
      ),
    ).toBe("$900.0K");
  });

  it("shows no 'now' value for a pool this browser can't price, or a foreign condition", () => {
    expect(currentValueText(toRuleView(makeRule()), null)).toBeNull();
    expect(
      currentValueText(toRuleView(makeRule({ condition: "WALLET_ANY_TX", params: {} })), {
        price: 1,
        pct24h: 1,
        vol24h: 1,
      }),
    ).toBeNull();
  });
});

describe("launch kinds (§launch-alerts)", () => {
  const DEPLOYER = "0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed";
  const POOL = "0x1111111111111111111111111111111111111111";
  const nameRule = (params: Record<string, unknown>) =>
    makeRule({ condition: "LAUNCH_NAME_MATCH", targetType: "GLOBAL", target: "", params });
  const deployerRule = () =>
    makeRule({ condition: "LAUNCH_BY_DEPLOYER", targetType: "WALLET", target: DEPLOYER, params: {} });

  it("maps both launch kinds onto their conditions and builds their strict params", () => {
    expect(alertKindOf("LAUNCH_NAME_MATCH")).toBe("launch-name");
    expect(alertKindOf("LAUNCH_BY_DEPLOYER")).toBe("launch-deployer");
    expect(
      alertParamsFor("launch-name", 0, "above", { pattern: "moon", matchOn: "symbol" }),
    ).toEqual({ pattern: "moon", matchOn: "symbol" });
    // Deployer rules carry NO params — the wallet is the rule's target.
    expect(alertParamsFor("launch-deployer", 0, "above")).toEqual({});
  });

  it("a launch RULE describes itself from its params, matchOn-aware", () => {
    expect(describeAlertCondition(toRuleView(nameRule({ pattern: "moon", matchOn: "both" })))).toBe(
      'New launch name or symbol contains "moon"',
    );
    expect(describeAlertCondition(toRuleView(nameRule({ pattern: "moon", matchOn: "name" })))).toBe(
      'New launch name contains "moon"',
    );
    expect(describeAlertCondition(toRuleView(deployerRule()))).toBe(
      "Any new launch by this deployer",
    );
    // Unreadable params fall back to the raw condition key, never a guess.
    expect(describeAlertCondition(toRuleView(nameRule({})))).toBe("LAUNCH_NAME_MATCH");
  });

  it("a launch FIRE reads its sentence from the payload the evaluator wrote", () => {
    const named = toFiredView(
      makeNotification({
        condition: "LAUNCH_NAME_MATCH",
        payload: {
          stream: "launches",
          token: TOKEN,
          tokenSymbol: "PEPE",
          deployer: DEPLOYER,
          // The evaluator always writes the pool alongside the token.
          pool: POOL,
          padName: "Pons",
          pattern: "pep",
          matchedOn: "symbol",
        },
      }),
    );
    expect(named.kind).toBe("launch-name");
    expect(named.target).toBe(TOKEN);
    // Symbol AND address: half the coins on this chain share a name, so the
    // address is the only thing that says WHICH one just launched.
    expect(describeAlertCondition(named)).toBe(
      'Launch: PEPE 0x020bfc…222324 matched "pep" on Pons',
    );
    // ...and the row leads somewhere: the chart, plus the deployer's judged
    // RECORD page (every launch + outcome + Follow — not the raw explorer).
    expect(named.cta).toEqual([
      { href: `/pair/${POOL.toLowerCase()}`, label: "Chart" },
      { href: `/deployer/${DEPLOYER.toLowerCase()}`, label: "Deployer" },
    ]);

    // Unresolved symbol → shortened token address; unknown pad → clause drops.
    const bare = toFiredView(
      makeNotification({
        condition: "LAUNCH_NAME_MATCH",
        payload: { stream: "launches", token: TOKEN, pattern: "pep", padName: null },
      }),
    );
    expect(describeAlertCondition(bare)).toMatch(/^Launch: 0x020bfc.+ matched "pep"$/);

    const byDeployer = toFiredView(
      makeNotification({
        condition: "LAUNCH_BY_DEPLOYER",
        payload: { stream: "launches", token: TOKEN, deployer: DEPLOYER, padName: "Party" },
      }),
    );
    expect(describeAlertCondition(byDeployer)).toMatch(/^New launch by 0x5aaeb6.+ on Party$/);
  });

  it("launch kinds carry no numeric value and no live 'now' reading", () => {
    const view = toFiredView(
      makeNotification({
        condition: "LAUNCH_NAME_MATCH",
        payload: { stream: "launches", token: TOKEN, pattern: "pep" },
      }),
    );
    expect(view.value).toBeNull();
    expect(
      currentValueText(toRuleView(nameRule({ pattern: "moon", matchOn: "both" })), {
        price: 1,
        pct24h: 1,
        vol24h: 1,
      }),
    ).toBeNull();
  });
});

describe("deployerRecordClause — the fire-time stamp as a sentence", () => {
  const stamp = (over: Record<string, unknown> = {}) => ({
    deployerTier: "mixed", deployerJudged: 4, deployerActive: 3,
    deployerInactive: 0, deployerCollapsed: 1, deployerTotalPrior: 4,
    deployerRawPrior: 5, ...over,
  });

  it("covered records state the fraction — a provable 0 included", () => {
    expect(deployerRecordClause(stamp())).toBe(" — deployer record: 1/4 prior collapsed");
    expect(
      deployerRecordClause(stamp({ deployerCollapsed: 0, deployerTier: "established" })),
    ).toBe(" — deployer record: 0/4 prior collapsed");
  });

  it("a truly empty record reads first launch; all-young reads unjudged", () => {
    expect(
      deployerRecordClause(stamp({ deployerJudged: 0, deployerCollapsed: 0, deployerTotalPrior: 0, deployerRawPrior: 0 })),
    ).toBe(" — deployer's first launch");
    expect(
      deployerRecordClause(stamp({ deployerJudged: 0, deployerCollapsed: 0, deployerTotalPrior: 0, deployerRawPrior: 3 })),
    ).toBe(" — deployer has 3 tokens under 7 days old, unjudged");
  });

  it("incomplete scoring may state a collapse floor, never cleanliness", () => {
    expect(
      deployerRecordClause(stamp({ deployerJudged: 2, deployerCollapsed: 2, deployerTotalPrior: 40 })),
    ).toBe(" — deployer record: ≥2 collapsed (scoring incomplete)");
    expect(
      deployerRecordClause(stamp({ deployerJudged: 2, deployerCollapsed: 0, deployerTotalPrior: 40 })),
    ).toBe("");
  });

  it("an absent or malformed stamp renders nothing — never a guess", () => {
    expect(deployerRecordClause({})).toBe("");
    expect(deployerRecordClause({ deployerJudged: "4", deployerCollapsed: 1 })).toBe("");
    expect(deployerRecordClause(stamp({ deployerCollapsed: -1 }))).toBe("");
  });
});

describe("launch-tier sentences", () => {
  it("rule rows state the subscription in tier words", () => {
    const view = toRuleView({
      id: 9, condition: "LAUNCH_BY_DEPLOYER_TIER", target: "", label: null,
      params: { tiers: ["high-risk", "mixed"] }, enabled: true, oneShot: false,
      createdAt: 1000, lastFiredAt: null, fireCount: 0,
    } as never);
    expect(view.kind).toBe("launch-tier");
    expect(view.summary).toBe("Any launch by a high-risk or mixed-record deployer");
  });

  it("fired rows lead with the matched tier AT FIRE TIME and carry the record clause", () => {
    const view = toFiredView({
      id: 1, ruleId: 9, condition: "LAUNCH_BY_DEPLOYER_TIER", firedAt: 1000, read: false,
      payload: {
        stream: "launches", token: "0x00000000000000000000000000000000000000aa",
        tokenSymbol: "PEPE", padName: "Pons", matchedTier: "high-risk",
        deployerTier: "high-risk", deployerJudged: 5, deployerActive: 1,
        deployerInactive: 0, deployerCollapsed: 4, deployerTotalPrior: 5, deployerRawPrior: 6,
        pool: "0x00000000000000000000000000000000000000bb",
        deployer: "0x00000000000000000000000000000000000000cc",
      },
    } as never);
    expect(view.summary).toContain("High-risk deployer launched PEPE");
    expect(view.summary).toContain("on Pons");
    expect(view.summary).toContain("deployer record: 4/5 prior collapsed");
    // CTA: chart + the deployer the row is about.
    expect(view.cta.some((c) => c.label === "Deployer")).toBe(true);
  });
});
