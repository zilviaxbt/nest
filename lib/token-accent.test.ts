/**
 * accentGuard × every emitted theme — the Wave 2 acceptance gate
 * (docs/AURORA.md → Rollout waves → WAVE 2: "token-accent clamp verified
 * across all 15 themes (automated: … hue-distance vs positive/negative ≥ 25°
 * or falls back to primary)").
 *
 * The market hues under test are the EMITTED ones: for each themes/seeds/
 * *.json seed, the generated `[data-theme]` block is parsed out of
 * app/globals.css between its `@theme:<id>:begin/end` markers (themes:check
 * already CI-gates that those blocks match the generator, so parsing the
 * emitted CSS *is* running the derivation). Seeds without an emitted block
 * (parked Daybreak) are skipped but accounted for.
 *
 * For every theme, a 0–350°-step-10 sweep of candidate accent hues asserts
 * the guard math both ways: accents that survive keep ≥ 25° circular
 * distance from that theme's --positive AND --negative; anything closer
 * falls back to var(--primary).
 */

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { tokenAccentTriple } from "@/lib/format";
import {
  ACCENT_FALLBACK,
  ACCENT_GUARD_MIN_HUE_DIST,
  circularHueDist,
  guardTokenAccent,
  guardedTokenAccent,
  parseTripleHue,
  type MarketHues,
} from "@/lib/token-accent";

const ROOT = path.resolve(__dirname, "..");

function seedIds(): string[] {
  return readdirSync(path.join(ROOT, "themes", "seeds"))
    .filter((f) => f.endsWith(".json"))
    .map((f) => f.replace(/\.json$/, ""))
    .sort();
}

/** Emitted market hues for one theme id, from its globals.css marker block. */
function emittedMarketHues(css: string, id: string): MarketHues | null {
  const esc = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const block = css.match(
    new RegExp(`/\\* @theme:${esc}:begin \\*/([\\s\\S]*?)/\\* @theme:${esc}:end \\*/`)
  );
  if (!block) return null;
  const read = (token: string): number | null => {
    const m = block[1].match(new RegExp(`--${token}:\\s*([^;]+);`));
    return m ? parseTripleHue(m[1].replace(/\/\*.*$/, "").trim()) : null;
  };
  const positive = read("positive");
  const negative = read("negative");
  if (positive == null || negative == null) return null;
  return { positive, negative };
}

const css = readFileSync(path.join(ROOT, "app", "globals.css"), "utf8");
const themes = seedIds()
  .map((id) => ({ id, hues: emittedMarketHues(css, id) }))
  .filter((t): t is { id: string; hues: MarketHues } => t.hues != null);

describe("accentGuard across every emitted theme", () => {
  it("covers every emitted theme (no seed skipped)", () => {
    // Wave 6: daybreak shipped (light polarity), so no seed is parked any
    // more — every seed must emit, and a skip can only be a parse failure.
    expect(themes.length).toBeGreaterThanOrEqual(16);
    const emitted = new Set(themes.map((t) => t.id));
    const skipped = seedIds().filter((id) => !emitted.has(id));
    expect(skipped).toEqual([]);
  });

  for (const { id, hues } of themes) {
    it(`${id}: sweep 0–350° — survivors keep ≥ ${ACCENT_GUARD_MIN_HUE_DIST}° from positive (${hues.positive}°) and negative (${hues.negative}°)`, () => {
      let passed = 0;
      let fellBack = 0;
      for (let hue = 0; hue <= 350; hue += 10) {
        const triple = `${hue} 70% 54%`;
        const guarded = guardTokenAccent(triple, hues);
        const minDist = Math.min(
          circularHueDist(hue, hues.positive),
          circularHueDist(hue, hues.negative)
        );
        if (minDist >= ACCENT_GUARD_MIN_HUE_DIST) {
          expect(guarded, `hue ${hue}° (dist ${minDist}°) must survive`).toBe(triple);
          passed++;
        } else {
          expect(guarded, `hue ${hue}° (dist ${minDist}°) must fall back`).toBe(
            ACCENT_FALLBACK
          );
          fellBack++;
        }
      }
      // The guard must be a filter, never a constant: both branches exercised.
      expect(passed).toBeGreaterThan(0);
      expect(fellBack).toBeGreaterThan(0);
    });
  }

  it("real symbol accents flow through the same clamp + guard", () => {
    for (const { hues } of themes) {
      for (const symbol of ["HENS", "WETH", "NST", "$OVO", "a"]) {
        const triple = tokenAccentTriple(symbol);
        const guarded = guardTokenAccent(triple, hues);
        if (guarded !== ACCENT_FALLBACK) {
          const hue = parseTripleHue(guarded)!;
          expect(circularHueDist(hue, hues.positive)).toBeGreaterThanOrEqual(
            ACCENT_GUARD_MIN_HUE_DIST
          );
          expect(circularHueDist(hue, hues.negative)).toBeGreaterThanOrEqual(
            ACCENT_GUARD_MIN_HUE_DIST
          );
        }
      }
    }
  });
});

describe("guard math edges", () => {
  it("circular distance wraps (350° vs 10° = 20°)", () => {
    expect(circularHueDist(350, 10)).toBe(20);
    expect(circularHueDist(0, 180)).toBe(180);
    expect(circularHueDist(90, 90)).toBe(0);
  });

  it("boundary: exactly 25° from both hues survives; 24.9° falls back", () => {
    const hues: MarketHues = { positive: 100, negative: 300 };
    expect(guardTokenAccent("125 70% 54%", hues)).toBe("125 70% 54%");
    expect(guardTokenAccent("124.9 70% 54%", hues)).toBe(ACCENT_FALLBACK);
  });

  it("parses generator-style triples and rejects non-triples", () => {
    expect(parseTripleHue("359 87.2% 65.4%")).toBeCloseTo(359);
    expect(parseTripleHue("  152 72% 46%  ")).toBe(152);
    expect(parseTripleHue("var(--primary)")).toBeNull();
    expect(parseTripleHue("#22c55e")).toBeNull();
    expect(parseTripleHue("")).toBeNull();
    expect(parseTripleHue(null)).toBeNull();
  });

  it("unverifiable input falls back to primary (conservative guard)", () => {
    expect(guardTokenAccent("not a triple", { positive: 152, negative: 356 })).toBe(
      ACCENT_FALLBACK
    );
    expect(guardTokenAccent("200 70% 54%", null)).toBe(ACCENT_FALLBACK);
  });

  it("guardedTokenAccent without a DOM (SSR) is the primary fallback", () => {
    expect(guardedTokenAccent("200 70% 54%")).toBe(ACCENT_FALLBACK);
  });
});
