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
import { swapRequestContext } from "@/app/api/swap/_lib/region";

const DE: SwapRequestContext = { country: "DE", countryReason: "edge" };
const US: SwapRequestContext = { country: "US", countryReason: "edge" };

function side(address: string, chainId = 4663): RegionSide {
  return { chainId, address, symbol: null, stock: classifyStockToken(chainId, address) };
}

/** The config's reported problems, one per line ("" when the config is valid). */
function problems(): string {
  return (getRegionConfig().invalid ?? []).join("\n");
}

/** The thrown error, or null; for asserting on refusals. */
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

describe("SWAP_STOCK_TOKEN_EXTRA_BLOCKED_COUNTRIES", () => {
  it("T-C1: unset or blank means the 22-code default", () => {
    expect(DEFAULT_STOCK_TOKEN_BLOCKED_COUNTRIES).toEqual([
      "US", "PR", "GU", "VI", "AS", "MP", "UM", "CA", "GB", "CH", "AE",
      "CU", "IR", "KP", "SY", "RU", "BY", "UA", "SD", "SS", "MM", "VE",
    ]);
    vi.stubEnv("SWAP_STOCK_TOKEN_EXTRA_BLOCKED_COUNTRIES", "");
    expect([...getRegionConfig().blockedCountries]).toEqual([...DEFAULT_STOCK_TOKEN_BLOCKED_COUNTRIES]);
    resetRegionConfigCache();
    vi.stubEnv("SWAP_STOCK_TOKEN_EXTRA_BLOCKED_COUNTRIES", "  , ");
    expect(getRegionConfig().blockedCountries.size).toBe(22);
  });

  it("T-C2: a value adds to the default and is normalized to upper case", () => {
    vi.stubEnv("SWAP_STOCK_TOKEN_EXTRA_BLOCKED_COUNTRIES", "vg, de");
    expect([...getRegionConfig().blockedCountries]).toEqual([...DEFAULT_STOCK_TOKEN_BLOCKED_COUNTRIES, "VG", "DE"]);
    resetRegionConfigCache();
    vi.stubEnv("SWAP_STOCK_TOKEN_EXTRA_BLOCKED_COUNTRIES", "US GB\nPR"); // already in the default
    expect(getRegionConfig().blockedCountries.size).toBe(22);
  });

  it("T-C3: UK is refused with a pointer to GB, and unassigned codes are refused", () => {
    vi.stubEnv("SWAP_STOCK_TOKEN_EXTRA_BLOCKED_COUNTRIES", "VG,UK");
    expect(problems()).toMatch(/Invalid Nest Swap region configuration: SWAP_STOCK_TOKEN_EXTRA_BLOCKED_COUNTRIES: .*use GB/);
    for (const bad of ["ZZ", "XX", "T1", "EU", "USA"]) {
      resetRegionConfigCache();
      vi.stubEnv("SWAP_STOCK_TOKEN_EXTRA_BLOCKED_COUNTRIES", `VG,${bad}`);
      expect(problems()).toMatch(/SWAP_STOCK_TOKEN_EXTRA_BLOCKED_COUNTRIES: entry 2 is not an assigned ISO 3166-1 alpha-2 code/);
      expect(problems()).not.toContain(bad);
    }
  });

  it("T-C4: no value can remove a default jurisdiction (the env only adds)", () => {
    // The trap a replacing list had: "VG", meant as "add the BVI", unblocked the other 21.
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("SWAP_STOCK_TOKEN_EXTRA_BLOCKED_COUNTRIES", "VG");
    const cfg = getRegionConfig();
    expect(cfg.invalid).toBeUndefined();
    for (const code of DEFAULT_STOCK_TOKEN_BLOCKED_COUNTRIES) expect(cfg.blockedCountries.has(code), code).toBe(true);
    expect(cfg.blockedCountries.has("VG")).toBe(true);
  });
});

describe("SWAP_DEV_COUNTRY and SWAP_EDGE_GEO_SECRET", () => {
  it("T-C5: the dev override is refused in production; bad secrets are reported without echoing them", () => {
    vi.stubEnv("SWAP_DEV_COUNTRY", "de");
    expect(getRegionConfig().devCountry).toBe("DE");
    resetRegionConfigCache();
    vi.stubEnv("NODE_ENV", "production");
    expect(problems()).toMatch(/SWAP_DEV_COUNTRY: is not allowed when NODE_ENV=production/);
    expect(getRegionConfig().devCountry).toBeUndefined(); // never honoured in production
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("SWAP_DEV_COUNTRY", "");

    const short = "tooShortSecret-123";
    const three = `${TEST_EDGE_SECRET},${TEST_EDGE_SECRET_NEXT},${TEST_EDGE_SECRET}x`;
    const pipe = `${TEST_EDGE_SECRET}|x`;
    for (const value of [short, three, pipe, `${TEST_EDGE_SECRET},`]) {
      resetRegionConfigCache();
      vi.stubEnv("SWAP_EDGE_GEO_SECRET", value);
      expect(problems()).toMatch(/^Invalid Nest Swap region configuration: SWAP_EDGE_GEO_SECRET: /);
      expect(problems()).not.toContain(TEST_EDGE_SECRET);
      expect(problems()).not.toContain(short);
      expect(getRegionConfig().edgeGeoSecrets).toEqual([]); // no secret is trusted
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

    vi.stubEnv("SWAP_STOCK_TOKEN_EXTRA_BLOCKED_COUNTRIES", "DE");
    resetRegionConfigCache();
    const err = caught(() => assertRegionAllows(DE, side(USDG), side(NVDA), "quote"));
    expect(err).toBeInstanceOf(SwapError);
    expect(err).toMatchObject({ code: "REGION_RESTRICTED", httpStatus: 451 });

    vi.unstubAllEnvs();
    resetRegionConfigCache();
    expect(() => assertRegionAllows(DE, side(USDG), side(NVDA), "quote")).not.toThrow();
  });

  it("T-C7: SWAP_STOCK_TOKENS_EXTRA adds a Stock Token the same day; malformed entries are reported", () => {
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
      expect(problems(), bad).toMatch(/^Invalid Nest Swap region configuration: SWAP_STOCK_TOKENS_EXTRA: entry \d/);
    }

    // A typo in one entry does not lose a well-formed emergency listing beside it.
    resetRegionConfigCache();
    vi.stubEnv("SWAP_STOCK_TOKENS_EXTRA", `4663:${fresh}:NEWT,4663:0x1234:BAD`);
    expect(problems()).toMatch(/SWAP_STOCK_TOKENS_EXTRA: entry 2 address/);
    expect(classifyStockToken(4663, fresh)).toEqual({ isStock: true, source: "extra", symbol: "NEWT" });
  });

  it("a malformed extras entry still blocks every address readable from it, on both chains", () => {
    const newb = "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd";
    const other = "0x1111111111111111111111111111111111111111";
    // The slips the fail-open review reproduced: each one used to leave the token tradable.
    for (const typo of [
      `4663:${newb.toUpperCase().replace("0X", "0x")}:NEWB`, // address hex upper-cased
      `4663:0xAbcdefabcdefabcdefabcdefabcdefabcdefabcd:NEWB`, // one character in the wrong case
      `4663:${newb}:NEWB;4663:${other}:OTHER`, // two entries joined with ';'
      `eip155:4663:${newb}`, // CAIP-10 form
      `4663 : ${newb} : NEWB`, // spaces around the colons
      `4663:${newb}:BRK/B`, // a ticker with '/'
      `4663:${newb}:${"N".repeat(17)}`, // a ticker longer than 16 characters
    ]) {
      resetRegionConfigCache();
      vi.stubEnv("SWAP_STOCK_TOKENS_EXTRA", typo);
      expect(problems(), typo).toContain(`blocked anyway on chains 1 and 4663: ${newb}`);
      for (const chainId of [1, 4663]) {
        expect(classifyStockToken(chainId, newb), `${typo} @${chainId}`).toMatchObject({ isStock: true, source: "extra" });
      }
      const ctx = swapRequestContext(new Headers({ "x-nest-edge-geo": `v1|US|${TEST_EDGE_SECRET}` }));
      expect(caught(() => assertRegionAllows(ctx, side(USDG), side(newb), "quote")), typo).toMatchObject({
        code: "REGION_RESTRICTED",
        httpStatus: 451,
      });
    }
    // Both addresses of a ';'-joined pair are blocked.
    resetRegionConfigCache();
    vi.stubEnv("SWAP_STOCK_TOKENS_EXTRA", `4663:${newb}:NEWB;4663:${other}:OTHER`);
    expect(classifyStockToken(4663, other).isStock).toBe(true);
  });

  const EXCEPT = /EXCEPT any token in a malformed SWAP_STOCK_TOKENS_EXTRA entry that the problems do not name as blocked anyway/;
  const effectLine = (error: MockInstance<typeof console.error>) =>
    JSON.parse(error.mock.calls.map((c) => String(c[0])).find((l) => l.includes("region.config_invalid"))!);

  it("an extras entry with no readable address is reported as NOT blocked, in the problem and the effect", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("SWAP_STOCK_TOKENS_EXTRA", "4663:NEWB");
    expect(problems()).toMatch(/SWAP_STOCK_TOKENS_EXTRA: entry 1 .*; no address could be read from it, so its token is NOT blocked/);
    expect(effectLine(error).effect).toMatch(EXCEPT);
  });

  it("a partly readable entry never implies its other listings are blocked", () => {
    // The final fail-open review's case: two listings joined with ';', the second unreadable (0X).
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const readable = "0x1111111111111111111111111111111111111111";
    const unreadable = "0XABCDEFABCDEFABCDEFABCDEFABCDEFABCDEFABCD";
    vi.stubEnv("SWAP_STOCK_TOKENS_EXTRA", `4663:${readable}:OTHR;4663:${unreadable}:NEWB`);
    expect(problems()).toContain(`blocked anyway on chains 1 and 4663: ${readable}; any other listing in this entry is NOT blocked`);
    expect(classifyStockToken(4663, readable).isStock).toBe(true);
    expect(effectLine(error).effect).toMatch(EXCEPT);
  });

  it("a config whose only problem is outside the extras keeps the plain effect", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("SWAP_STOCK_TOKEN_EXTRA_BLOCKED_COUNTRIES", "UK");
    getRegionConfig();
    expect(effectLine(error).effect).toBe(
      "every Stock Token swap is refused in every country until this is fixed; other swaps are unaffected",
    );
  });
});

describe("an invalid region variable fails closed for Stock Tokens only", () => {
  const SECRET_HEADER = (cc: string) => new Headers({ "x-nest-edge-geo": `v1|${cc}|${TEST_EDGE_SECRET}` });

  it("refuses every Stock Token swap in every country and leaves other swaps alone", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("SWAP_EDGE_GEO_SECRET", TEST_EDGE_SECRET);
    // A valid DE request may trade NVDA while the config is sound...
    const ok = swapRequestContext(SECRET_HEADER("DE"));
    expect(ok).toEqual({ country: "DE", countryReason: "edge" });
    expect(() => assertRegionAllows(ok, side(USDG), side(NVDA), "quote")).not.toThrow();

    // ...and one mistyped variable elsewhere refuses it, without any 500.
    resetRegionConfigCache();
    vi.stubEnv("SWAP_STOCK_TOKEN_EXTRA_BLOCKED_COUNTRIES", "UK");
    const ctx = swapRequestContext(SECRET_HEADER("DE"));
    expect(ctx).toEqual({ country: null, countryReason: "config_invalid" });
    expect(caught(() => assertRegionAllows(ctx, side(USDG), side(NVDA), "quote"))).toMatchObject({
      code: "REGION_RESTRICTED",
      httpStatus: 451,
    });
    const weth = "0x0000000000000000000000000000000000000001";
    expect(() => assertRegionAllows(ctx, side(USDG), side(weth), "quote")).not.toThrow();
  });

  it("logs region.config_invalid once, naming the variable and never the value", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("SWAP_EDGE_GEO_SECRET", "tooShortSecret-123");
    getRegionConfig();
    getRegionConfig();
    const lines = error.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("region.config_invalid"));
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      level: "error",
      problems: [expect.stringMatching(/SWAP_EDGE_GEO_SECRET: secret 1 must be/)],
    });
    expect(lines[0]).not.toContain("tooShortSecret-123");
  });
});
