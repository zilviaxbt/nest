import { describe, expect, it } from "vitest";

import {
  ALERT_LABEL_MAX_LEN,
  ALERT_LAUNCH_PATTERN_MAX_LEN,
  isChecksumAddress,
  normalizeOwner,
  scrubAlertLabel,
  validateAlertLabel,
  validateAlertParams,
  validateAlertTarget,
} from "./params";

/**
 * Parity fixtures for the zod-free mirror of lib/alerts-shared/schemas.ts
 * (spec §5: "duplicate with a parity test"). Every fixture here states the
 * SHARED semantics — if either side changes what it accepts, this file is the
 * gate that must move with it.
 */

// Real checksummed address (EIP-55 example) and its case variants.
const CHECKSUMMED = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
const LOWER = CHECKSUMMED.toLowerCase();
const BAD_CHECKSUM = "0x5aaeb6053F3E94C9b9A09f33669435E7Ef1BeAed";

describe("isChecksumAddress", () => {
  it("accepts a correctly checksummed address", () => {
    expect(isChecksumAddress(CHECKSUMMED)).toBe(true);
  });
  it("accepts all-lowercase (no checksum encoded)", () => {
    expect(isChecksumAddress(LOWER)).toBe(true);
  });
  it("rejects mixed case with a wrong checksum", () => {
    expect(isChecksumAddress(BAD_CHECKSUM)).toBe(false);
  });
  it("rejects non-address strings", () => {
    expect(isChecksumAddress("0x123")).toBe(false);
    expect(isChecksumAddress("")).toBe(false);
    expect(isChecksumAddress(`${LOWER}00`)).toBe(false);
  });
});

describe("normalizeOwner", () => {
  it("normalizes any valid casing to the checksummed form", () => {
    expect(normalizeOwner(LOWER)).toBe(CHECKSUMMED);
    expect(normalizeOwner(CHECKSUMMED)).toBe(CHECKSUMMED);
  });
  it("rejects non-addresses", () => {
    expect(normalizeOwner("owner")).toBeNull();
    expect(normalizeOwner(42)).toBeNull();
    expect(normalizeOwner(undefined)).toBeNull();
  });
});

describe("validateAlertParams", () => {
  it("WALLET_ANY_TX: accepts {} and missing params, rejects extra keys", () => {
    expect(validateAlertParams("WALLET_ANY_TX", {})).toEqual({ ok: true, params: {} });
    expect(validateAlertParams("WALLET_ANY_TX", undefined)).toEqual({ ok: true, params: {} });
    expect(validateAlertParams("WALLET_ANY_TX", { minUsd: 1 }).ok).toBe(false);
  });

  it("WALLET_TRADE: parameterless like WALLET_ANY_TX (parity with the zod mirror)", () => {
    expect(validateAlertParams("WALLET_TRADE", {})).toEqual({ ok: true, params: {} });
    expect(validateAlertParams("WALLET_TRADE", undefined)).toEqual({ ok: true, params: {} });
    expect(validateAlertParams("WALLET_TRADE", { side: "buy" }).ok).toBe(false);
  });

  it("TOKEN_WHALE_TRADE: requires positive finite minUsd", () => {
    expect(validateAlertParams("TOKEN_WHALE_TRADE", { minUsd: 500, side: "buy" })).toEqual({
      ok: true,
      params: { minUsd: 500, side: "buy" },
    });
    for (const minUsd of [0, -1, NaN, Infinity, "500", undefined]) {
      expect(validateAlertParams("TOKEN_WHALE_TRADE", { minUsd }).ok).toBe(false);
    }
  });

  it("TOKEN_WHALE_TRADE: side defaults to both and is enum-checked", () => {
    expect(validateAlertParams("TOKEN_WHALE_TRADE", { minUsd: 1 })).toEqual({
      ok: true,
      params: { minUsd: 1, side: "both" },
    });
    expect(validateAlertParams("TOKEN_WHALE_TRADE", { minUsd: 1, side: undefined })).toEqual({
      ok: true,
      params: { minUsd: 1, side: "both" },
    });
    expect(validateAlertParams("TOKEN_WHALE_TRADE", { minUsd: 1, side: "short" }).ok).toBe(false);
  });

  it("TOKEN_WHALE_TRADE: an explicit null side is a refusal, not the default", () => {
    // PARITY FIXTURE. The shared zod uses .enum().default("both"), and .default()
    // fires on undefined ONLY — so null is rejected there. A `??` default here
    // would have stored "both" for a body the BFF turns away.
    const result = validateAlertParams("TOKEN_WHALE_TRADE", { minUsd: 1, side: null });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/^params\.side: /);
  });

  it("params itself: null and undefined both mean 'no params' on both sides", () => {
    // PARITY FIXTURE for the one remaining ?? default — the shared lib does the
    // same `params ?? {}` before it hands the object to zod.
    expect(validateAlertParams("WALLET_ANY_TX", null)).toEqual({ ok: true, params: {} });
    expect(validateAlertParams("TOKEN_WHALE_TRADE", null).ok).toBe(false);
    expect(validateAlertParams("TOKEN_WHALE_TRADE", undefined).ok).toBe(false);
  });

  it("TOKEN_PRICE_CROSS: requires positive threshold and above/below direction", () => {
    expect(
      validateAlertParams("TOKEN_PRICE_CROSS", { threshold: 0.5, direction: "above" }),
    ).toEqual({ ok: true, params: { threshold: 0.5, direction: "above" } });
    expect(validateAlertParams("TOKEN_PRICE_CROSS", { threshold: 0.5 }).ok).toBe(false);
    expect(
      validateAlertParams("TOKEN_PRICE_CROSS", { threshold: -1, direction: "below" }).ok,
    ).toBe(false);
    expect(
      validateAlertParams("TOKEN_PRICE_CROSS", { threshold: 1, direction: "both" }).ok,
    ).toBe(false);
  });

  it("TOKEN_PCT_MOVE: one positive percent, nothing else", () => {
    // PARITY FIXTURE for tokenPctMoveParamsSchema. No `direction` key exists:
    // the condition matches |24h change|, so a dump and a pump are one alert.
    expect(validateAlertParams("TOKEN_PCT_MOVE", { percent: 25 })).toEqual({
      ok: true,
      params: { percent: 25 },
    });
    for (const percent of [0, -5, NaN, Infinity, "25", null, undefined]) {
      expect(validateAlertParams("TOKEN_PCT_MOVE", { percent }).ok).toBe(false);
    }
    expect(validateAlertParams("TOKEN_PCT_MOVE", { percent: 25, direction: "above" }).ok).toBe(
      false,
    );
  });

  it("TOKEN_VOLUME: one positive minUsd, nothing else", () => {
    // PARITY FIXTURE for tokenVolumeParamsSchema. Same key name as
    // TOKEN_WHALE_TRADE's minUsd but no `side` — a 24h rollup has no direction.
    expect(validateAlertParams("TOKEN_VOLUME", { minUsd: 50_000 })).toEqual({
      ok: true,
      params: { minUsd: 50_000 },
    });
    for (const minUsd of [0, -1, NaN, "50000", null, undefined]) {
      expect(validateAlertParams("TOKEN_VOLUME", { minUsd }).ok).toBe(false);
    }
    expect(validateAlertParams("TOKEN_VOLUME", { minUsd: 1, side: "buy" }).ok).toBe(false);
  });

  it("LAUNCH_NAME_MATCH: a trimmed literal pattern with matchOn defaulting to both", () => {
    // PARITY FIXTURES with lib/alerts-shared/schemas.test.ts (§launch-alerts).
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
    // PARITY FIXTURES with lib/alerts-shared/schemas.test.ts (§launch-alerts).
    expect(validateAlertParams("LAUNCH_BY_DEPLOYER_TIER", { tiers: ["high-risk", "mixed"] })).toEqual({
      ok: true,
      params: { tiers: ["high-risk", "mixed"] },
    });
    // Dedup + stable sort on store.
    expect(
      validateAlertParams("LAUNCH_BY_DEPLOYER_TIER", { tiers: ["mixed", "high-risk", "mixed"] }),
    ).toEqual({ ok: true, params: { tiers: ["high-risk", "mixed"] } });
    expect(
      validateAlertParams("LAUNCH_BY_DEPLOYER_TIER", {
        tiers: ["first-launch", "established", "mixed", "high-risk"],
      }).ok,
    ).toBe(true);
    // Never empty, never unknown words, never extra keys.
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
    // The cap applies to the RAW string (the shared zod .max() runs pre-trim):
    // 64 raw chars pass, 65 fail — even when the trim would land under the cap.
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
    // PARITY FIXTURE — same reason as TOKEN_WHALE_TRADE's side: zod's
    // .default() fires on undefined ONLY.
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

  it("rejects unknown conditions and non-object params", () => {
    expect(validateAlertParams("TOKEN_MCAP_CROSS", {}).ok).toBe(false);
    expect(validateAlertParams("WALLET_ANY_TX", [] as unknown).ok).toBe(false);
    expect(validateAlertParams("WALLET_ANY_TX", "{}").ok).toBe(false);
  });
});

/**
 * PARITY FIXTURES for the label scrub — the same inputs and outputs as
 * lib/alerts-shared/schemas.test.ts. A label is user-supplied display text
 * validated on both sides of the wire; if either copy drifts, one of these two
 * files fails.
 */
describe("scrubAlertLabel / validateAlertLabel", () => {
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
    expect(scrubAlertLabel(`${RTL_OVERRIDE}CASHCAT`)).toBe("CASHCAT");
  });

  it("collapses whitespace runs (newlines included) and trims", () => {
    expect(scrubAlertLabel("  CASHCAT \n\t  / WETH  ")).toBe("CASHCAT / WETH");
  });

  it("caps at ALERT_LABEL_MAX_LEN instead of refusing a long name", () => {
    expect(scrubAlertLabel("A".repeat(ALERT_LABEL_MAX_LEN + 40))).toHaveLength(ALERT_LABEL_MAX_LEN);
  });

  it("counts code points, so an emoji is never cut in half", () => {
    const out = scrubAlertLabel(String.fromCodePoint(0x1f680).repeat(40)) ?? "";
    expect([...out]).toHaveLength(40);
    expect([...out].every((ch) => ch.codePointAt(0) === 0x1f680)).toBe(true);
  });

  it("returns null when nothing readable survives — an empty name is no name", () => {
    expect(scrubAlertLabel("")).toBeNull();
    expect(scrubAlertLabel("   ")).toBeNull();
    expect(scrubAlertLabel(`${CONTROLS}${ZERO_WIDTH}`)).toBeNull();
  });

  it("treats absent and null alike, and refuses a non-string rather than coercing", () => {
    expect(validateAlertLabel(undefined)).toEqual({ ok: true, label: null });
    expect(validateAlertLabel(null)).toEqual({ ok: true, label: null });
    expect(validateAlertLabel("  CASHCAT / WETH ")).toEqual({ ok: true, label: "CASHCAT / WETH" });
    expect(validateAlertLabel(42).ok).toBe(false);
    expect(validateAlertLabel({ name: "CASHCAT" }).ok).toBe(false);
  });
});

describe("validateAlertTarget", () => {
  it("maps conditions to their target types and lowercases the stored form", () => {
    expect(validateAlertTarget("WALLET_ANY_TX", CHECKSUMMED)).toEqual({
      ok: true,
      targetType: "WALLET",
      target: LOWER,
    });
    expect(validateAlertTarget("TOKEN_WHALE_TRADE", LOWER)).toEqual({
      ok: true,
      targetType: "TOKEN",
      target: LOWER,
    });
    expect(validateAlertTarget("TOKEN_PRICE_CROSS", LOWER)).toEqual({
      ok: true,
      targetType: "TOKEN",
      target: LOWER,
    });
    // The snapshot conditions key off the token address too — token_listings is
    // keyed by it, so the UI's pair picker supplies the target unchanged.
    expect(validateAlertTarget("TOKEN_PCT_MOVE", LOWER)).toEqual({
      ok: true,
      targetType: "TOKEN",
      target: LOWER,
    });
    expect(validateAlertTarget("TOKEN_VOLUME", CHECKSUMMED)).toEqual({
      ok: true,
      targetType: "TOKEN",
      target: LOWER,
    });
  });

  it("LAUNCH_BY_DEPLOYER watches a wallet — the deployer address, lowercased", () => {
    expect(validateAlertTarget("LAUNCH_BY_DEPLOYER", CHECKSUMMED)).toEqual({
      ok: true,
      targetType: "WALLET",
      target: LOWER,
    });
    expect(validateAlertTarget("LAUNCH_BY_DEPLOYER", BAD_CHECKSUM).ok).toBe(false);
  });

  it("LAUNCH_NAME_MATCH is GLOBAL: no target — empty/absent normalize to '', anything else refuses", () => {
    // PARITY FIXTURES with the shared zod side (§launch-alerts).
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

  it("rejects bad checksums, non-addresses and unknown conditions", () => {
    expect(validateAlertTarget("WALLET_ANY_TX", BAD_CHECKSUM).ok).toBe(false);
    expect(validateAlertTarget("WALLET_ANY_TX", "not-an-address").ok).toBe(false);
    expect(validateAlertTarget("NOPE", LOWER).ok).toBe(false);
  });
});

describe("nft condition params (parity fixtures — mirrored in lib/alerts-shared/schemas.test.ts)", () => {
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

  it("NFT targets are collection contract addresses (TOKEN type)", () => {
    const r = validateAlertTarget("NFT_FLOOR_LEVEL", "0x" + "a".repeat(40));
    expect(r).toEqual({ ok: true, targetType: "TOKEN", target: "0x" + "a".repeat(40) });
    expect(validateAlertTarget("NFT_SALE_OVER", "").ok).toBe(false);
  });
});
