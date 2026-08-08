import { describe, expect, it } from "vitest";

import {
  isChecksumAddress,
  normalizeOwner,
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

  it("rejects unknown conditions and non-object params", () => {
    expect(validateAlertParams("TOKEN_MCAP_CROSS", {}).ok).toBe(false);
    expect(validateAlertParams("WALLET_ANY_TX", [] as unknown).ok).toBe(false);
    expect(validateAlertParams("WALLET_ANY_TX", "{}" as unknown).ok).toBe(false);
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
  });

  it("rejects bad checksums, non-addresses and unknown conditions", () => {
    expect(validateAlertTarget("WALLET_ANY_TX", BAD_CHECKSUM).ok).toBe(false);
    expect(validateAlertTarget("WALLET_ANY_TX", "not-an-address").ok).toBe(false);
    expect(validateAlertTarget("NOPE", LOWER).ok).toBe(false);
  });
});
