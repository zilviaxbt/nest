import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { getAddress, keccak256, sha256, size } from "viem";
import registryJson from "../config/stock-tokens.json";
import { resetRegionConfigCache } from "../config/region-config";
import {
  classifyStockToken,
  noteUnlistedStockToken,
  parseStockTokenRegistry,
  resetUnlistedStockTokenNotes,
  STOCK_TOKEN_REGISTRY,
} from "./stock-tokens";
import {
  ARM,
  HOOD_MEMECOIN,
  HOOD_MEMECOIN_CODEHASH,
  ISSUER_CODEHASH,
  JEPQ,
  NATIVE,
  NVDA,
  NVDA_CHECKSUM,
  NVDA_IMPOSTOR,
  NVDA_IMPOSTOR_CODEHASH,
  PEACH_DEFI_1,
  TEMPLATE_HEX,
  TSLA,
  UNLISTED_ISSUER_TOKEN,
  USDG,
  WEEK,
  WETH_4663,
} from "../testing/region-fixtures";

let warn: MockInstance<typeof console.warn>;

beforeEach(() => {
  resetRegionConfigCache();
  resetUnlistedStockTokenNotes();
  vi.spyOn(console, "log").mockImplementation(() => {});
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetRegionConfigCache();
});

describe("the committed registry (swap/config/stock-tokens.json)", () => {
  it("T-S1: is valid, complete and free of non-stock tokens", () => {
    const registry = parseStockTokenRegistry(registryJson);
    const chain = registry.chains["4663"]!;
    const keys = Object.keys(chain.tokens);

    expect(keys.length).toBeGreaterThanOrEqual(204);
    for (const k of keys) expect(k).toMatch(/^0x[0-9a-f]{40}$/);
    expect(keys).toEqual([...keys].sort());

    const expected: Record<string, [string, boolean]> = {
      [NVDA]: ["NVDA", true],
      [TSLA]: ["TSLA", true],
      [WEEK]: ["WEEK", false], // live supply, but the official API omits it
      [JEPQ]: ["JEPQ", false],
      [PEACH_DEFI_1]: ["PEACH_DEFI_1", false],
      [ARM]: ["ARM", false],
    };
    for (const [address, [symbol, listed]] of Object.entries(expected)) {
      expect(chain.tokens[address], symbol).toMatchObject({ symbol, listed });
    }
    for (const absent of [WETH_4663, USDG, HOOD_MEMECOIN, NVDA_IMPOSTOR, NATIVE]) {
      expect(chain.tokens[absent], absent).toBeUndefined();
    }

    expect(chain.issuerCodehashes).toContain(ISSUER_CODEHASH);
    expect(chain.factory).toBe("0x4783c67b63de2b358ac5951a7d41f47a38f3c046");
    expect(chain.beacon).toBe("0xe10b6f6b275de231345c20d14ab812db62151b00");
    // No official deployment exists on Ethereum today; an absent chain counts as empty.
    expect(registry.chains["1"]).toBeUndefined();
    expect(STOCK_TOKEN_REGISTRY).toEqual(registry);
  });

  it("rejects malformed registries loudly", () => {
    const good = JSON.parse(JSON.stringify(registryJson));
    const mutate = (fn: (r: typeof good) => void) => {
      const copy = JSON.parse(JSON.stringify(good));
      fn(copy);
      return copy;
    };
    const chain = (r: typeof good) => r.chains["4663"];
    const cases = [
      mutate((r) => (r.version = 2)),
      mutate((r) => (chain(r).issuerCodehashes = ["0x6C1FDD40002DCB440C7FFF6A84171404D279CCB057803B65826F7546ACD65630"])),
      mutate((r) => (chain(r).tokens[NVDA_CHECKSUM] = { symbol: "NVDA", uid: `0x${"0".repeat(64)}`, listed: true })),
      mutate((r) => (chain(r).tokens[NVDA].symbol = "")),
      mutate((r) => (chain(r).tokens[NVDA].symbol = "N".repeat(33))),
      mutate((r) => (chain(r).tokens[NVDA].listed = "yes")),
      mutate((r) => (chain(r).issuerCodeHashes = chain(r).issuerCodehashes)), // misspelled key
    ];
    for (const bad of cases) {
      expect(() => parseStockTokenRegistry(bad)).toThrow(/^swap\/config\/stock-tokens\.json is invalid at /);
    }
    expect(() => parseStockTokenRegistry(good)).not.toThrow();
  });
});

describe("classifyStockToken", () => {
  it("T-S2: a listed token is stock by registry, lower-case or checksummed", () => {
    expect(classifyStockToken(4663, NVDA)).toEqual({ isStock: true, source: "list", symbol: "NVDA" });
    expect(classifyStockToken(4663, NVDA_CHECKSUM)).toEqual({ isStock: true, source: "list", symbol: "NVDA" });
    expect(classifyStockToken(4663, WEEK)).toEqual({ isStock: true, source: "list", symbol: "WEEK" });
  });

  it("T-S3: identity is (chainId, address): NVDA's address on Ethereum is not a Stock Token", () => {
    expect(classifyStockToken(1, NVDA)).toEqual({ isStock: false, source: null, symbol: null });
  });

  it("T-S4: the issuer codehash catches an unlisted token on 4663 only", () => {
    expect(classifyStockToken(4663, UNLISTED_ISSUER_TOKEN, ISSUER_CODEHASH)).toEqual({
      isStock: true,
      source: "codehash",
      symbol: null,
    });
    expect(classifyStockToken(4663, UNLISTED_ISSUER_TOKEN, ISSUER_CODEHASH.toUpperCase().replace("0X", "0x")).source).toBe(
      "codehash"
    );
    expect(classifyStockToken(1, UNLISTED_ISSUER_TOKEN, ISSUER_CODEHASH).isStock).toBe(false);
    expect(classifyStockToken(4663, UNLISTED_ISSUER_TOKEN).isStock).toBe(false);
    expect(classifyStockToken(4663, UNLISTED_ISSUER_TOKEN, null).isStock).toBe(false);
  });

  it("T-S5: lookalikes are not Stock Tokens: the HOOD memecoin and the NVDA impostor", () => {
    expect(classifyStockToken(4663, HOOD_MEMECOIN, HOOD_MEMECOIN_CODEHASH).isStock).toBe(false);
    expect(classifyStockToken(4663, NVDA_IMPOSTOR, NVDA_IMPOSTOR_CODEHASH).isStock).toBe(false);
    expect(classifyStockToken(4663, USDG).isStock).toBe(false);
    expect(classifyStockToken(4663, WETH_4663).isStock).toBe(false);
  });

  it("T-S6: native ETH is never a Stock Token", () => {
    expect(classifyStockToken(4663, NATIVE)).toEqual({ isStock: false, source: null, symbol: null });
    expect(classifyStockToken(1, NATIVE, ISSUER_CODEHASH).isStock).toBe(false);
  });

  it("T-S7: env extras are Stock Tokens; the registry outranks them, and both outrank the codehash", () => {
    vi.stubEnv("SWAP_STOCK_TOKENS_EXTRA", `4663:${UNLISTED_ISSUER_TOKEN}:NEWT,4663:${NVDA}:OTHER`);
    resetRegionConfigCache();
    expect(classifyStockToken(4663, UNLISTED_ISSUER_TOKEN, ISSUER_CODEHASH)).toEqual({
      isStock: true,
      source: "extra",
      symbol: "NEWT",
    });
    expect(classifyStockToken(4663, NVDA)).toEqual({ isStock: true, source: "list", symbol: "NVDA" });
  });
});

describe("noteUnlistedStockToken", () => {
  const unlisted = { chainId: 4663, address: UNLISTED_ISSUER_TOKEN, symbol: "NEWT" };
  const lines = () => warn.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>);

  it("T-S8: logs a codehash-only token once per address per process", () => {
    const verdict = classifyStockToken(4663, UNLISTED_ISSUER_TOKEN, ISSUER_CODEHASH);
    noteUnlistedStockToken(unlisted, verdict);
    noteUnlistedStockToken({ ...unlisted, address: getAddress(UNLISTED_ISSUER_TOKEN) }, verdict);
    noteUnlistedStockToken(unlisted, verdict);
    expect(lines()).toEqual([
      { level: "warn", scope: "swap", message: "stock_token.unlisted", chainId: 4663, address: UNLISTED_ISSUER_TOKEN, symbol: "NEWT" },
    ]);
  });

  it("T-S9: stays silent for listed, extra and non-stock tokens, and sanitizes a hostile symbol", () => {
    noteUnlistedStockToken({ chainId: 4663, address: NVDA, symbol: "NVDA" }, classifyStockToken(4663, NVDA));
    noteUnlistedStockToken({ chainId: 4663, address: USDG, symbol: "USDG" }, classifyStockToken(4663, USDG));
    expect(lines()).toEqual([]);

    const hostile = { chainId: 4663, address: UNLISTED_ISSUER_TOKEN, symbol: `NV‮DA${"X".repeat(40_000)}` };
    noteUnlistedStockToken(hostile, classifyStockToken(4663, UNLISTED_ISSUER_TOKEN, ISSUER_CODEHASH));
    const [line] = lines();
    expect(line?.symbol).toBe(`NVDA${"X".repeat(11)}…`);
  });
});

describe("the issuer codehash (correction C1 to the brief)", () => {
  it("T-S10: keccak256 of the 283 raw bytes is the registry codehash, not the brief's sha256", () => {
    expect(TEMPLATE_HEX.length).toBe(568); // the brief's "568 bytes" was the 0x-prefixed STRING
    expect(size(TEMPLATE_HEX)).toBe(283);
    expect(keccak256(TEMPLATE_HEX)).toBe(ISSUER_CODEHASH);
    expect(STOCK_TOKEN_REGISTRY.chains["4663"]!.issuerCodehashes).toContain(keccak256(TEMPLATE_HEX));

    // The brief's "sha256 prefix dd432f8669cd184f" is the sha256 of the hex STRING;
    // a detector built from it would never match and would silently fail open.
    const briefValue = createHash("sha256").update(TEMPLATE_HEX.toLowerCase(), "utf8").digest("hex");
    expect(briefValue.startsWith("dd432f8669cd184f")).toBe(true);
    expect(sha256(TEMPLATE_HEX).startsWith("0x399ec4bc")).toBe(true);
    expect(keccak256(TEMPLATE_HEX)).not.toContain(briefValue.slice(0, 16));
    expect(classifyStockToken(4663, UNLISTED_ISSUER_TOKEN, `0x${briefValue}`).isStock).toBe(false);
  });
});
