import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { resetRegionWarnings, swapRequestContext } from "./region";
import { resetRegionConfigCache } from "@/swap/config/region-config";
import { TEST_EDGE_SECRET } from "@/swap/testing/region-fixtures";

const headers = (value?: string) => new Headers(value === undefined ? {} : { "x-nest-edge-geo": value });
let warn: MockInstance<typeof console.warn>;
const unverified = () =>
  warn.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>).filter((l) => l.message === "region.edge_geo_unverified");

beforeEach(() => {
  resetRegionConfigCache();
  resetRegionWarnings();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-07T12:00:00Z"));
  vi.stubEnv("SWAP_EDGE_GEO_SECRET", TEST_EDGE_SECRET);
  vi.stubEnv("SWAP_DEV_COUNTRY", "");
  vi.spyOn(console, "log").mockImplementation(() => {});
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetRegionConfigCache();
  resetRegionWarnings();
});

describe("swapRequestContext", () => {
  it("reads only the edge header, and ignores every client-supplied country signal", () => {
    expect(swapRequestContext(headers(`v1|DE|${TEST_EDGE_SECRET}`))).toEqual({ country: "DE", countryReason: "edge" });
    const spoofed = new Headers({
      "cf-ipcountry": "DE",
      "x-forwarded-for": "85.214.132.117",
      "x-real-ip": "85.214.132.117",
      "accept-language": "de-DE",
    });
    expect(swapRequestContext(spoofed)).toEqual({ country: null, countryReason: "missing" });
  });

  it("honours SWAP_DEV_COUNTRY outside production", () => {
    vi.stubEnv("SWAP_DEV_COUNTRY", "US");
    expect(swapRequestContext(headers(`v1|DE|${TEST_EDGE_SECRET}`))).toEqual({ country: "US", countryReason: "dev_override" });
  });

  it("in production, warns about a broken edge contract at most once per reason per 10 minutes", () => {
    vi.stubEnv("NODE_ENV", "production");
    swapRequestContext(headers());
    swapRequestContext(headers());
    swapRequestContext(headers("v1|DE|forged-value"));
    swapRequestContext(headers("v2|DE|x"));
    expect(unverified().map((l) => l.reason)).toEqual(["missing", "bad_secret", "malformed"]);

    vi.setSystemTime(new Date("2026-10-07T12:09:59Z"));
    swapRequestContext(headers());
    expect(unverified()).toHaveLength(3);
    vi.setSystemTime(new Date("2026-10-07T12:10:01Z"));
    swapRequestContext(headers());
    expect(unverified()).toHaveLength(4);

    // The header value never reaches the log.
    expect(warn.mock.calls.map((c) => String(c[0])).join("\n")).not.toContain("forged-value");
  });

  it("does not warn for a legitimate unknown country, a verified one, or outside production", () => {
    vi.stubEnv("NODE_ENV", "production");
    swapRequestContext(headers(`v1|XX|${TEST_EDGE_SECRET}`));
    swapRequestContext(headers(`v1|T1|${TEST_EDGE_SECRET}`));
    swapRequestContext(headers(`v1|US|${TEST_EDGE_SECRET}`));
    expect(unverified()).toEqual([]);

    vi.stubEnv("NODE_ENV", "test");
    swapRequestContext(headers());
    expect(unverified()).toEqual([]);
  });

  it("warns once at boot when production has no secret, then per reason", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("SWAP_EDGE_GEO_SECRET", "");
    expect(swapRequestContext(headers(`v1|DE|${TEST_EDGE_SECRET}`))).toEqual({ country: null, countryReason: "no_secret" });
    const messages = warn.mock.calls.map((c) => (JSON.parse(String(c[0])) as { message: string }).message);
    expect(messages).toEqual(["region.edge_geo_unconfigured", "region.edge_geo_unverified"]);
  });
});
