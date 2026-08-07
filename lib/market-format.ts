/**
 * market-format — THE delta formatter + intensity ladder for market numbers.
 *
 * docs/AURORA.md → "Data-viz rules" (DELTA FORMATTER) and "Component grammar"
 * → DELTA CELLS. This is the single module every delta on the platform flows
 * through — a percent change rendered anywhere else is a review defect.
 *
 * Formatting laws (fixed decimals per band, so digits never jitter):
 *   - always signed; negatives use the true minus U+2212, never the hyphen
 *   - |Δ| <  10%   → one decimal        "+4.2%" / "−4.2%"
 *   - |Δ| < 1000%  → no decimals        "+312%" / "−312%"
 *   - Δ  ≥ 1000%   → ×-multiplier notation "×12.4" (the moonshot register —
 *     rendered in --gold, gold's only data role). The multiplier is the true
 *     price ratio 1 + Δ/100, and "×" itself encodes direction: only a gain
 *     can reach the band, so the glyph replaces the "+".
 *   - missing / non-finite → em dash (numbers never skeleton)
 *
 * Intensity ladder (4 steps; the chip step is Comfortable-only — DECISION D5
 * collapses dense/pit to 3 steps: text color + heat edge only):
 *   flat     |Δ| < 0.5%      muted text, sign still present
 *   moving   0.5% ≤ |Δ| < 10%  positive-/negative-text token
 *   surging  10% ≤ |Δ| ≤ 25%   + chip (raw hue at 0.12 bg / 0.25 border)
 *   ripping  |Δ| > 25%         chip + inset 2px heat edge on the ROW in the
 *                              raw hue (.row-edge-positive/.row-edge-negative,
 *                              app/globals.css — a shadow-* utility would trip
 *                              the aurora-lint elevation gate)
 *
 * Direction is ALWAYS double-encoded (sign character + color) — colorblind-
 * safe by construction; the ladder only ever adds emphasis on top.
 *
 * Typography is the call site's half of the contract: every delta sits in a
 * right-aligned `.num` (Geist Mono, tabular-nums) cell. USD amounts stay with
 * lib/format's money module (formatUsdCompact et al.) — this module owns the
 * delta column rules only.
 */

import { EM_DASH, toFiniteNumber } from "@/lib/format";
import type { DensityLevel } from "@/lib/density";

export { EM_DASH };

/** True minus, U+2212 — the hyphen-minus is a typography defect in deltas. */
export const MINUS = "−";

/** Δ ≥ this percent renders as a ×-multiplier in gold. */
export const MULTIPLIER_MIN_PCT = 1000;

/* Ladder band edges, in |Δ| percent. */
export const FLAT_MAX_PCT = 0.5; // exclusive upper edge of "flat"
export const MOVING_MAX_PCT = 10; // exclusive upper edge of "moving"
export const SURGING_MAX_PCT = 25; // inclusive upper edge of "surging"

export type DeltaTier = "flat" | "moving" | "surging" | "ripping";
export type DeltaDirection = "up" | "down" | "flat";

export interface DeltaCell {
  /** Rendered text: "+4.2%", "−312%", "×12.4", or the em dash. */
  text: string;
  /** Ladder tier, or null when the value is missing/non-finite. */
  tier: DeltaTier | null;
  direction: DeltaDirection;
  /** True when the ×-multiplier (moonshot) notation is engaged. */
  multiplier: boolean;
  /** Classes for the delta span itself (color, plus chip chrome when due). */
  className: string;
  /**
   * Class the ROW must carry when the ladder demands the raw-hue heat edge
   * ("" otherwise). Defined in app/globals.css, not as a shadow-* utility.
   */
  rowEdgeClass: string;
}

/**
 * Signed percent delta per the Data-viz rules. Accepts the API's
 * string-or-number values; anything non-finite renders the em dash.
 */
export function formatDelta(value: string | number | null | undefined): string {
  const n = toFiniteNumber(value);
  if (n == null) return EM_DASH;
  if (n >= MULTIPLIER_MIN_PCT) {
    return `×${(1 + n / 100).toFixed(1)}`;
  }
  const abs = Math.abs(n);
  const sign = n > 0 ? "+" : n < 0 ? MINUS : "";
  return `${sign}${abs.toFixed(abs < MOVING_MAX_PCT ? 1 : 0)}%`;
}

/** Ladder tier for a finite percent delta. */
export function deltaTier(pct: number): DeltaTier {
  const abs = Math.abs(pct);
  if (abs < FLAT_MAX_PCT) return "flat";
  if (abs < MOVING_MAX_PCT) return "moving";
  if (abs <= SURGING_MAX_PCT) return "surging";
  return "ripping";
}

const CHIP_UP =
  "inline-flex items-center rounded border px-1 py-px bg-positive/[0.12] border-positive/[0.25]";
const CHIP_DOWN =
  "inline-flex items-center rounded border px-1 py-px bg-negative/[0.12] border-negative/[0.25]";

export interface DeltaCellOptions {
  /**
   * Effective table density. The chip step renders only in "comfortable";
   * "dense"/"pit" collapse the ladder to 3 steps (DECISION D5) — text color
   * plus, for ripping, the row heat edge. Defaults to "comfortable".
   */
  density?: DensityLevel;
}

/**
 * The complete delta cell: text + tier + the token-derived classes the cell
 * and its row need. One call site per table column; nothing else decides
 * delta presentation.
 */
export function deltaCell(
  value: string | number | null | undefined,
  options?: DeltaCellOptions
): DeltaCell {
  const n = toFiniteNumber(value);
  if (n == null) {
    return {
      text: EM_DASH,
      tier: null,
      direction: "flat",
      multiplier: false,
      className: "text-muted-foreground/50",
      rowEdgeClass: "",
    };
  }

  const tier = deltaTier(n);
  const direction: DeltaDirection = n > 0 ? "up" : n < 0 ? "down" : "flat";
  const multiplier = n >= MULTIPLIER_MIN_PCT;
  const density = options?.density ?? "comfortable";

  const textClass = multiplier
    ? "text-gold"
    : tier === "flat"
      ? "text-muted-foreground"
      : direction === "up"
        ? "text-positive-text"
        : "text-negative-text";

  const chip =
    density === "comfortable" && (tier === "surging" || tier === "ripping")
      ? direction === "up"
        ? CHIP_UP
        : CHIP_DOWN
      : "";

  return {
    text: formatDelta(n),
    tier,
    direction,
    multiplier,
    className: chip ? `${chip} ${textClass}` : textClass,
    rowEdgeClass:
      tier === "ripping"
        ? direction === "up"
          ? "row-edge-positive"
          : "row-edge-negative"
        : "",
  };
}
