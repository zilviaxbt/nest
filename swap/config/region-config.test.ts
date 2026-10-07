import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import {
  DEFAULT_STOCK_TOKEN_BLOCKED_COUNTRIES,
  getRegionConfig,
  resetRegionConfigCache,
} from "./region-config";
import { assertRegionAllows, type RegionSide, type SwapRequestContext } from "../domain/region-policy";
import { classifyStockToken } from "../domain/stock-tokens";
import { SwapError } from "../domain/errors";
import { NVDA, TEST_EDGE_SECRET, TEST_EDGE_SECRET_NEXT, USDG } from "../testing/region-fixtures";

const DE: SwapRequestContext = { country: "DE", countryReason: "edge" };
const US: SwapRequestContext = { country: "US", countryReason: "edge" };

function side(address: string, chainId = 4663): RegionSide {
  return { chainId, address, symbol: null, stock: classifyStockToken(chainId, address) };
}

/** The thrown error, or null; for asserting on refusals and config errors alike. */
function caught(fn: () => unknown): Error | null {
  try {
    fn();
    return null;
  } catch (e) {
    return e as Error;
  }
}

let log: MockInstance<typeof console.log>;
let warn: MockInstance<typeof console.warn>;

beforeEach(() => {
  resetRegionConfigCache();
  log = vi.spyOn(console, "log").mockImplementation(() => {});
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetRegionConfigCache();
});

describe("SWAP_STOCK_TOKEN_BLOCKED_COUNTRIES", () => {
  it("T-C1: unset or blank means the 22-code default", () => {
    expect(DEFAULT_STOCK_TOKEN_BLOCKED_COUNTRIES).toEqual([
      "US", "PR", "GU", "VI", "AS", "MP", "UM", "CA", "GB", "CH", "AE",
      "CU", "IR", "KP", "SY", "RU", "BY", "UA", "SD", "SS", "MM", "VE",
    ]);
    vi.stubEnv("SWAP_STOCK_TOKEN_BLOCKED_COUNTRIES", "");
    expect([...getRegionConfig().blockedCountries]).toEqual([...DEFAULT_STOCK_TOKEN_BLOCKED_COUNTRIES]);
    resetRegionConfigCache();
    vi.stubEnv("SWAP_STOCK_TOKEN_BLOCKED_COUNTRIES", "  , ");
    expect(getRegionConfig().blockedCountries.size).toBe(22);
  });

  it("T-C2: a value replaces the default and is normalized to upper case", () => {
    vi.stubEnv("SWAP_STOCK_TOKEN_BLOCKED_COUNTRIES", "us, ca");
    expect([...getRegionConfig().blockedCountries]).toEqual(["US", "CA"]);
    resetRegionConfigCache();
    vi.stubEnv("SWAP_STOCK_TOKEN_BLOCKED_COUNTRIES", "US GB\nPR");
    expect([...getRegionConfig().blockedCountries]).toEqual(["US", "GB", "PR"]);
  });

  it("T-C3: UK is refused with a pointer to GB, and unassigned codes are refused", () => {
    vi.stubEnv("SWAP_STOCK_TOKEN_BLOCKED_COUNTRIES", "US,UK");
    expect(() => getRegionConfig()).toThrow(/Invalid Nest Swap region configuration: SWAP_STOCK_TOKEN_BLOCKED_COUNTRIES: .*use GB/);
    for (const bad of ["ZZ", "XX", "T1", "EU", "USA"]) {
      resetRegionConfigCache();
      vi.stubEnv("SWAP_STOCK_TOKEN_BLOCKED_COUNTRIES", `US,${bad}`);
      const err = caught(() => getRegionConfig());
      expect(err?.message).toMatch(/SWAP_STOCK_TOKEN_BLOCKED_COUNTRIES: entry 2 is not an assigned ISO 3166-1 alpha-2 code/);
      expect(err?.message).not.toContain(bad);
    }
  });

  it("T-C4: in production the list must contain US", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("SWAP_STOCK_TOKEN_BLOCKED_COUNTRIES", "CA,GB");
    expect(() => getRegionConfig()).toThrow(/must contain US when NODE_ENV=production/);
    resetRegionConfigCache();
    vi.stubEnv("SWAP_STOCK_TOKEN_BLOCKED_COUNTRIES", "");
    expect(getRegionConfig().blockedCountries.has("US")).toBe(true);
  });
});

describe("SWAP_DEV_COUNTRY and SWAP_EDGE_GEO_SECRET", () => {
  it("T-C5: the dev override is refused in production; bad secrets throw without echoing them", () => {
    vi.stubEnv("SWAP_DEV_COUNTRY", "de");
    expect(getRegionConfig().devCountry).toBe("DE");
    resetRegionConfigCache();
    vi.stubEnv("NODE_ENV", "production");
    expect(() => getRegionConfig()).toThrow(/SWAP_DEV_COUNTRY: is not allowed when NODE_ENV=production/);
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("SWAP_DEV_COUNTRY", "");

    const short = "tooShortSecret-123";
    const three = `${TEST_EDGE_SECRET},${TEST_EDGE_SECRET_NEXT},${TEST_EDGE_SECRET}x`;
    const pipe = `${TEST_EDGE_SECRET}|x`;
    for (const value of [short, three, pipe, `${TEST_EDGE_SECRET},`]) {
      resetRegionConfigCache();
      vi.stubEnv("SWAP_EDGE_GEO_SECRET", value);
      const err = caught(() => getRegionConfig());
      expect(err?.message).toMatch(/^Invalid Nest Swap region configuration: SWAP_EDGE_GEO_SECRET: /);
      expect(err?.message).not.toContain(TEST_EDGE_SECRET);
      expect(err?.message).not.toContain(short);
    }
  });

  it("accepts one secret, or two during a rotation, and never logs them", () => {
    vi.stubEnv("SWAP_EDGE_GEO_SECRET", ` ${TEST_EDGE_SECRET} , ${TEST_EDGE_SECRET_NEXT} `);
    expect(getRegionConfig().edgeGeoSecrets).toEqual([TEST_EDGE_SECRET, TEST_EDGE_SECRET_NEXT]);
    const lines = log.mock.calls.map((c) => String(c[0]));
    const boot = lines.find((l) => l.includes('"region.config"'));
    expect(boot).toBeDefined();
    expect(JSON.parse(boot!)).toMatchObject({ message: "region.config", edgeGeoConfigured: true, stockTokenExtras: 0 });
    expect(lines.join("\n")).not.toContain(TEST_EDGE_SECRET);
  });

  it("logs the boot line once per process, and warns in production when no secret is set", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("SWAP_EDGE_GEO_SECRET", "");
    getRegionConfig();
    getRegionConfig();
    const boots = log.mock.calls.filter((c) => String(c[0]).includes('"region.config"'));
    expect(boots).toHaveLength(1);
    expect(JSON.parse(String(boots[0]![0]))).toMatchObject({
      blockedCountries: DEFAULT_STOCK_TOKEN_BLOCKED_COUNTRIES.join(","),
      edgeGeoConfigured: false,
    });
    const warning = warn.mock.calls.map((c) => String(c[0])).find((l) => l.includes("region.edge_geo_unconfigured"));
    expect(JSON.parse(warning!)).toMatchObject({ effect: "every Stock Token swap is refused" });
  });
});

describe("behaviour follows configuration, with no code change", () => {
  it("T-C6: adding DE to the list refuses DE; removing it allows DE again", () => {
    expect(() => assertRegionAllows(DE, side(USDG), side(NVDA), "quote")).not.toThrow();

    vi.stubEnv("SWAP_STOCK_TOKEN_BLOCKED_COUNTRIES", "US,DE");
    resetRegionConfigCache();
    const err = caught(() => assertRegionAllows(DE, side(USDG), side(NVDA), "quote"));
    expect(err).toBeInstanceOf(SwapError);
    expect(err).toMatchObject({ code: "REGION_RESTRICTED", httpStatus: 451 });

    vi.unstubAllEnvs();
    resetRegionConfigCache();
    expect(() => assertRegionAllows(DE, side(USDG), side(NVDA), "quote")).not.toThrow();
  });

  it("T-C7: SWAP_STOCK_TOKENS_EXTRA adds a Stock Token the same day; malformed entries throw", () => {
    const fresh = "0x9999999999999999999999999999999999999999";
    expect(classifyStockToken(4663, fresh).isStock).toBe(false);

    vi.stubEnv("SWAP_STOCK_TOKENS_EXTRA", `4663:${fresh}:NEWT`);
    resetRegionConfigCache();
    expect(classifyStockToken(4663, fresh)).toEqual({ isStock: true, source: "extra", symbol: "NEWT" });
    expect(classifyStockToken(1, fresh).isStock).toBe(false); // keyed by chain
    const err = caught(() => assertRegionAllows(US, side(USDG), side(fresh), "quote"));
    expect(err).toMatchObject({
      code: "REGION_RESTRICTED",
      token: { chainId: 4663, address: fresh, symbol: "NEWT" },
    });

    for (const bad of [
      `4663:${fresh}`, // no symbol
      `137:${fresh}:NEWT`, // unsupported chain
      `4663:0x1234:NEWT`, // not an address
      `4663:${fresh}:NEW TOKEN`, // space splits into a second, malformed entry
      `4663:${fresh}:${"X".repeat(17)}`, // symbol too long
      `4663:${fresh}:N€WT`, // symbol outside the allowed alphabet
    ]) {
      resetRegionConfigCache();
      vi.stubEnv("SWAP_STOCK_TOKENS_EXTRA", bad);
      expect(() => getRegionConfig(), bad).toThrow(/^Invalid Nest Swap region configuration: SWAP_STOCK_TOKENS_EXTRA: entry \d/);
    }
  });
});
