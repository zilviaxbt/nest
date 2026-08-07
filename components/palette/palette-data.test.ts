import { describe, expect, it } from "vitest";
import {
  GRID_ROUTES,
  PALETTE_ROUTES,
  PALETTE_ZONES,
  buildPaletteActions,
  fuzzyScore,
  isGridRoute,
  isWalletAddress,
  parsePaletteQuery,
  poolTokenHits,
  rankActions,
  rankRoutes,
  resolveHexPaste,
  shortHex,
  tokenSearchHref,
  type PaletteActionContext,
} from "./palette-data";
import type { Pool } from "@/lib/types";

const ADDR = `0x${"ab12".repeat(10)}`; // 40 hex
const TX = `0x${"ab12".repeat(16)}`; // 64 hex

describe("parsePaletteQuery", () => {
  it("routes each sigil to its mode and trims the body", () => {
    expect(parsePaletteQuery("> density pit")).toEqual({ mode: "actions", body: "density pit" });
    expect(parsePaletteQuery("#hood")).toEqual({ mode: "tokens", body: "hood" });
    expect(parsePaletteQuery("@ 0xabc")).toEqual({ mode: "wallets", body: "0xabc" });
    expect(parsePaletteQuery("/screener")).toEqual({ mode: "routes", body: "screener" });
  });

  it("treats everything else as plain search", () => {
    expect(parsePaletteQuery("  hoodrat ")).toEqual({ mode: "search", body: "hoodrat" });
    expect(parsePaletteQuery("")).toEqual({ mode: "search", body: "" });
  });

  it("a bare sigil opens its mode with an empty body", () => {
    expect(parsePaletteQuery(">")).toEqual({ mode: "actions", body: "" });
    expect(parsePaletteQuery("/")).toEqual({ mode: "routes", body: "" });
  });
});

describe("resolveHexPaste", () => {
  it("resolves 40 hex chars to the explorer address route", () => {
    expect(resolveHexPaste(ADDR)).toEqual({
      kind: "address",
      value: ADDR,
      href: `/explorer/address/${ADDR}`,
    });
  });

  it("resolves 64 hex chars to the explorer tx route", () => {
    expect(resolveHexPaste(` ${TX} `)).toEqual({
      kind: "tx",
      value: TX,
      href: `/explorer/tx/${TX}`,
    });
  });

  it("rejects wrong lengths, missing prefixes, and non-hex", () => {
    expect(resolveHexPaste(ADDR.slice(0, -1))).toBeNull();
    expect(resolveHexPaste(ADDR.slice(2))).toBeNull();
    expect(resolveHexPaste(`0x${"zz".repeat(20)}`)).toBeNull();
    expect(resolveHexPaste("hoodrat")).toBeNull();
  });

  it("isWalletAddress mirrors the 40-hex heuristic", () => {
    expect(isWalletAddress(ADDR)).toBe(true);
    expect(isWalletAddress(TX)).toBe(false);
  });
});

describe("shortHex", () => {
  it("middle-ellipsizes long values and passes short ones through", () => {
    expect(shortHex(ADDR)).toBe(`${ADDR.slice(0, 6)}…${ADDR.slice(-4)}`);
    expect(shortHex("0x1234")).toBe("0x1234");
    expect(shortHex(null)).toBe("");
  });
});

describe("fuzzyScore", () => {
  it("ranks exact > prefix > substring > subsequence > none", () => {
    const exact = fuzzyScore("swap", "swap");
    const prefix = fuzzyScore("swa", "swap");
    const substring = fuzzyScore("wap", "swap");
    const subsequence = fuzzyScore("sap", "swap");
    const none = fuzzyScore("xyz", "swap");
    expect(exact).toBeGreaterThan(prefix);
    expect(prefix).toBeGreaterThan(substring);
    expect(substring).toBeGreaterThan(subsequence);
    expect(subsequence).toBeGreaterThan(none);
    expect(none).toBe(0);
  });

  it("empty queries match everything; case is ignored", () => {
    expect(fuzzyScore("", "anything")).toBeGreaterThan(0);
    expect(fuzzyScore("SWAP", "Swap")).toBe(100);
  });

  it("survives multi-word queries against decorated labels", () => {
    expect(fuzzyScore("gainers losers", "Gainers & Losers")).toBeGreaterThan(0);
    expect(fuzzyScore("density pit", "Density: Pit density Pit rows")).toBeGreaterThan(0);
  });
});

describe("route jump list", () => {
  it("every route is zoned and hrefs are unique", () => {
    const hrefs = new Set(PALETTE_ROUTES.map((r) => r.href));
    expect(hrefs.size).toBe(PALETTE_ROUTES.length);
    for (const r of PALETTE_ROUTES) {
      expect(PALETTE_ZONES).toContain(r.zone);
    }
  });

  it("rankRoutes finds by label, keyword, and href", () => {
    expect(rankRoutes("screener")[0]?.href).toBe("/screener");
    expect(rankRoutes("favorites")[0]?.href).toBe("/watchlist");
    expect(rankRoutes("/defi")[0]?.href).toBe("/defi");
    expect(rankRoutes("no-such-page")).toHaveLength(0);
  });
});

describe("actions registry", () => {
  const ctx: PaletteActionContext = {
    themes: [
      { id: "midnight-amber", label: "Midnight Amber", swatch: { bg: "#090b11", accent: "#fabd05" } },
      { id: "phosphor", label: "Phosphor", swatch: { bg: "#040604", accent: "#1aff1a" } },
      { id: "test-1", label: "Test 1", retired: true, swatch: { bg: "#0b0f14", accent: "#2bd4bd" } },
    ],
    activeThemeId: "midnight-amber",
    densities: [
      { id: "comfortable", label: "Comfortable" },
      { id: "dense", label: "Dense" },
      { id: "pit", label: "Pit" },
    ],
    activeDensity: "pit",
    onGridRoute: false,
  };

  it("offers every registered non-retired theme and every density", () => {
    const actions = buildPaletteActions(ctx);
    const themeIds = actions.filter((a) => a.kind === "theme").map((a) => a.arg);
    expect(themeIds).toEqual(["midnight-amber", "phosphor"]);
    const densityIds = actions.filter((a) => a.kind === "density").map((a) => a.arg);
    expect(densityIds).toEqual(["comfortable", "dense", "pit"]);
  });

  it("flags the current theme/density and never the others", () => {
    const actions = buildPaletteActions(ctx);
    expect(actions.find((a) => a.id === "theme:midnight-amber")?.current).toBe(true);
    expect(actions.find((a) => a.id === "theme:phosphor")?.current).toBe(false);
    expect(actions.find((a) => a.id === "density:pit")?.current).toBe(true);
  });

  it("System action exists only when a pair is registered, and owns 'current' under a system preference", () => {
    // No pair in the base ctx → no System row (real or absent).
    expect(buildPaletteActions(ctx).find((a) => a.id === "theme:system")).toBeUndefined();

    const paired: PaletteActionContext = {
      ...ctx,
      themes: [
        ...ctx.themes,
        { id: "daybreak", label: "Daybreak", swatch: { bg: "#faf8f5", accent: "#be7a04" } },
      ],
      systemPair: { light: "daybreak", dark: "midnight-amber" },
      activeThemeId: "system",
    };
    const actions = buildPaletteActions(paired);
    const system = actions.find((a) => a.id === "theme:system");
    expect(system?.arg).toBe("system");
    expect(system?.current).toBe(true);
    expect(system?.sub).toBe("Daybreak ⇄ Midnight Amber with your OS");
    // The sentinel matches no concrete theme row.
    for (const a of actions.filter((x) => x.kind === "theme" && x.id !== "theme:system")) {
      expect(a.current).toBe(false);
    }
  });

  it("board actions exist only on grid routes (real or absent)", () => {
    const off = buildPaletteActions(ctx).map((a) => a.kind);
    expect(off).not.toContain("grid-lock");
    expect(off).not.toContain("grid-reset");
    const on = buildPaletteActions({ ...ctx, onGridRoute: true }).map((a) => a.kind);
    expect(on).toContain("grid-lock");
    expect(on).toContain("grid-reset");
    expect(on).toContain("open-feed");
  });

  it("focus-chart rows mirror the board's registered chart count exactly", () => {
    // No registered charts (or no board) → no rows.
    expect(
      buildPaletteActions({ ...ctx, onGridRoute: true }).filter((a) => a.kind === "focus-chart")
    ).toHaveLength(0);
    expect(
      buildPaletteActions({ ...ctx, focusableCharts: 3 }).filter((a) => a.kind === "focus-chart")
    ).toHaveLength(0); // off grid routes the board can't exist
    const rows = buildPaletteActions({ ...ctx, onGridRoute: true, focusableCharts: 2 }).filter(
      (a) => a.kind === "focus-chart"
    );
    expect(rows.map((a) => a.id)).toEqual(["focus-chart:1", "focus-chart:2"]);
    expect(rows.map((a) => a.arg)).toEqual(["1", "2"]);
    // "> focus chart 2" resolves its row first; the count clamps at 9.
    const all = buildPaletteActions({ ...ctx, onGridRoute: true, focusableCharts: 99 });
    expect(all.filter((a) => a.kind === "focus-chart")).toHaveLength(9);
    expect(rankActions(rows, "focus chart 2")[0]?.id).toBe("focus-chart:2");
  });

  it("rankActions resolves the spec's '> density pit' and '> theme phosphor'", () => {
    const actions = buildPaletteActions(ctx);
    expect(rankActions(actions, "density pit")[0]?.id).toBe("density:pit");
    expect(rankActions(actions, "theme phosphor")[0]?.id).toBe("theme:phosphor");
    expect(rankActions(actions, "")).toHaveLength(actions.length);
  });

  it("isGridRoute matches exactly the grid routes", () => {
    for (const route of GRID_ROUTES) expect(isGridRoute(route)).toBe(true);
    expect(isGridRoute("/my-nest/")).toBe(true);
    expect(isGridRoute("/screener")).toBe(false);
    expect(isGridRoute(null)).toBe(false);
  });
});

function pool(over: Record<string, unknown> & { pool_name: string }): Pool {
  return {
    token0: "TOK",
    token1: "USDC",
    fee: null,
    ...over,
  } as Pool;
}

describe("poolTokenHits (# mode)", () => {
  const pools: Pool[] = [
    pool({
      pool_name: "HOOD/USDC",
      token0: "$HOOD",
      token1: "USDC",
      token0_asset_id: "0xhood",
      tvl_usd: 50_000,
      price_usd: 1.25,
      price_change_24h: 12.5,
    }),
    pool({
      pool_name: "HOOD/WETH",
      token0: "$HOOD",
      token1: "WETH",
      token0_asset_id: "0xHOOD",
      tvl_usd: 90_000,
    }),
    pool({
      pool_name: "RAT/USDC",
      token0: "RAT",
      token1: "USDC",
      token0_asset_id: "0xrat",
      tvl_usd: 10_000,
    }),
  ];

  it("dedupes to one row per base token, preferring the deeper pool", () => {
    const hits = poolTokenHits(pools, "hood");
    expect(hits).toHaveLength(1);
    expect(hits[0]?.pool.pool_name).toBe("HOOD/WETH");
    expect(hits[0]?.symbol).toBe("HOOD");
    expect(hits[0]?.pairLabel).toBe("HOOD/WETH");
  });

  it("empty query returns the deduped cache ranked by TVL", () => {
    const hits = poolTokenHits(pools, "");
    expect(hits.map((h) => h.pool.pool_name)).toEqual(["HOOD/WETH", "RAT/USDC"]);
  });

  it("matches the quote side too and misses cleanly", () => {
    const hits = poolTokenHits(pools, "usdc");
    expect(hits.length).toBeGreaterThan(0);
    expect(poolTokenHits(pools, "zzz")).toHaveLength(0);
  });

  it("carries live price and delta through when the rollup has them", () => {
    const hit = poolTokenHits([pools[0]], "hood")[0];
    expect(hit?.priceUsd).toBe(1.25);
    expect(hit?.change24h).toBe(12.5);
    expect(hit?.tvlUsd).toBe(50_000);
  });
});

describe("tokenSearchHref", () => {
  const pools = [pool({ pool_name: "HOOD/USDC", token0_asset_id: "0xhood" })];

  it("prefers a pair page when a returned pool carries the token", () => {
    // encodePoolNameForUrl swaps "/" for "~" so Next matches one segment.
    expect(tokenSearchHref({ asset_id: "0xHOOD" }, pools)).toBe("/pair/HOOD~USDC");
  });

  it("falls back to the token page, then /search", () => {
    expect(tokenSearchHref({ asset_id: "0xother" }, pools)).toBe("/token/0xother");
    expect(tokenSearchHref({ asset_id: "" }, [])).toBe("/search");
  });
});
