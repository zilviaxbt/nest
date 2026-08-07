import { describe, expect, it } from "vitest";
import {
  SHARE_CARD_HEIGHT,
  SHARE_CARD_MAX_STATS,
  SHARE_CARD_WATERMARK_MAX_OPACITY,
  SHARE_CARD_WIDTH,
  buildPairShareCardSvg,
  buildShareCardText,
  bytesToBase64,
  clampWatermarkOpacity,
  escapeXml,
  tripleToHsl,
  type ShareCardData,
  type ShareCardTheme,
} from "./share-card";

const DATA: ShareCardData = {
  baseSymbol: "HOOD<RAT>",
  quoteSymbol: "USDC",
  priceText: "$0.0052",
  deltaText: "+4.2%",
  stats: [
    { label: "TVL", value: "$1.24M" },
    { label: "24h volume", value: "$310K" },
    { label: "24h trades", value: "1,204" },
    { label: "Fee", value: "0.3%" },
    { label: "overflow", value: "never renders" },
  ],
  footerUrl: "nest.example/pair/HOOD-USDC",
  timestampText: "2026-08-07 14:03 UTC",
};

const THEME: ShareCardTheme = {
  background: "hsl(225 30% 7%)",
  foreground: "hsl(210 20% 92%)",
  muted: "hsl(220 12% 62%)",
  border: "hsl(222 20% 16%)",
  accent: "hsl(96 70% 54%)",
  delta: "hsl(152 60% 55%)",
  displayFamily: "Clash Display, ui-sans-serif",
  monoFamily: "Geist Mono, monospace",
  sansFamily: "Satoshi, ui-sans-serif",
};

describe("escapeXml", () => {
  it("escapes the five XML metacharacters", () => {
    expect(escapeXml(`<&>"'`)).toBe("&lt;&amp;&gt;&quot;&apos;");
    expect(escapeXml("plain")).toBe("plain");
  });
});

describe("clampWatermarkOpacity", () => {
  it("defaults to the ceiling and never exceeds it", () => {
    expect(clampWatermarkOpacity(undefined)).toBe(SHARE_CARD_WATERMARK_MAX_OPACITY);
    expect(clampWatermarkOpacity(0.5)).toBe(SHARE_CARD_WATERMARK_MAX_OPACITY);
    expect(clampWatermarkOpacity(0.02)).toBe(0.02);
    expect(clampWatermarkOpacity(-1)).toBe(SHARE_CARD_WATERMARK_MAX_OPACITY);
    expect(clampWatermarkOpacity(NaN)).toBe(SHARE_CARD_WATERMARK_MAX_OPACITY);
  });
});

describe("buildPairShareCardSvg", () => {
  const svg = buildPairShareCardSvg(DATA, THEME);

  it("emits a standalone SVG at the card size", () => {
    expect(svg.startsWith(`<svg xmlns="http://www.w3.org/2000/svg"`)).toBe(true);
    expect(svg).toContain(`width="${SHARE_CARD_WIDTH}"`);
    expect(svg).toContain(`height="${SHARE_CARD_HEIGHT}"`);
    expect(svg.endsWith("</svg>")).toBe(true);
  });

  it("escapes user-controlled text (symbols can't inject markup)", () => {
    expect(svg).toContain("HOOD&lt;RAT&gt;");
    expect(svg).not.toContain("HOOD<RAT>");
  });

  it("clamps the bowl watermark to ≤ 4% even when asked for more", () => {
    const loud = buildPairShareCardSvg(DATA, THEME, { watermarkOpacity: 0.9 });
    expect(loud).toContain(`opacity="${SHARE_CARD_WATERMARK_MAX_OPACITY}"`);
    const quiet = buildPairShareCardSvg(DATA, THEME, { watermarkOpacity: 0.01 });
    expect(quiet).toContain(`opacity="0.01"`);
  });

  it("renders at most four stat slots", () => {
    expect(svg).toContain("TVL");
    expect(svg).toContain("FEE");
    expect(svg).not.toContain("overflow");
    expect(DATA.stats.length).toBeGreaterThan(SHARE_CARD_MAX_STATS);
  });

  it("carries the resolved theme colors and font stacks", () => {
    expect(svg).toContain(THEME.accent);
    expect(svg).toContain(THEME.delta);
    expect(svg).toContain("Clash Display, ui-sans-serif");
  });

  it("embeds font CSS only when it is markup-free", () => {
    const withFont = buildPairShareCardSvg(DATA, {
      ...THEME,
      fontCss: `@font-face{font-family:"Clash Display";src:url(data:font/woff2;base64,AAAA) format("woff2")}`,
    });
    expect(withFont).toContain("<defs><style>@font-face");
    const hostile = buildPairShareCardSvg(DATA, {
      ...THEME,
      fontCss: `</style><script>alert(1)</script>`,
    });
    expect(hostile).not.toContain("script");
    expect(hostile).not.toContain("<defs>");
  });
});

describe("tripleToHsl", () => {
  it("converts bare triples to legacy comma HSL and falls back otherwise", () => {
    expect(tripleToHsl("225 30% 7%", "x")).toBe("hsl(225, 30%, 7%)");
    expect(tripleToHsl(" 45.5 96% 50% ", "x")).toBe("hsl(45.5, 96%, 50%)");
    expect(tripleToHsl("var(--primary)", "fallback")).toBe("fallback");
    expect(tripleToHsl("", "fallback")).toBe("fallback");
    expect(tripleToHsl(null, "fallback")).toBe("fallback");
  });
});

describe("bytesToBase64", () => {
  it("matches the canonical padded encoding", () => {
    expect(bytesToBase64(new TextEncoder().encode("Man"))).toBe("TWFu");
    expect(bytesToBase64(new TextEncoder().encode("Ma"))).toBe("TWE=");
    expect(bytesToBase64(new TextEncoder().encode("M"))).toBe("TQ==");
    expect(bytesToBase64(new Uint8Array(0))).toBe("");
  });
});

describe("buildShareCardText", () => {
  it("compresses the card into a mono-voiced paste", () => {
    const text = buildShareCardText(DATA);
    expect(text).toContain("HOOD<RAT>/USDC on Nest — $0.0052 (+4.2% 24h)");
    expect(text).toContain("TVL $1.24M");
    expect(text.endsWith(DATA.footerUrl)).toBe(true);
    expect(text).not.toContain("overflow");
  });
});
