import { describe, expect, it } from "vitest";

import {
  ALERT_CONDITIONS,
  ALERT_CONDITION_TARGET_TYPE,
  ALERT_COOLDOWN_MAX_SEC,
  ALERT_LABEL_MAX_LEN,
  ALERT_LAUNCH_PATTERN_MAX_LEN,
  alertInboxReadSchema,
  alertRuleCreateSchema,
  alertRulePatchSchema,
  isChecksumAddress,
  scrubAlertLabel,
  validateAlertParams,
  validateAlertTarget,
} from "./schemas";

/** Same address in its three interesting forms. */
const LOWER = "0x1f9840a85d5af5bf1d1762f925bdaddc4201f984";
const CHECKSUM = "0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984";
const OWNER = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";

describe("condition registry", () => {
  it("carries the shipped conditions, and every one of them declares a target type", () => {
    expect([...ALERT_CONDITIONS]).toEqual([
      "WALLET_ANY_TX",
      // Follow-a-trader (competitive mandate): swaps-only by the watched wallet.
      "WALLET_TRADE",
      "TOKEN_WHALE_TRADE",
      "TOKEN_PRICE_CROSS",
      // The Alerts Center's other two condition types, server-side: level tests
      // over the token_listings rollup rather than the swap stream.
      "TOKEN_PCT_MOVE",
      "TOKEN_VOLUME",
      // Launch alerts (§launch-alerts): event conditions over the launches table.
      "LAUNCH_NAME_MATCH",
      "LAUNCH_BY_DEPLOYER",
      "LAUNCH_BY_DEPLOYER_TIER",
      // NFT alerts (owner mandate 2026-08-27): floor snapshot + sale events.
      "NFT_FLOOR_LEVEL",
      "NFT_SALE_OVER",
      "NFT_TOKEN_SALE",
    ]);
    for (const condition of ALERT_CONDITIONS) {
      expect(ALERT_CONDITION_TARGET_TYPE[condition]).toMatch(/^(WALLET|TOKEN|GLOBAL)$/);
    }
    // The wallet condition watches a wallet; every token condition watches tokens.
    expect(ALERT_CONDITION_TARGET_TYPE.WALLET_ANY_TX).toBe("WALLET");
    expect(ALERT_CONDITION_TARGET_TYPE.WALLET_TRADE).toBe("WALLET");
    expect(ALERT_CONDITION_TARGET_TYPE.TOKEN_WHALE_TRADE).toBe("TOKEN");
    expect(ALERT_CONDITION_TARGET_TYPE.TOKEN_PRICE_CROSS).toBe("TOKEN");
    expect(ALERT_CONDITION_TARGET_TYPE.TOKEN_PCT_MOVE).toBe("TOKEN");
    expect(ALERT_CONDITION_TARGET_TYPE.TOKEN_VOLUME).toBe("TOKEN");
    // Name rules watch EVERY launch (GLOBAL, target ''); deployer rules watch
    // the deployer's wallet.
    expect(ALERT_CONDITION_TARGET_TYPE.LAUNCH_NAME_MATCH).toBe("GLOBAL");
    expect(ALERT_CONDITION_TARGET_TYPE.LAUNCH_BY_DEPLOYER).toBe("WALLET");
    // NFT rules watch a collection CONTRACT — an address, so TOKEN type.
    expect(ALERT_CONDITION_TARGET_TYPE.NFT_FLOOR_LEVEL).toBe("TOKEN");
    expect(ALERT_CONDITION_TARGET_TYPE.NFT_SALE_OVER).toBe("TOKEN");
    expect(ALERT_CONDITION_TARGET_TYPE.NFT_TOKEN_SALE).toBe("TOKEN");
  });
});

describe("nft condition params (parity fixtures — mirrored in backend params.test.ts)", () => {
  it("NFT_FLOOR_LEVEL: positive ETH threshold + REQUIRED direction", () => {
    expect(
      validateAlertParams("NFT_FLOOR_LEVEL", { thresholdNative: 0.5, direction: "below" }),
    ).toEqual({ ok: true, params: { thresholdNative: 0.5, direction: "below" } });
    // Direction is never defaulted — a floor alert without one is a guess.
    expect(validateAlertParams("NFT_FLOOR_LEVEL", { thresholdNative: 0.5 }).ok).toBe(false);
    for (const thresholdNative of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        validateAlertParams("NFT_FLOOR_LEVEL", { thresholdNative, direction: "above" }).ok,
      ).toBe(false);
    }
    expect(
      validateAlertParams("NFT_FLOOR_LEVEL", {
        thresholdNative: 1,
        direction: "above",
        extra: 1,
      }).ok,
    ).toBe(false);
  });

  it("NFT_SALE_OVER: one positive minNative, nothing else", () => {
    expect(validateAlertParams("NFT_SALE_OVER", { minNative: 2 })).toEqual({
      ok: true,
      params: { minNative: 2 },
    });
    for (const minNative of [0, -0.1, Number.NaN, "2"]) {
      expect(validateAlertParams("NFT_SALE_OVER", { minNative }).ok).toBe(false);
    }
  });

  it("NFT_TOKEN_SALE: decimal digits only, leading zeros stripped", () => {
    expect(validateAlertParams("NFT_TOKEN_SALE", { tokenId: "007" })).toEqual({
      ok: true,
      params: { tokenId: "7" },
    });
    // "0" must survive the strip — it is a real token id.
    expect(validateAlertParams("NFT_TOKEN_SALE", { tokenId: "0" })).toEqual({
      ok: true,
      params: { tokenId: "0" },
    });
    for (const tokenId of ["", "0x12", "12a", "1 2", 7, "9".repeat(79)]) {
      expect(validateAlertParams("NFT_TOKEN_SALE", { tokenId }).ok).toBe(false);
    }
  });
});

describe("launch condition params (§launch-alerts)", () => {
  // PARITY FIXTURES with backend/src/alerts/params.test.ts.
  it("LAUNCH_NAME_MATCH: a trimmed literal pattern with matchOn defaulting to both", () => {
    expect(validateAlertParams("LAUNCH_NAME_MATCH", { pattern: "moon" })).toEqual({
      ok: true,
      params: { pattern: "moon", matchOn: "both" },
    });
    expect(validateAlertParams("LAUNCH_NAME_MATCH", { pattern: "  moon " })).toEqual({
      ok: true,
      params: { pattern: "moon", matchOn: "both" },
    });
    for (const matchOn of ["name", "symbol", "both"]) {
      expect(validateAlertParams("LAUNCH_NAME_MATCH", { pattern: "moon", matchOn })).toEqual({
        ok: true,
        params: { pattern: "moon", matchOn },
      });
    }
    // SUBSTRING ONLY: regex/glob metacharacters are stored as literal text —
    // there is no syntax for a pattern to have.
    expect(validateAlertParams("LAUNCH_NAME_MATCH", { pattern: ".*" })).toEqual({
      ok: true,
      params: { pattern: ".*", matchOn: "both" },
    });
  });

  it("LAUNCH_BY_DEPLOYER_TIER: a deduped sorted subset of the four tier words, never empty", () => {
    // PARITY FIXTURES with backend/src/alerts/params.test.ts (§launch-alerts).
    expect(validateAlertParams("LAUNCH_BY_DEPLOYER_TIER", { tiers: ["high-risk", "mixed"] })).toEqual({
      ok: true,
      params: { tiers: ["high-risk", "mixed"] },
    });
    expect(
      validateAlertParams("LAUNCH_BY_DEPLOYER_TIER", { tiers: ["mixed", "high-risk", "mixed"] }),
    ).toEqual({ ok: true, params: { tiers: ["high-risk", "mixed"] } });
    expect(
      validateAlertParams("LAUNCH_BY_DEPLOYER_TIER", {
        tiers: ["first-launch", "established", "mixed", "high-risk"],
      }).ok,
    ).toBe(true);
    expect(validateAlertParams("LAUNCH_BY_DEPLOYER_TIER", { tiers: [] }).ok).toBe(false);
    expect(validateAlertParams("LAUNCH_BY_DEPLOYER_TIER", { tiers: ["scammer"] }).ok).toBe(false);
    expect(validateAlertParams("LAUNCH_BY_DEPLOYER_TIER", { tiers: [42] }).ok).toBe(false);
    expect(validateAlertParams("LAUNCH_BY_DEPLOYER_TIER", {}).ok).toBe(false);
    expect(
      validateAlertParams("LAUNCH_BY_DEPLOYER_TIER", { tiers: ["mixed"], extra: 1 }).ok,
    ).toBe(false);
  });

  it("LAUNCH_NAME_MATCH: rejects empty, whitespace-only, over-long and non-string patterns", () => {
    for (const pattern of ["", "   ", 42, null, undefined, ["moon"]]) {
      expect(validateAlertParams("LAUNCH_NAME_MATCH", { pattern }).ok).toBe(false);
    }
    // The cap applies to the RAW string (zod's .max() runs before the trim
    // transform): 64 raw chars pass, 65 fail — even when trimming would land
    // under the cap. The backend mirror checks raw length for exact parity.
    expect(
      validateAlertParams("LAUNCH_NAME_MATCH", { pattern: "a".repeat(ALERT_LAUNCH_PATTERN_MAX_LEN) })
        .ok,
    ).toBe(true);
    expect(
      validateAlertParams("LAUNCH_NAME_MATCH", {
        pattern: "a".repeat(ALERT_LAUNCH_PATTERN_MAX_LEN + 1),
      }).ok,
    ).toBe(false);
    expect(
      validateAlertParams("LAUNCH_NAME_MATCH", {
        pattern: "a".repeat(ALERT_LAUNCH_PATTERN_MAX_LEN) + " ",
      }).ok,
    ).toBe(false);
  });

  it("LAUNCH_NAME_MATCH: an explicit null matchOn is a refusal, not the default", () => {
    // PARITY FIXTURE — zod's .default() fires on undefined ONLY, same as
    // TOKEN_WHALE_TRADE's side.
    const result = validateAlertParams("LAUNCH_NAME_MATCH", { pattern: "moon", matchOn: null });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/^params\.matchOn: /);
    expect(
      validateAlertParams("LAUNCH_NAME_MATCH", { pattern: "moon", matchOn: undefined }),
    ).toEqual({ ok: true, params: { pattern: "moon", matchOn: "both" } });
    expect(validateAlertParams("LAUNCH_NAME_MATCH", { pattern: "moon", matchOn: "regex" }).ok).toBe(
      false,
    );
    expect(validateAlertParams("LAUNCH_NAME_MATCH", { pattern: "moon", extra: 1 }).ok).toBe(false);
  });

  it("LAUNCH_BY_DEPLOYER: takes nothing — the deployer wallet is the TARGET", () => {
    expect(validateAlertParams("LAUNCH_BY_DEPLOYER", {})).toEqual({ ok: true, params: {} });
    expect(validateAlertParams("LAUNCH_BY_DEPLOYER", undefined)).toEqual({ ok: true, params: {} });
    expect(validateAlertParams("LAUNCH_BY_DEPLOYER", { pattern: "x" }).ok).toBe(false);
  });

  it("LAUNCH_BY_DEPLOYER watches a wallet; LAUNCH_NAME_MATCH is GLOBAL with target ''", () => {
    expect(validateAlertTarget("LAUNCH_BY_DEPLOYER", CHECKSUM)).toEqual({
      ok: true,
      targetType: "WALLET",
      target: LOWER,
    });
    for (const empty of ["", "   ", null, undefined]) {
      expect(validateAlertTarget("LAUNCH_NAME_MATCH", empty)).toEqual({
        ok: true,
        targetType: "GLOBAL",
        target: "",
      });
    }
    // A GLOBAL rule given a target is a mistake, refused rather than dropped.
    expect(validateAlertTarget("LAUNCH_NAME_MATCH", LOWER).ok).toBe(false);
    expect(validateAlertTarget("LAUNCH_NAME_MATCH", 42).ok).toBe(false);
  });
});

describe("snapshot condition params", () => {
  it("TOKEN_PCT_MOVE: one positive percent, nothing else", () => {
    expect(validateAlertParams("TOKEN_PCT_MOVE", { percent: 25 })).toEqual({
      ok: true,
      params: { percent: 25 },
    });
    for (const percent of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, "25", null, undefined]) {
      expect(validateAlertParams("TOKEN_PCT_MOVE", { percent }).ok).toBe(false);
    }
    // No direction knob: the condition matches |Δ24h|, both ways.
    expect(validateAlertParams("TOKEN_PCT_MOVE", { percent: 25, direction: "above" }).ok).toBe(
      false,
    );
  });

  it("TOKEN_VOLUME: one positive minUsd, nothing else", () => {
    expect(validateAlertParams("TOKEN_VOLUME", { minUsd: 50_000 })).toEqual({
      ok: true,
      params: { minUsd: 50_000 },
    });
    for (const minUsd of [0, -1, Number.NaN, "50000", null, undefined]) {
      expect(validateAlertParams("TOKEN_VOLUME", { minUsd }).ok).toBe(false);
    }
    expect(validateAlertParams("TOKEN_VOLUME", { minUsd: 1, side: "buy" }).ok).toBe(false);
  });

  it("both watch a token address", () => {
    expect(validateAlertTarget("TOKEN_PCT_MOVE", CHECKSUM)).toEqual({
      ok: true,
      targetType: "TOKEN",
      target: LOWER,
    });
    expect(validateAlertTarget("TOKEN_VOLUME", LOWER)).toEqual({
      ok: true,
      targetType: "TOKEN",
      target: LOWER,
    });
  });
});

describe("isChecksumAddress", () => {
  it("accepts all-lowercase hex (no checksum to disagree with)", () => {
    expect(isChecksumAddress(LOWER)).toBe(true);
    expect(isChecksumAddress("0x" + "0".repeat(40))).toBe(true);
  });

  it("accepts mixed case only when it matches EIP-55 exactly", () => {
    expect(isChecksumAddress(CHECKSUM)).toBe(true);
    // One character's case flipped — a typo'd paste, not this address.
    expect(isChecksumAddress(CHECKSUM.replace("F984", "f984"))).toBe(false);
  });

  it("rejects all-uppercase hex — it is mixed case that matches no checksum", () => {
    expect(isChecksumAddress("0x" + LOWER.slice(2).toUpperCase())).toBe(false);
  });

  it("rejects anything that is not a 20-byte 0x-prefixed hex string", () => {
    for (const bad of [
      "",
      "0x",
      LOWER.slice(0, 41), // one nibble short
      LOWER + "0", // one nibble long
      LOWER.slice(2), // missing 0x
      "0xzz9840a85d5af5bf1d1762f925bdaddc4201f984",
      "NESTUSDC",
      " " + LOWER,
    ]) {
      expect(isChecksumAddress(bad)).toBe(false);
    }
  });
});

describe("validateAlertParams — WALLET_ANY_TX", () => {
  it("takes nothing and normalizes absent params to {}", () => {
    expect(validateAlertParams("WALLET_ANY_TX", {})).toEqual({ ok: true, params: {} });
    expect(validateAlertParams("WALLET_ANY_TX", undefined)).toEqual({ ok: true, params: {} });
    expect(validateAlertParams("WALLET_ANY_TX", null)).toEqual({ ok: true, params: {} });
  });

  it("WALLET_TRADE mirrors it exactly (parity with the zod-free backend mirror)", () => {
    expect(validateAlertParams("WALLET_TRADE", {})).toEqual({ ok: true, params: {} });
    expect(validateAlertParams("WALLET_TRADE", undefined)).toEqual({ ok: true, params: {} });
    expect(validateAlertParams("WALLET_TRADE", { side: "buy" }).ok).toBe(false);
  });

  it("is strict — a parameter it does not have is a refusal, not a shrug", () => {
    const result = validateAlertParams("WALLET_ANY_TX", { minUsd: 10 });
    expect(result.ok).toBe(false);
  });
});

describe("validateAlertParams — TOKEN_WHALE_TRADE", () => {
  it("accepts a positive minUsd and defaults side to both", () => {
    expect(validateAlertParams("TOKEN_WHALE_TRADE", { minUsd: 10_000 })).toEqual({
      ok: true,
      params: { minUsd: 10_000, side: "both" },
    });
  });

  it("keeps an explicit side from the enum", () => {
    for (const side of ["buy", "sell", "both"] as const) {
      expect(validateAlertParams("TOKEN_WHALE_TRADE", { minUsd: 1, side })).toEqual({
        ok: true,
        params: { minUsd: 1, side },
      });
    }
  });

  it("refuses a minUsd that is not a positive finite number", () => {
    for (const minUsd of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "10000", null]) {
      const result = validateAlertParams("TOKEN_WHALE_TRADE", { minUsd });
      expect(result.ok, `minUsd=${String(minUsd)}`).toBe(false);
      if (!result.ok) expect(result.error).toMatch(/^params\.minUsd: /);
    }
    // Missing entirely is also a refusal — as is an absent params object, which
    // normalizes to {} on both sides (parity fixture for the `?? {}` default).
    expect(validateAlertParams("TOKEN_WHALE_TRADE", {}).ok).toBe(false);
    expect(validateAlertParams("TOKEN_WHALE_TRADE", null).ok).toBe(false);
    expect(validateAlertParams("TOKEN_WHALE_TRADE", undefined).ok).toBe(false);
  });

  it("refuses an explicit null side — absent means default, null means nothing", () => {
    // PARITY FIXTURE. zod's .default() fires on undefined ONLY, so null is a
    // refusal here; the backend mirror must check `=== undefined`, not `??`.
    const result = validateAlertParams("TOKEN_WHALE_TRADE", { minUsd: 1, side: null });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/^params\.side: /);
    // Absent and explicitly-undefined both take the default.
    expect(validateAlertParams("TOKEN_WHALE_TRADE", { minUsd: 1, side: undefined })).toEqual({
      ok: true,
      params: { minUsd: 1, side: "both" },
    });
  });

  it("refuses a side outside the enum and any unknown key", () => {
    expect(validateAlertParams("TOKEN_WHALE_TRADE", { minUsd: 1, side: "long" }).ok).toBe(false);
    expect(validateAlertParams("TOKEN_WHALE_TRADE", { minUsd: 1, channels: ["EMAIL"] }).ok).toBe(
      false,
    );
  });
});

describe("validateAlertParams — TOKEN_PRICE_CROSS", () => {
  it("accepts a positive threshold with a direction", () => {
    expect(validateAlertParams("TOKEN_PRICE_CROSS", { threshold: 0.0042, direction: "below" })).toEqual(
      { ok: true, params: { threshold: 0.0042, direction: "below" } },
    );
    expect(validateAlertParams("TOKEN_PRICE_CROSS", { threshold: 1, direction: "above" }).ok).toBe(
      true,
    );
  });

  it("requires the direction — there is no default side to cross to", () => {
    const result = validateAlertParams("TOKEN_PRICE_CROSS", { threshold: 1 });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/^params\.direction: /);
  });

  it("refuses a non-positive threshold and a direction outside the enum", () => {
    expect(validateAlertParams("TOKEN_PRICE_CROSS", { threshold: 0, direction: "above" }).ok).toBe(
      false,
    );
    expect(validateAlertParams("TOKEN_PRICE_CROSS", { threshold: -1, direction: "above" }).ok).toBe(
      false,
    );
    expect(
      validateAlertParams("TOKEN_PRICE_CROSS", { threshold: 1, direction: "sideways" }).ok,
    ).toBe(false);
  });
});

describe("validateAlertParams / validateAlertTarget — unknown conditions", () => {
  it("name the condition rather than guessing a schema for it", () => {
    const params = validateAlertParams("TOKEN_RUG_PULL", {});
    expect(params).toEqual({ ok: false, error: "unknown condition: TOKEN_RUG_PULL" });
    const target = validateAlertTarget("TOKEN_RUG_PULL", LOWER);
    expect(target).toEqual({ ok: false, error: "unknown condition: TOKEN_RUG_PULL" });
  });
});

describe("validateAlertTarget", () => {
  it("stores lowercase whatever casing was pasted", () => {
    expect(validateAlertTarget("TOKEN_WHALE_TRADE", CHECKSUM)).toEqual({
      ok: true,
      targetType: "TOKEN",
      target: LOWER,
    });
    expect(validateAlertTarget("WALLET_ANY_TX", LOWER)).toEqual({
      ok: true,
      targetType: "WALLET",
      target: LOWER,
    });
  });

  it("names the kind of address it wanted when the paste is garbage", () => {
    const wallet = validateAlertTarget("WALLET_ANY_TX", "not-an-address");
    expect(wallet).toEqual({
      ok: false,
      error: "target must be a valid wallet address (bad checksum?)",
    });
    const token = validateAlertTarget("TOKEN_PRICE_CROSS", CHECKSUM.replace("F984", "f984"));
    expect(token).toEqual({
      ok: false,
      error: "target must be a valid token address (bad checksum?)",
    });
  });

  it("refuses non-strings without throwing", () => {
    for (const bad of [undefined, null, 42, {}, [LOWER]]) {
      expect(validateAlertTarget("WALLET_ANY_TX", bad).ok).toBe(false);
    }
  });
});

describe("alertRuleCreateSchema", () => {
  const base = { owner: OWNER, condition: "WALLET_ANY_TX", target: LOWER };

  it("accepts the minimal body and defaults params to {}", () => {
    const parsed = alertRuleCreateSchema.safeParse(base);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.params).toEqual({});
      expect(parsed.data.cooldownSec).toBeUndefined();
      expect(parsed.data.oneShot).toBeUndefined();
      expect(parsed.data.enabled).toBeUndefined();
    }
  });

  it("rejects a channels field — v1 delivery is inbox-only, so the key does not exist", () => {
    const parsed = alertRuleCreateSchema.safeParse({ ...base, channels: ["INBOX"] });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues.some((i) => i.code === "unrecognized_keys")).toBe(true);
    }
  });

  it("rejects an unknown condition and a non-address owner", () => {
    expect(alertRuleCreateSchema.safeParse({ ...base, condition: "TOKEN_RUG_PULL" }).success).toBe(
      false,
    );
    expect(alertRuleCreateSchema.safeParse({ ...base, owner: "nest.eth" }).success).toBe(false);
    // A mixed-case owner that fails its checksum is rejected too.
    expect(
      alertRuleCreateSchema.safeParse({ ...base, owner: OWNER.replace("Cc2", "CC2") }).success,
    ).toBe(false);
  });

  it("bounds cooldownSec to whole seconds within a week", () => {
    expect(alertRuleCreateSchema.safeParse({ ...base, cooldownSec: 0 }).success).toBe(true);
    expect(
      alertRuleCreateSchema.safeParse({ ...base, cooldownSec: ALERT_COOLDOWN_MAX_SEC }).success,
    ).toBe(true);
    expect(
      alertRuleCreateSchema.safeParse({ ...base, cooldownSec: ALERT_COOLDOWN_MAX_SEC + 1 }).success,
    ).toBe(false);
    expect(alertRuleCreateSchema.safeParse({ ...base, cooldownSec: -1 }).success).toBe(false);
    expect(alertRuleCreateSchema.safeParse({ ...base, cooldownSec: 30.5 }).success).toBe(false);
  });

  it("carries the picker's display name, scrubbed — it is what keeps a row off hex", () => {
    // PARITY FIXTURE with backend/src/alerts/params.ts (validateAlertLabel).
    const parsed = alertRuleCreateSchema.safeParse({ ...base, label: "  CASHCAT / WETH  " });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.label).toBe("CASHCAT / WETH");
    // Absent stays absent (the BFF omits the field rather than sending null).
    const bare = alertRuleCreateSchema.safeParse(base);
    expect(bare.success && bare.data.label).toBeUndefined();
    // Explicit null is "no name", not an error.
    const nulled = alertRuleCreateSchema.safeParse({ ...base, label: null });
    expect(nulled.success).toBe(true);
    if (nulled.success) expect(nulled.data.label).toBeNull();
    // A non-string is a refusal — a number is not a name.
    expect(alertRuleCreateSchema.safeParse({ ...base, label: 42 }).success).toBe(false);
  });

  it("bounds the target string but leaves its meaning to the registry", () => {
    // Empty is legal STRUCTURE since launch alerts: GLOBAL conditions carry
    // target '' — validateAlertTarget refuses '' for the non-GLOBAL ones.
    expect(alertRuleCreateSchema.safeParse({ ...base, target: "" }).success).toBe(true);
    expect(alertRuleCreateSchema.safeParse({ ...base, target: "x".repeat(65) }).success).toBe(false);
    // Structurally fine here; validateAlertTarget is what refuses it later.
    expect(alertRuleCreateSchema.safeParse({ ...base, target: "not-an-address" }).success).toBe(
      true,
    );
    expect(validateAlertTarget("WALLET_ANY_TX", "").ok).toBe(false);
  });
});

/**
 * PARITY FIXTURES for the label scrub. The backend re-scrubs every stored
 * label with its own copy (backend/src/alerts/params.ts) and params.test.ts
 * pins these same inputs to these same outputs — display text crosses the wire
 * twice and must mean exactly one thing.
 */
describe("scrubAlertLabel", () => {
  // Built from code points so the fixture text stays plain ASCII in source.
  const CONTROLS = String.fromCharCode(0x00, 0x07, 0x1b, 0x7f);
  const RTL_OVERRIDE = String.fromCharCode(0x202e);
  const ZERO_WIDTH = String.fromCharCode(0x200b);

  it("keeps an ordinary pair name untouched", () => {
    expect(scrubAlertLabel("CASHCAT / WETH")).toBe("CASHCAT / WETH");
  });

  it("strips controls, zero-width padding and bidi overrides", () => {
    expect(scrubAlertLabel(`CASH${CONTROLS}CAT`)).toBe("CASHCAT");
    expect(scrubAlertLabel(`${ZERO_WIDTH}${ZERO_WIDTH}WETH`)).toBe("WETH");
    // The one that rewrites a whole row of a list around it.
    expect(scrubAlertLabel(`${RTL_OVERRIDE}CASHCAT`)).toBe("CASHCAT");
  });

  it("collapses whitespace runs (newlines included) and trims", () => {
    expect(scrubAlertLabel("  CASHCAT \n\t  / WETH  ")).toBe("CASHCAT / WETH");
  });

  it("caps at ALERT_LABEL_MAX_LEN instead of refusing a long name", () => {
    const long = "A".repeat(ALERT_LABEL_MAX_LEN + 40);
    expect(scrubAlertLabel(long)).toHaveLength(ALERT_LABEL_MAX_LEN);
  });

  it("counts code points, so an emoji is never cut in half", () => {
    // 40 astral characters: a UTF-16 slice would leave a lone surrogate.
    const emoji = String.fromCodePoint(0x1f680).repeat(40);
    const out = scrubAlertLabel(emoji) ?? "";
    expect([...out]).toHaveLength(40);
    // No unpaired surrogate anywhere in the result.
    expect([...out].every((ch) => ch.codePointAt(0) === 0x1f680)).toBe(true);
  });

  it("returns null when nothing readable survives — an empty name is no name", () => {
    expect(scrubAlertLabel("")).toBeNull();
    expect(scrubAlertLabel("   ")).toBeNull();
    expect(scrubAlertLabel(`${CONTROLS}${ZERO_WIDTH}`)).toBeNull();
  });
});

describe("alertRulePatchSchema", () => {
  it("requires at least one editable field — owner alone changes nothing", () => {
    const parsed = alertRulePatchSchema.safeParse({ owner: OWNER });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues[0].message).toBe("patch must change at least one field");
    }
  });

  it("accepts any single editable field", () => {
    for (const patch of [
      { enabled: false },
      { oneShot: true },
      { cooldownSec: 900 },
      { params: { minUsd: 25_000 } },
    ]) {
      expect(alertRulePatchSchema.safeParse({ owner: OWNER, ...patch }).success).toBe(true);
    }
  });

  it("is strict and still demands a valid owner", () => {
    expect(
      alertRulePatchSchema.safeParse({ owner: OWNER, enabled: true, channels: ["SMS"] }).success,
    ).toBe(false);
    expect(alertRulePatchSchema.safeParse({ owner: "0xnope", enabled: true }).success).toBe(false);
    expect(alertRulePatchSchema.safeParse({ enabled: true }).success).toBe(false);
  });
});

describe("alertInboxReadSchema", () => {
  it("takes a list of ids or all:true, but not neither", () => {
    expect(alertInboxReadSchema.safeParse({ ids: [1, 2, 3] }).success).toBe(true);
    expect(alertInboxReadSchema.safeParse({ all: true }).success).toBe(true);
    expect(alertInboxReadSchema.safeParse({}).success).toBe(false);
    expect(alertInboxReadSchema.safeParse({ all: false }).success).toBe(false);
    expect(alertInboxReadSchema.safeParse({ ids: [] }).success).toBe(false);
  });

  it("bounds the id list at 500 and demands positive integers", () => {
    const ids = Array.from({ length: 500 }, (_, i) => i + 1);
    expect(alertInboxReadSchema.safeParse({ ids }).success).toBe(true);
    expect(alertInboxReadSchema.safeParse({ ids: [...ids, 501] }).success).toBe(false);
    expect(alertInboxReadSchema.safeParse({ ids: [0] }).success).toBe(false);
    expect(alertInboxReadSchema.safeParse({ ids: [-3] }).success).toBe(false);
    expect(alertInboxReadSchema.safeParse({ ids: [1.5] }).success).toBe(false);
    expect(alertInboxReadSchema.safeParse({ ids: ["1"] }).success).toBe(false);
  });

  it("carries no owner field — the session stamps it, so one cannot be smuggled", () => {
    expect(alertInboxReadSchema.safeParse({ all: true, owner: OWNER }).success).toBe(false);
  });
});
