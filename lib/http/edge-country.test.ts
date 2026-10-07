import { describe, expect, it } from "vitest";
import { EDGE_GEO_HEADER, resolveEdgeCountry, secretsMatch } from "./edge-country";
import { TEST_EDGE_SECRET, TEST_EDGE_SECRET_NEXT } from "@/swap/testing/region-fixtures";

const S = TEST_EDGE_SECRET;
const one = [S];

describe("resolveEdgeCountry", () => {
  it("names the header the Cloudflare rule writes", () => {
    expect(EDGE_GEO_HEADER).toBe("x-nest-edge-geo");
  });

  it("T-E1: accepts a well-formed header with the configured secret", () => {
    expect(resolveEdgeCountry(`v1|DE|${S}`, one)).toEqual({ country: "DE", reason: "edge" });
    expect(resolveEdgeCountry(`v1|US|${S}`, one)).toEqual({ country: "US", reason: "edge" });
  });

  it("T-E2: an absent or empty header is missing", () => {
    expect(resolveEdgeCountry(null, one)).toEqual({ country: null, reason: "missing" });
    expect(resolveEdgeCountry("", one)).toEqual({ country: null, reason: "missing" });
  });

  it("T-E3: a wrong secret is bad_secret, whatever country it claims", () => {
    expect(resolveEdgeCountry("v1|DE|wrong", one)).toEqual({ country: null, reason: "bad_secret" });
    expect(resolveEdgeCountry(`v1|DE|${S}x`, one)).toEqual({ country: null, reason: "bad_secret" });
    expect(resolveEdgeCountry("v1|DE|", one)).toEqual({ country: null, reason: "bad_secret" });
  });

  it("T-E4: no configured secret means no_secret, even with a perfect header", () => {
    expect(resolveEdgeCountry(`v1|DE|${S}`, [])).toEqual({ country: null, reason: "no_secret" });
    expect(resolveEdgeCountry(null, [])).toEqual({ country: null, reason: "no_secret" });
  });

  it("T-E5: XX, T1, EU, lower case and an empty code are unknown_code", () => {
    for (const code of ["XX", "T1", "EU", "UK", "A1", "us", "De", ""]) {
      expect(resolveEdgeCountry(`v1|${code}|${S}`, one)).toEqual({ country: null, reason: "unknown_code" });
    }
  });

  it("T-E6: duplicates, extra fields, other versions and oversize values are malformed", () => {
    for (const value of [
      "US, DE",
      `v1|US|${S}, v1|DE|${S}`,
      `v1|US|${S}|x`,
      `v2|US|${S}`,
      `V1|US|${S}`,
      `v1|US`,
      `v1|US|${S}`.padEnd(300, "a"),
    ]) {
      expect(resolveEdgeCountry(value, one)).toEqual({ country: null, reason: "malformed" });
    }
  });

  it("T-E7: during a rotation either configured secret is accepted", () => {
    const both = [S, TEST_EDGE_SECRET_NEXT];
    expect(resolveEdgeCountry(`v1|DE|${S}`, both)).toEqual({ country: "DE", reason: "edge" });
    expect(resolveEdgeCountry(`v1|DE|${TEST_EDGE_SECRET_NEXT}`, both)).toEqual({ country: "DE", reason: "edge" });
    expect(resolveEdgeCountry("v1|DE|neither", both)).toEqual({ country: null, reason: "bad_secret" });
  });

  it("checks the secret before the code, so a forged header never learns which codes exist", () => {
    expect(resolveEdgeCountry("v1|XX|wrong", one).reason).toBe("bad_secret");
  });
});

describe("secretsMatch", () => {
  it("T-E8: true only for an exact match; different lengths do not throw", () => {
    expect(secretsMatch(S, S)).toBe(true);
    expect(secretsMatch(S, TEST_EDGE_SECRET_NEXT)).toBe(false);
    expect(secretsMatch("short", S)).toBe(false);
    expect(secretsMatch("", S)).toBe(false);
    expect(secretsMatch(S.toUpperCase(), S)).toBe(false);
  });
});
