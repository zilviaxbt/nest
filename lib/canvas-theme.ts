/**
 * Theme tokens for CANVAS drawing.
 *
 * Canvas takes color strings, not classes, so a `<canvas>` cannot inherit the
 * theme the way every other surface does — which is how raw hex ends up in
 * draw code (aurora-lint's raw-color gate exists for exactly that). This reads
 * the live token values off the document element instead, so a canvas repaints
 * in whatever theme is active.
 *
 * Same technique PriceChart uses (components/chart/PriceChart.tsx →
 * resolveCssColor); kept here rather than imported from there because the
 * chart is a heavy client bundle and this is three lines of DOM. Converging
 * the two is a fine daylight cleanup.
 */

/** `--token` (an "H S% L%" triple) → a canvas-ready color string. */
export function tokenColor(token: string, alpha = 1, fallback = "rgba(128,134,145,0.7)"): string {
  if (typeof window === "undefined") return fallback;
  try {
    const raw = getComputedStyle(document.documentElement)
      .getPropertyValue(`--${token}`)
      .trim();
    if (!raw) return fallback;
    // Emitted tokens can alias each other (--btn-ink: var(--btn)).
    const nested = raw.match(/^var\(--([^)]+)\)$/);
    if (nested) return tokenColor(nested[1], alpha, fallback);
    if (raw.startsWith("#") || raw.startsWith("rgb")) return raw;
    // "H S% L%" — the shape every generated theme token uses.
    const [h, s, l] = raw.split(/\s+/);
    if (!h || !s || !l) return fallback;
    return `hsl(${h} ${s} ${l} / ${alpha})`;
  } catch {
    return fallback;
  }
}
