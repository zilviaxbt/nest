import { describe, expect, it } from "vitest";

import {
  ALERT_CONDITIONS,
  ALERT_CONDITION_TARGET_TYPE,
  ALERT_COOLDOWN_MAX_SEC,
  alertInboxReadSchema,
  alertRuleCreateSchema,
  alertRulePatchSchema,
  isChecksumAddress,
  validateAlertParams,
  validateAlertTarget,
} from "./schemas";

/** Same address in its three interesting forms. */
const LOWER = "0x1f9840a85d5af5bf1d1762f925bdaddc4201f984";
const CHECKSUM = "0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984";
const OWNER = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";

describe("condition registry", () => {
  it("is the v1 three, and every one of them declares a target type", () => {
    expect([...ALERT_CONDITIONS]).toEqual([
      "WALLET_ANY_TX",
      "TOKEN_WHALE_TRADE",
      "TOKEN_PRICE_CROSS",
    ]);
    for (const condition of ALERT_CONDITIONS) {
      expect(ALERT_CONDITION_TARGET_TYPE[condition]).toMatch(/^(WALLET|TOKEN)$/);
    }
    // The wallet condition watches a wallet; both token conditions watch tokens.
    expect(ALERT_CONDITION_TARGET_TYPE.WALLET_ANY_TX).toBe("WALLET");
    expect(ALERT_CONDITION_TARGET_TYPE.TOKEN_WHALE_TRADE).toBe("TOKEN");
    expect(ALERT_CONDITION_TARGET_TYPE.TOKEN_PRICE_CROSS).toBe("TOKEN");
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

  it("requires a non-empty target string but leaves its meaning to the registry", () => {
    expect(alertRuleCreateSchema.safeParse({ ...base, target: "" }).success).toBe(false);
    expect(alertRuleCreateSchema.safeParse({ ...base, target: "x".repeat(65) }).success).toBe(false);
    // Structurally fine here; validateAlertTarget is what refuses it later.
    expect(alertRuleCreateSchema.safeParse({ ...base, target: "not-an-address" }).success).toBe(
      true,
    );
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
