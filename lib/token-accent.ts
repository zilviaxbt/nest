/**
 * token-accent — accentGuard for the per-token identity color.
 *
 * docs/AURORA.md → "Data-viz rules" (TOKEN-ACCENT GUARDRAILS) and the Wave 2
 * acceptance: a pair page may flood its three sanctioned surfaces with
 * `tokenAccentTriple(symbol)` ONLY when that hue keeps a circular distance of
 * at least 25° from the live theme's --positive AND --negative hues —
 * otherwise the accent falls back to var(--primary). Direction (red/green)
 * belongs exclusively to the market tier; an accent that could be mistaken
 * for it never ships.
 *
 * Split so the guard MATH is pure and testable (lib/token-accent.test.ts
 * sweeps it against every emitted theme block in app/globals.css):
 *
 *   guardTokenAccent(triple, hues)  — pure decision
 *   guardedTokenAccent(triple)      — reads the live theme's market hues via
 *                                     getComputedStyle on <html> (cheap, and
 *                                     cached per data-theme attribute), then
 *                                     applies the pure guard
 *
 * The returned string is the value to set INLINE as `--token-accent`
 * (either a bare "H S% L%" triple or the literal "var(--primary)") — both
 * compose with the frozen hsl(var(--x) / alpha) runtime contract.
 */

/** Minimum circular hue distance (degrees) from both market hues. */
export const ACCENT_GUARD_MIN_HUE_DIST = 25;

/** The guard's fallback: the theme's own voice. */
export const ACCENT_FALLBACK = "var(--primary)";

/** The two hues the guard defends. */
export interface MarketHues {
  positive: number;
  negative: number;
}

/** Circular distance between two hues, in degrees (0–180). */
export function circularHueDist(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

/**
 * Hue (0–359.999) of a bare `H S% L%` triple, or null when the value isn't
 * one (empty var, hex, keyword…). Tolerates the negative/fractional hues the
 * generator may emit.
 */
export function parseTripleHue(value: string | null | undefined): number | null {
  if (!value) return null;
  const m = value.trim().match(/^(-?[\d.]+)(?:\s+[\d.]+%\s+[\d.]+%)?$/);
  if (!m) return null;
  const h = Number(m[1]);
  if (!Number.isFinite(h)) return null;
  return ((h % 360) + 360) % 360;
}

/**
 * The pure accentGuard: the accent triple survives only when its hue keeps
 * ≥ ACCENT_GUARD_MIN_HUE_DIST from BOTH market hues; anything closer — or
 * anything unparseable/unverifiable — yields var(--primary). Conservative by
 * construction: no verified distance, no token flood.
 */
export function guardTokenAccent(
  accentTriple: string,
  hues: MarketHues | null | undefined
): string {
  const hue = parseTripleHue(accentTriple);
  if (hue == null || hues == null) return ACCENT_FALLBACK;
  if (
    circularHueDist(hue, hues.positive) >= ACCENT_GUARD_MIN_HUE_DIST &&
    circularHueDist(hue, hues.negative) >= ACCENT_GUARD_MIN_HUE_DIST
  ) {
    return accentTriple;
  }
  return ACCENT_FALLBACK;
}

/* ── Live-theme plumbing ─────────────────────────────────────────────── */

let cachedThemeKey: string | null = null;
let cachedHues: MarketHues | null = null;

/**
 * The current theme's emitted --positive/--negative hues, read off
 * documentElement's computed style. One getComputedStyle per theme switch:
 * the result is cached against the html[data-theme] attribute (absent =
 * default theme), which is exactly what scopes the generated var blocks.
 */
export function readThemeMarketHues(): MarketHues | null {
  if (typeof document === "undefined") return null;
  const root = document.documentElement;
  const themeKey = root.getAttribute("data-theme") ?? "";
  if (themeKey === cachedThemeKey && cachedHues) return cachedHues;
  const styles = getComputedStyle(root);
  const positive = parseTripleHue(styles.getPropertyValue("--positive"));
  const negative = parseTripleHue(styles.getPropertyValue("--negative"));
  if (positive == null || negative == null) return null;
  cachedThemeKey = themeKey;
  cachedHues = { positive, negative };
  return cachedHues;
}

/** Test/HMR hatch — drops the per-theme cache. */
export function resetThemeMarketHuesCache(): void {
  cachedThemeKey = null;
  cachedHues = null;
}

/**
 * The governed per-token accent for the live theme: pass the raw
 * tokenAccentTriple(symbol) and set the result inline as `--token-accent`.
 * On the server (no DOM) this is always the primary fallback — the pair
 * organism is client-rendered, so real paints resolve against the real theme.
 */
export function guardedTokenAccent(accentTriple: string): string {
  return guardTokenAccent(accentTriple, readThemeMarketHues());
}
