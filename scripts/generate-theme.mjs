#!/usr/bin/env node
/**
 * generate-theme.mjs — AURORA seed-based theme generator (docs/AURORA.md,
 * "Token constitution"). Node >= 18, ESM, zero dependencies.
 *
 * A theme is a seed file (themes/seeds/<id>.json); every token derives
 * mechanically from ~5 seed colors in OKLab at AUTHORING time and is emitted
 * as bare "H S% L%" HSL triples, so the runtime contract — bare triples,
 * hsl(var(--x) / alpha) composition, [data-theme] var blocks — survives
 * byte-for-byte. Hand-editing an emitted block is a lint error; regenerate.
 *
 * CLI:
 *   node scripts/generate-theme.mjs --seed themes/seeds/<id>.json   one theme
 *   node scripts/generate-theme.mjs --all                           every seed
 *   node scripts/generate-theme.mjs --check    CI: regenerate in-memory, diff
 *                                              against app/globals.css and
 *                                              lib/themes.ts, validate; exit 1
 *                                              on drift or violation
 *   node scripts/generate-theme.mjs --print    stdout only, no writes
 *   node scripts/generate-theme.mjs --report   contrast matrix per theme
 */

import { readFileSync, writeFileSync, readdirSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SEEDS_DIR = path.join(ROOT, "themes", "seeds");
const GLOBALS_CSS = path.join(ROOT, "app", "globals.css");
const THEMES_TS = path.join(ROOT, "lib", "themes.ts");

/* ────────────────────────────────────────────────────────────────────────
 * Color math — sRGB ⇄ OKLab / OKLCh (Björn Ottosson's matrices) + WCAG
 * relative-luminance contrast. All rgb values are floats in [0, 1]; no 8-bit
 * quantization happens anywhere in the pipeline, so seed triples round-trip
 * exactly ("H S% L%" in → identical "H S% L%" out when a formula is identity).
 * ──────────────────────────────────────────────────────────────────────── */

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const clamp01 = (x) => clamp(x, 0, 1);

function hslToRgb(h, s, l) {
  // h in degrees, s/l in [0,1]
  h = ((h % 360) + 360) % 360;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const hp = h / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  let r = 0,
    g = 0,
    b = 0;
  if (hp < 1) [r, g, b] = [c, x, 0];
  else if (hp < 2) [r, g, b] = [x, c, 0];
  else if (hp < 3) [r, g, b] = [0, c, x];
  else if (hp < 4) [r, g, b] = [0, x, c];
  else if (hp < 5) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  const m = l - c / 2;
  return { r: r + m, g: g + m, b: b + m };
}

function rgbToHsl({ r, g, b }) {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  let h = 0;
  let s = 0;
  if (d > 1e-9) {
    s = d / (1 - Math.abs(2 * l - 1));
    if (max === r) h = 60 * (((g - b) / d) % 6);
    else if (max === g) h = 60 * ((b - r) / d + 2);
    else h = 60 * ((r - g) / d + 4);
  }
  h = ((h % 360) + 360) % 360;
  return { h, s, l };
}

const srgbToLinear = (c) =>
  c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
const linearToSrgb = (c) =>
  c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;

function rgbToOklab({ r, g, b }) {
  const lr = srgbToLinear(r);
  const lg = srgbToLinear(g);
  const lb = srgbToLinear(b);
  const l = 0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb;
  const m = 0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb;
  const s = 0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb;
  const l_ = Math.cbrt(l);
  const m_ = Math.cbrt(m);
  const s_ = Math.cbrt(s);
  return {
    L: 0.2104542553 * l_ + 0.793617785 * m_ - 0.0040720468 * s_,
    a: 1.9779984951 * l_ - 2.428592205 * m_ + 0.4505937099 * s_,
    b: 0.0259040371 * l_ + 0.7827717662 * m_ - 0.808675766 * s_,
  };
}

function oklabToRgb({ L, a, b }) {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;
  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;
  return {
    r: clamp01(linearToSrgb(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s)),
    g: clamp01(linearToSrgb(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s)),
    b: clamp01(linearToSrgb(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s)),
  };
}

const okL = (rgb) => rgbToOklab(rgb).L;

function oklabToOklch({ L, a, b }) {
  return { L, C: Math.hypot(a, b), h: (Math.atan2(b, a) * 180) / Math.PI };
}
function oklchToOklab({ L, C, h }) {
  const hr = (h * Math.PI) / 180;
  return { L, a: C * Math.cos(hr), b: C * Math.sin(hr) };
}

/** mix(a, b, p) = color-mix(in oklab, a, b p%) — linear OKLab interpolation. */
function mixOk(rgbA, rgbB, p) {
  const A = rgbToOklab(rgbA);
  const B = rgbToOklab(rgbB);
  const t = p / 100;
  return oklabToRgb({
    L: A.L + (B.L - A.L) * t,
    a: A.a + (B.a - A.a) * t,
    b: A.b + (B.b - A.b) * t,
  });
}

function deltaEok(rgbA, rgbB) {
  const A = rgbToOklab(rgbA);
  const B = rgbToOklab(rgbB);
  return Math.hypot(A.L - B.L, A.a - B.a, A.b - B.b);
}

/** WCAG 2.x relative luminance + contrast ratio. */
function relLuminance({ r, g, b }) {
  return (
    0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b)
  );
}
function contrastRatio(rgbA, rgbB) {
  const la = relLuminance(rgbA);
  const lb = relLuminance(rgbB);
  const [hi, lo] = la >= lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}

/** Deuteranopia simulation (Viénot/Brettel LMS projection) for validation 9. */
function simulateDeutan(rgb) {
  const lr = srgbToLinear(rgb.r);
  const lg = srgbToLinear(rgb.g);
  const lb = srgbToLinear(rgb.b);
  const L = 17.8824 * lr + 43.5161 * lg + 4.11935 * lb;
  const S = 0.0299566 * lr + 0.184309 * lg + 1.46709 * lb;
  const M = 0.494207 * L + 1.24827 * S; // deutan projection: M from L and S
  const r2 = 0.080944447 * L - 0.130504409 * M + 0.116721066 * S;
  const g2 = -0.010248533 * L + 0.054018462 * M - 0.113614708 * S;
  const b2 = -0.000365297 * L - 0.004121614 * M + 0.693511405 * S;
  return {
    r: clamp01(linearToSrgb(r2)),
    g: clamp01(linearToSrgb(g2)),
    b: clamp01(linearToSrgb(b2)),
  };
}

/* ── parsing / formatting ─────────────────────────────────────────────── */

const TRIPLE_RE = /^\s*(-?[\d.]+)\s+([\d.]+)%\s+([\d.]+)%\s*$/;

/** Accepts "#rgb", "#rrggbb", or a bare "H S% L%" triple. Returns float rgb. */
function parseColor(input, ctx = "color") {
  if (typeof input !== "string") {
    throw new Error(`${ctx}: expected a color string, got ${typeof input}`);
  }
  const s = input.trim();
  if (s.startsWith("#")) {
    const hex = s.slice(1);
    if (hex.length === 3) {
      return {
        r: parseInt(hex[0] + hex[0], 16) / 255,
        g: parseInt(hex[1] + hex[1], 16) / 255,
        b: parseInt(hex[2] + hex[2], 16) / 255,
      };
    }
    if (hex.length === 6) {
      return {
        r: parseInt(hex.slice(0, 2), 16) / 255,
        g: parseInt(hex.slice(2, 4), 16) / 255,
        b: parseInt(hex.slice(4, 6), 16) / 255,
      };
    }
    throw new Error(`${ctx}: bad hex "${input}"`);
  }
  const m = TRIPLE_RE.exec(s);
  if (!m) throw new Error(`${ctx}: expected hex or "H S% L%" triple, got "${input}"`);
  return hslToRgb(Number(m[1]), Number(m[2]) / 100, Number(m[3]) / 100);
}

/** HSL hue of a color, or null when achromatic (guards treat null as no-hue). */
function hslHueOf(input) {
  const rgb = typeof input === "string" ? parseColor(input) : input;
  const { h, s } = rgbToHsl(rgb);
  return s < 0.001 ? null : h;
}

function circularHueDist(h1, h2) {
  if (h1 == null || h2 == null) return Infinity;
  const d = Math.abs(((h1 % 360) + 360) % 360 - (((h2 % 360) + 360) % 360));
  return Math.min(d, 360 - d);
}

const round1 = (x) => Math.round(x * 10) / 10;
const fmtNum = (x) => {
  const r = round1(x);
  return Number.isInteger(r) ? String(r) : String(r);
};

/** Bare "H S% L%" triple: integer hue, S/L to 1 decimal (trailing .0 dropped). */
function formatTriple(rgb) {
  const { h, s, l } = rgbToHsl(rgb);
  const H = Math.round(h) % 360;
  return `${H} ${fmtNum(s * 100)}% ${fmtNum(l * 100)}%`;
}

function toHex(rgb) {
  const c = (x) =>
    Math.round(clamp01(x) * 255)
      .toString(16)
      .padStart(2, "0");
  return `#${c(rgb.r)}${c(rgb.g)}${c(rgb.b)}`;
}

/* ────────────────────────────────────────────────────────────────────────
 * Derivation — the exact ratio tables from docs/AURORA.md.
 * ──────────────────────────────────────────────────────────────────────── */

const BLACK = { r: 0, g: 0, b: 0 };
const WHITE = { r: 1, g: 1, b: 1 };

/**
 * "Nudge" = ±0.5% OK-L steps, max 12, then −5% OKLCh-chroma steps, max 4,
 * then FAIL with a named violation. `dir` is +1 (lighten) or −1 (darken).
 */
function nudge(startRgb, predicate, dir, name, violations) {
  let lab = rgbToOklab(startRgb);
  for (let i = 0; i <= 12; i++) {
    const rgb = oklabToRgb(lab);
    if (predicate(rgb)) return rgb;
    if (i < 12) lab = { ...lab, L: clamp01(lab.L + dir * 0.005) };
  }
  let lch = oklabToOklch(lab);
  for (let j = 0; j < 4; j++) {
    lch = { ...lch, C: lch.C * 0.95 };
    const rgb = oklabToRgb(oklchToOklab(lch));
    if (predicate(rgb)) return rgb;
  }
  violations.push({
    name: `nudge-exhausted:${name}`,
    detail: `could not satisfy the contrast target within 12 L-steps + 4 chroma-steps`,
    fix: `adjust the seed (bg/fg/brand) or add an explicit override for --${name}`,
  });
  return oklabToRgb(oklchToOklab(lch));
}

/** OKLCh chroma cap (hover surfaces: "tint can never neon a hover"). */
function clampChroma(rgb, maxC) {
  const lch = oklabToOklch(rgbToOklab(rgb));
  if (lch.C <= maxC) return rgb;
  return oklabToRgb(oklchToOklab({ ...lch, C: maxC }));
}

/** Canonical emission order for every [data-theme] block. */
export const TOKEN_ORDER = [
  "background",
  "foreground",
  "card",
  "card-foreground",
  "popover",
  "popover-foreground",
  "primary",
  "primary-foreground",
  "secondary",
  "secondary-foreground",
  "muted",
  "muted-foreground",
  "accent",
  "accent-foreground",
  "destructive",
  "success",
  "border",
  "input",
  "ring",
  "btn",
  "btn-ink",
  // Emitted only when a seed pins it (tailwind falls back to --btn-ink),
  // so most theme blocks carry no such line.
  "row-add-ink",
  "sidebar",
  "gold",
  "graph-edge",
  "positive",
  "positive-text",
  "negative",
  "negative-text",
  "heat",
  "spark",
  "shadow-color", // light polarity only
  "chart-1",
  "chart-2",
  "chart-3",
  "chart-4",
  "chart-5",
  "chart-6",
];

/** :root additive fallbacks — emitted only in the default theme's block. */
const ROOT_FALLBACKS = [
  ["up", "var(--positive)"],
  ["down", "var(--negative)"],
  ["up-text", "var(--positive-text, var(--positive))"],
  ["down-text", "var(--negative-text, var(--negative))"],
  ["token-accent", "var(--primary)"],
];

/**
 * Derive every token for one seed. Returns:
 *   { tokens: Map<name, {css, rgb|null, note?}>, polarity, warnings, violations }
 * `rgb` is null for var()-valued tokens (chart-1/2).
 */
export function deriveTheme(seed) {
  const warnings = [];
  const violations = [];
  const id = seed.id;

  const bg = parseColor(seed.seeds.bg, `${id}.seeds.bg`);
  const brand = parseColor(seed.seeds.brand, `${id}.seeds.brand`);
  const fg = parseColor(seed.seeds.fg, `${id}.seeds.fg`);
  const accent = seed.seeds.accent
    ? parseColor(seed.seeds.accent, `${id}.seeds.accent`)
    : null;
  const tint = seed.seeds.tint
    ? parseColor(seed.seeds.tint, `${id}.seeds.tint`)
    : null;
  const options = {
    brandInk: "auto",
    focus: "brand",
    tintScope: "hover",
    ...(seed.options ?? {}),
  };
  const overrides = seed.overrides ?? {};
  for (const [tok, ov] of Object.entries(overrides)) {
    if (
      typeof ov !== "object" ||
      ov === null ||
      typeof ov.value !== "string" ||
      typeof ov.reason !== "string" ||
      ov.reason.trim() === ""
    ) {
      violations.push({
        name: `override-missing-reason:${tok}`,
        detail: `overrides.${tok} must be { "value": "H S% L%", "reason": "…" }`,
        fix: `document why --${tok} departs from the formula`,
      });
    }
  }

  const polarity = okL(bg) < 0.5 ? "dark" : "light";
  const dir = polarity === "dark" ? +1 : -1; // text nudges: lighten on dark, darken on light
  const brandHue = hslHueOf(brand);

  const tokens = new Map();
  /**
   * Resolve one token: formula value unless the seed overrides it. Overrides
   * within ΔEok 0.02 of the formula are flagged as unnecessary. Returns the
   * final rgb so dependent tokens derive from the OVERRIDDEN value.
   */
  function tok(name, formulaRgb, note) {
    const ov = overrides[name];
    if (ov && typeof ov === "object" && typeof ov.value === "string") {
      const rgb = parseColor(ov.value, `${id}.overrides.${name}`);
      if (formulaRgb && deltaEok(rgb, formulaRgb) < 0.02) {
        warnings.push(
          `override --${name} is within ΔEok 0.02 of the formula value (${formatTriple(
            formulaRgb,
          )}) — likely unnecessary`,
        );
      }
      // Bare-triple overrides are emitted verbatim so seed text survives.
      const css = TRIPLE_RE.test(ov.value.trim())
        ? ov.value.trim()
        : formatTriple(rgb);
      tokens.set(name, { css, rgb, note: `override: ${ov.reason}` });
      return rgb;
    }
    tokens.set(name, { css: formatTriple(formulaRgb), rgb: formulaRgb, note });
    return formulaRgb;
  }
  function tokVar(name, cssValue, note) {
    // var()-valued token (never overridable — the reference IS the contract).
    tokens.set(name, { css: cssValue, rgb: null, note });
  }

  /* ── Surfaces + chrome ── */
  let card, popover, secondary, borderRgb;
  const bgFinal = tok("background", bg);
  if (polarity === "dark") {
    tok("sidebar", mixOk(bg, fg, 1.5));
    card = tok("card", mixOk(bg, fg, 3));
    popover = tok("popover", mixOk(bg, fg, 5.5));
    tok("muted", mixOk(bg, fg, 6.5));
    {
      const base = mixOk(bg, fg, 8);
      tok(
        "input",
        tint && options.tintScope === "hover+lines" ? mixOk(base, tint, 25) : base,
      );
    }
    secondary = tok("secondary", mixOk(bg, fg, 9));
    {
      const base = mixOk(bg, fg, 9);
      const hovered = tint ? mixOk(base, tint, 22) : base;
      tok("accent", clampChroma(hovered, 0.05));
    }
    {
      const base = mixOk(bg, fg, 12);
      borderRgb = tok(
        "border",
        tint && options.tintScope === "hover+lines" ? mixOk(base, tint, 25) : base,
      );
    }
  } else {
    // LIGHT POLARITY — the ladder inverts (one-seed light themes).
    card = tok("card", okL(bg) >= 0.95 ? WHITE : mixOk(bg, WHITE, 60));
    popover = tok("popover", WHITE);
    tok("sidebar", mixOk(bg, fg, 3));
    tok("muted", mixOk(bg, fg, 4));
    tok("input", mixOk(bg, fg, 4));
    secondary = tok("secondary", mixOk(bg, fg, 7));
    {
      const base = mixOk(bg, fg, 7);
      const hovered = tint ? mixOk(base, tint, 22) : base;
      tok("accent", clampChroma(hovered, 0.05));
    }
    {
      const base = mixOk(bg, fg, 14);
      borderRgb = tok(
        "border",
        tint && options.tintScope === "hover+lines" ? mixOk(base, tint, 25) : base,
      );
    }
    // Light themes may cast; dark themes never get this token.
    tok("shadow-color", oklabToRgb({ ...rgbToOklab(fg), L: 0.25 }));
  }

  tok("foreground", fg);
  tok("card-foreground", fg);
  tok("popover-foreground", fg);
  tok("secondary-foreground", fg);
  tok("accent-foreground", fg);

  tok(
    "muted-foreground",
    nudge(
      mixOk(bg, fg, polarity === "dark" ? 62 : 64),
      (c) => contrastRatio(c, card) >= 4.6 && contrastRatio(c, popover) >= 4.6,
      dir,
      "muted-foreground",
      violations,
    ),
  );

  /* ── Primary / ring / gold / graph-edge ── */
  // Primary is a TEXT color, not just a fill: outline-voice buttons set their
  // label in it (Wave 7 button ruling), so it must clear the 4.5:1 AA text
  // floor on every ground it sits on — not merely the 3:1 non-text floor.
  // Identity for every seed that already passes; nudges toward fg otherwise.
  const primaryTextOk = (c) =>
    contrastRatio(c, bg) >= 4.5 &&
    contrastRatio(c, card) >= 4.5 &&
    contrastRatio(c, popover) >= 4.5;
  // Skip the nudge entirely when the seed already passes: nudge() round-trips
  // through OK-space even at identity, which rewrites achromatic hues
  // (obsidian's "0 0% 93%" → "44 0% 93%" — invisible, but churn).
  const primary = tok(
    "primary",
    primaryTextOk(brand) ? brand : nudge(brand, primaryTextOk, dir, "primary", violations),
  );
  {
    const darkInk = mixOk(brand, BLACK, 86);
    const lightInk = mixOk(brand, WHITE, 90);
    let ink;
    if (options.brandInk === "dark") ink = darkInk;
    else if (options.brandInk === "light") ink = lightInk;
    else ink = contrastRatio(darkInk, primary) >= 4.5 ? darkInk : lightInk;
    tok("primary-foreground", ink);
  }
  tok("ring", options.focus === "accent" && accent ? accent : brand);
  // Outline-button REST voice (Wave 7 addendum), two slots: --btn is the
  // BORDER at rest, --btn-ink the LABEL at rest. Both default to the primary
  // accent by reference (--btn-ink chains through --btn so a pinned border
  // carries its label unless the label is pinned separately — Satoshi 2 rests
  // white labels on orange borders; Satoshi 3 rests #808080). Overrides move
  // ONLY the rest state — the recipe's hover classes always escalate to
  // primary, so approach stays loud.
  if (overrides["btn"]) {
    tok("btn", null);
  } else {
    tokVar("btn", "var(--primary)", "outline-button border rest = primary unless pinned");
  }
  if (overrides["btn-ink"]) {
    tok("btn-ink", null);
  } else {
    tokVar("btn-ink", "var(--btn)", "outline-button label rest follows the border unless pinned");
  }
  // The Add-liquidity row action's own label slot. Emitted ONLY when a seed
  // pins it: tailwind.config resolves text-row-add-ink to
  // var(--row-add-ink, var(--btn-ink)), so an unpinned theme inherits the
  // outline label and no token is wasted. Pinning it here (rather than in a
  // hand-written [data-theme] block, which the theme-markers gate rejects and
  // which can drift from the generator) is how a theme quiets this one
  // control without touching --btn-ink's many other consumers.
  if (overrides["row-add-ink"]) {
    tok("row-add-ink", null);
  }
  {
    const goldRgb =
      circularHueDist(brandHue, 45) <= 35
        ? brand
        : nudge(
            hslToRgb(42, 0.9, 0.55),
            (c) => contrastRatio(c, card) >= 3,
            dir,
            "gold",
            violations,
          );
    const gold = tok("gold", goldRgb);
    if (contrastRatio(gold, card) < 3) {
      warnings.push(
        `--gold contrast on card is ${contrastRatio(gold, card).toFixed(2)}:1 (< 3:1 large-text floor)`,
      );
    }
  }
  {
    let edge;
    if (accent) {
      const { h, s, l } = rgbToHsl(accent);
      edge = hslToRgb(h, s * 0.8, clamp(l, 0.42, 0.55));
    } else {
      edge = mixOk(bg, fg, 46);
    }
    tok("graph-edge", edge);
  }

  /* ── Market tier — fixed semantic hues, seed-adaptive, collision-guarded ── */
  let positiveHue = 152;
  if (circularHueDist(brandHue, 152) < 30) positiveHue = 165;
  let negativeHue = polarity === "dark" ? 356 : 4;
  if (circularHueDist(brandHue, 356) < 40) negativeHue = 8;
  let heatHue = 22;
  if (circularHueDist(brandHue, 22) < 20) heatHue = 32;

  const positive = tok(
    "positive",
    polarity === "dark"
      ? hslToRgb(positiveHue, 0.72, 0.46)
      : hslToRgb(positiveHue, 0.65, 0.33),
  );
  const negative = tok(
    "negative",
    polarity === "dark"
      ? hslToRgb(negativeHue, 0.84, 0.58)
      : hslToRgb(negativeHue, 0.74, 0.44),
  );
  // Text tier: the base "L-raised (dark) / L-lowered (light)" as a 12% mix
  // toward white/black — this reproduces the spec's normative midnight-amber
  // emission (positive-text 152 60% 55%, negative-text 358 88% 66%) within
  // ΔEok < 0.009 — then the standard nudge loop enforces the ≥ 4.5:1 floor.
  const textTier = (base, name) =>
    nudge(
      mixOk(base, polarity === "dark" ? WHITE : BLACK, 12),
      (c) => contrastRatio(c, card) >= 4.5 && contrastRatio(c, bgFinal) >= 4.5,
      dir,
      name,
      violations,
    );
  tok("positive-text", textTier(positive, "positive-text"));
  tok("negative-text", textTier(negative, "negative-text"));
  tok("heat", hslToRgb(heatHue, 0.92, 0.54));
  tok("spark", brand);

  /* ── UI-state tier (never conflated with market color by components) ── */
  tok("success", hslToRgb(142, 0.71, 0.45));
  tok("destructive", negative, "negative family, own token");

  /* ── Chart series ── */
  tokVar("chart-1", "var(--primary)");
  tokVar("chart-2", "var(--graph-edge)");
  const fixedSlots = [
    ["chart-3", 199, 0.8, 0.55],
    ["chart-4", 280, 0.65, 0.62],
    ["chart-5", 35, 0.9, 0.55],
    ["chart-6", 330, 0.75, 0.6],
  ];
  for (const [name, hue, s, l] of fixedSlots) {
    // Rotate any fixed slot within 24° of brand by +40°; normalize L to 48–62.
    const h = circularHueDist(brandHue, hue) <= 24 ? (hue + 40) % 360 : hue;
    tok(name, hslToRgb(h, s, clamp(l, 0.48, 0.62)));
  }

  /* ── Validations (fail = exit 1 unless marked warn) ── */
  const rgbOf = (name) => tokens.get(name)?.rgb;
  const fgFinal = rgbOf("foreground");
  const cardFinal = rgbOf("card");
  const popoverFinal = rgbOf("popover");
  const secondaryFinal = rgbOf("secondary");
  const mutedFgFinal = rgbOf("muted-foreground");
  const primaryFinal = rgbOf("primary");
  const primaryFgFinal = rgbOf("primary-foreground");
  const ringFinal = rgbOf("ring");
  const borderFinal = rgbOf("border");
  const posT = rgbOf("positive-text");
  const negT = rgbOf("negative-text");

  const require = (cond, name, detail, fix) => {
    if (!cond) violations.push({ name, detail, fix });
  };

  const c1 = contrastRatio(fgFinal, bgFinal);
  require(c1 >= 7, "fg-on-bg", `fg on bg is ${c1.toFixed(2)}:1 (< 7:1)`, "raise fg/bg separation in the seed");
  if (c1 < 12) warnings.push(`fg on bg is ${c1.toFixed(2)}:1 (< 12:1 comfort target)`);
  for (const [surf, rgb] of [
    ["card", cardFinal],
    ["popover", popoverFinal],
    ["secondary", secondaryFinal],
  ]) {
    const c = contrastRatio(fgFinal, rgb);
    require(c >= 7, `fg-on-${surf}`, `fg on ${surf} is ${c.toFixed(2)}:1 (< 7:1)`, "raise fg lightness or lower the surface ladder");
  }
  {
    const c = contrastRatio(mutedFgFinal, cardFinal);
    require(c >= 4.6, "muted-fg-on-card", `muted-foreground on card is ${c.toFixed(2)}:1 (< 4.6:1)`, "seed fg/bg too close, or override muted-foreground");
  }
  {
    const c = contrastRatio(primaryFgFinal, primaryFinal);
    if (c < 4.5) {
      // An explicit brandInk pin is an authored fidelity decision (neon-orchid
      // keeps its historical light ink); only auto-derived inks hard-fail.
      if (options.brandInk === "auto") {
        require(false, "primary-ink", `primary-foreground on primary is ${c.toFixed(2)}:1 (< 4.5:1)`, 'set options.brandInk to "dark" or "light"');
      } else {
        warnings.push(
          `primary-foreground on primary is ${c.toFixed(2)}:1 (< 4.5:1) — accepted because options.brandInk="${options.brandInk}" pins it`,
        );
      }
    }
  }
  for (const [name, rgb] of [
    ["positive-text", posT],
    ["negative-text", negT],
  ]) {
    for (const [surf, srgb] of [
      ["card", cardFinal],
      ["bg", bgFinal],
    ]) {
      const c = contrastRatio(rgb, srgb);
      require(c >= 4.5, `${name}-on-${surf}`, `${name} on ${surf} is ${c.toFixed(2)}:1 (< 4.5:1)`, "the auto-nudge was exhausted — adjust the seed canvas");
    }
  }
  {
    const d = circularHueDist(hslHueOf(rgbOf("positive")), hslHueOf(rgbOf("negative")));
    require(d >= 90, "pos-neg-hue-dist", `positive/negative hue distance is ${d.toFixed(0)}° (< 90°)`, "override one market hue");
  }
  for (const [name, rgb] of [
    ["primary", primaryFinal],
    ["ring", ringFinal],
  ]) {
    const c = contrastRatio(rgb, bgFinal);
    require(c >= 3, `${name}-vs-bg`, `${name} vs bg is ${c.toFixed(2)}:1 (< 3:1 WCAG 1.4.11)`, "brighten the brand/accent seed");
  }
  // Wave 7 button ruling: primary is the outline-button LABEL color — AA text
  // floor on every ground it sits on, not just the non-text floor above.
  for (const [surf, srgb] of [
    ["bg", bgFinal],
    ["card", cardFinal],
    ["popover", popoverFinal],
  ]) {
    const c = contrastRatio(primaryFinal, srgb);
    require(c >= 4.5, `primary-text-on-${surf}`, `primary as text on ${surf} is ${c.toFixed(2)}:1 (< 4.5:1)`, "the auto-nudge was exhausted — adjust the brand or canvas seed");
  }
  {
    const dL = Math.abs(okL(borderFinal) - okL(bgFinal));
    require(
      dL >= 0.02 && dL <= 0.16,
      "border-visibility",
      `border vs bg OK-ΔL is ${dL.toFixed(3)} (outside [0.02, 0.16])`,
      "override --border or adjust the bg/fg seeds",
    );
  }
  {
    // Pinned button-rest LABEL color (warn only): a quiet rest state is a
    // sanctioned owner choice BECAUSE hover/focus escalate to primary — but
    // record what it costs so the decision is never invisible. The label is
    // the text surface; a pinned border (--btn) alone is non-text, 3:1 land.
    const inkRgb = tokens.get("btn-ink")?.rgb ?? tokens.get("btn")?.rgb;
    if (inkRgb) {
      const c = contrastRatio(inkRgb, bgFinal);
      if (c < 4.5) {
        warnings.push(
          `--btn-ink rest label on bg is ${c.toFixed(2)}:1 (< 4.5:1) — accepted: pinned rest voice, hover/focus escalate to primary`,
        );
      }
    }
  }
  {
    // Deuteranopia (warn): direction is always double-encoded by sign (house law).
    const dL = Math.abs(okL(simulateDeutan(posT)) - okL(simulateDeutan(negT)));
    if (dL < 0.06) {
      warnings.push(
        `deuteranopia OK-L delta between positive-text and negative-text is ${dL.toFixed(3)} (< 0.06)`,
      );
    }
  }

  return { tokens, polarity, warnings, violations, options };
}

/* ────────────────────────────────────────────────────────────────────────
 * Emission — canonical [data-theme] blocks between @theme markers.
 * ──────────────────────────────────────────────────────────────────────── */

const beginMarker = (id) => `  /* @theme:${id}:begin */`;
const endMarker = (id) => `  /* @theme:${id}:end */`;

/** The complete marker-delimited CSS section for one derived theme. */
export function renderThemeCss(seed, derived) {
  const { tokens } = derived;
  const lines = [];
  lines.push(beginMarker(seed.id));
  lines.push(
    `  /* GENERATED from themes/seeds/${seed.id}.json — do not hand-edit. Regenerate: npm run themes */`,
  );
  if (seed.comment) lines.push(`  /* ${seed.comment} */`);
  lines.push(
    seed.default ? `  :root,\n  [data-theme="${seed.id}"] {` : `  [data-theme="${seed.id}"] {`,
  );
  for (const name of TOKEN_ORDER) {
    const t = tokens.get(name);
    if (!t) continue; // e.g. shadow-color on dark polarity
    const comment = t.note ? ` /* ${t.note} */` : "";
    lines.push(`    --${name}: ${t.css};${comment}`);
  }
  if (seed.default) {
    lines.push("");
    lines.push(
      "    /* :root additive fallbacks — hand-written or third-party theme blocks",
    );
    lines.push(
      "       inherit the market tier for free (var() resolves per-element). */",
    );
    for (const [name, value] of ROOT_FALLBACKS) {
      lines.push(`    --${name}: ${value};`);
    }
  }
  lines.push("  }");
  lines.push(endMarker(seed.id));
  return lines.join("\n");
}

/** Replace (or append) each theme's marker region inside app/globals.css. */
export function upsertThemesIntoCss(cssText, sections) {
  let out = cssText;
  const appended = [];
  for (const { id, css } of sections) {
    const begin = beginMarker(id);
    const end = endMarker(id);
    const b = out.indexOf(begin);
    const e = out.indexOf(end);
    if (b !== -1 && e !== -1 && e > b) {
      out = out.slice(0, b) + css + out.slice(e + end.length);
    } else if (b === -1 && e === -1) {
      appended.push(css);
    } else {
      throw new Error(`globals.css: unbalanced @theme markers for "${id}"`);
    }
  }
  if (appended.length > 0) {
    // Insert after the last existing @theme end marker (inside @layer base).
    const lastEnd = out.lastIndexOf(":end */");
    if (lastEnd === -1) {
      throw new Error(
        "globals.css: no @theme marker region found to anchor new themes — run the initial restructure first",
      );
    }
    const insertAt = out.indexOf("\n", lastEnd);
    out =
      out.slice(0, insertAt) +
      "\n\n" +
      appended.join("\n\n") +
      out.slice(insertAt);
  }
  return out;
}

/* ── lib/themes.ts registry upsert ────────────────────────────────────── */

const REG_BEGIN = "// @themes:registry:begin";
const REG_END = "// @themes:registry:end";

export function renderRegistryEntry(seed) {
  const bgHex = toHex(parseColor(seed.seeds.bg));
  const brandHex = toHex(parseColor(seed.seeds.brand));
  const esc = (s) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const lines = [];
  lines.push("  {");
  lines.push(`    id: "${esc(seed.id)}",`);
  lines.push(`    label: "${esc(seed.label)}",`);
  if (seed.description) lines.push(`    description: "${esc(seed.description)}",`);
  if (seed.pair) lines.push(`    pair: "${esc(seed.pair)}",`);
  if (seed.retired) lines.push(`    retired: true,`);
  lines.push(`    swatch: { bg: "${bgHex}", accent: "${brandHex}" },`);
  lines.push("  },");
  return lines.join("\n");
}

/**
 * Upsert seed registrations into the THEMES array between the registry
 * markers, preserving existing entry order; unknown seeds append.
 */
export function upsertRegistry(tsText, seeds) {
  const b = tsText.indexOf(REG_BEGIN);
  const e = tsText.indexOf(REG_END);
  if (b === -1 || e === -1 || e < b) {
    throw new Error("lib/themes.ts: @themes:registry markers not found");
  }
  const region = tsText.slice(b, e);
  // The array literal's bracket, not the one in the `Theme[]` annotation.
  const assign = region.indexOf("= [");
  const open = assign === -1 ? -1 : assign + 2;
  const close = region.lastIndexOf("];");
  if (open === -1 || close === -1) {
    throw new Error("lib/themes.ts: THEMES array not found inside registry markers");
  }
  const body = region.slice(open + 1, close);

  // Split the array body into balanced top-level `{ … },` entries.
  const entries = [];
  let depth = 0;
  let start = -1;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0 && start !== -1) {
        let end = i + 1;
        if (body[end] === ",") end++;
        entries.push(body.slice(start, end));
        start = -1;
      }
    }
  }

  const idOf = (entry) => /id:\s*"([^"]+)"/.exec(entry)?.[1];
  const bySeedId = new Map(seeds.map((s) => [s.id, renderRegistryEntry(s)]));
  const kept = [];
  const seen = new Set();
  for (const entry of entries) {
    const id = idOf(entry);
    if (id && bySeedId.has(id)) {
      kept.push(bySeedId.get(id));
      seen.add(id);
    } else {
      kept.push(entry.trim().replace(/^/gm, "  ").replace(/^\s{2}\{/, "  {"));
    }
  }
  for (const s of seeds) {
    if (!seen.has(s.id)) kept.push(bySeedId.get(s.id));
  }

  const newBody = "\n" + kept.join("\n") + "\n";
  const newRegion = region.slice(0, open + 1) + newBody + region.slice(close);
  return tsText.slice(0, b) + newRegion + tsText.slice(e);
}

/* ────────────────────────────────────────────────────────────────────────
 * Seed loading + CLI
 * ──────────────────────────────────────────────────────────────────────── */

export function loadSeed(file) {
  const raw = JSON.parse(readFileSync(file, "utf8"));
  for (const key of ["id", "label"]) {
    if (typeof raw[key] !== "string") throw new Error(`${file}: missing "${key}"`);
  }
  for (const key of ["bg", "brand", "fg"]) {
    if (typeof raw.seeds?.[key] !== "string") {
      throw new Error(`${file}: seeds.${key} is REQUIRED`);
    }
  }
  return raw;
}

export function loadAllSeeds() {
  if (!existsSync(SEEDS_DIR)) throw new Error(`missing ${SEEDS_DIR}`);
  const files = readdirSync(SEEDS_DIR)
    .filter((f) => f.endsWith(".json"))
    .sort();
  const seeds = files.map((f) => loadSeed(path.join(SEEDS_DIR, f)));
  const defaults = seeds.filter((s) => s.default && !s.parked);
  if (defaults.length !== 1) {
    throw new Error(
      `exactly one non-parked seed must set "default": true (found ${defaults.length})`,
    );
  }
  return seeds;
}

function deriveAll(seeds, { includeParked = false } = {}) {
  const active = seeds.filter((s) => includeParked || !s.parked);
  const results = [];
  for (const seed of active) {
    const derived = deriveTheme(seed);
    results.push({ seed, derived, css: renderThemeCss(seed, derived) });
  }
  return results;
}

function printValidationSummary(results) {
  let violated = false;
  for (const { seed, derived } of results) {
    const v = derived.violations;
    const w = derived.warnings;
    const status = v.length > 0 ? "FAIL" : "ok";
    console.log(
      `${status.padEnd(4)} ${seed.id.padEnd(18)} polarity=${derived.polarity}  violations=${v.length} warnings=${w.length}`,
    );
    for (const viol of v) {
      violated = true;
      console.log(`     VIOLATION ${viol.name}: ${viol.detail}`);
      console.log(`       fix: ${viol.fix}`);
    }
    for (const warn of w) console.log(`     warn: ${warn}`);
  }
  return violated;
}

function contrastReport(results) {
  for (const { seed, derived } of results) {
    const g = (n) => derived.tokens.get(n)?.rgb;
    const row = (label, a, b, floor) => {
      const c = contrastRatio(g(a), g(b));
      const mark = c >= floor ? "PASS" : "FAIL";
      console.log(
        `  ${label.padEnd(28)} ${c.toFixed(2).padStart(6)}:1  (floor ${floor})  ${mark}`,
      );
    };
    console.log(`\n=== ${seed.id} (${seed.label}) — contrast matrix ===`);
    row("fg / bg", "foreground", "background", 7);
    row("fg / card", "foreground", "card", 7);
    row("fg / popover", "foreground", "popover", 7);
    row("fg / secondary", "foreground", "secondary", 7);
    row("muted-fg / card", "muted-foreground", "card", 4.6);
    row("muted-fg / popover", "muted-foreground", "popover", 4.6);
    row("primary-fg / primary", "primary-foreground", "primary", 4.5);
    row("positive-text / card", "positive-text", "card", 4.5);
    row("positive-text / bg", "positive-text", "background", 4.5);
    row("negative-text / card", "negative-text", "card", 4.5);
    row("negative-text / bg", "negative-text", "background", 4.5);
    row("primary / bg (non-text)", "primary", "background", 3);
    row("ring / bg (non-text)", "ring", "background", 3);
    row("primary as text / bg", "primary", "background", 4.5);
    row("primary as text / card", "primary", "card", 4.5);
    row("primary as text / popover", "primary", "popover", 4.5);
    const dHue = circularHueDist(hslHueOf(g("positive")), hslHueOf(g("negative")));
    console.log(`  ${"pos/neg hue distance".padEnd(28)} ${dHue.toFixed(0).padStart(6)}°   (floor 90)   ${dHue >= 90 ? "PASS" : "FAIL"}`);
    const dBorder = Math.abs(okL(g("border")) - okL(g("background")));
    console.log(`  ${"border ΔL(ok) vs bg".padEnd(28)} ${dBorder.toFixed(3).padStart(6)}    ([0.02,0.16]) ${dBorder >= 0.02 && dBorder <= 0.16 ? "PASS" : "FAIL"}`);
    const dDeutan = Math.abs(
      okL(simulateDeutan(g("positive-text"))) - okL(simulateDeutan(g("negative-text"))),
    );
    console.log(`  ${"deutan ΔL pos/neg text".padEnd(28)} ${dDeutan.toFixed(3).padStart(6)}    (warn <0.06)  ${dDeutan >= 0.06 ? "PASS" : "WARN"}`);
  }
}

function currentCssSection(cssText, id) {
  const b = cssText.indexOf(beginMarker(id));
  const e = cssText.indexOf(endMarker(id));
  if (b === -1 || e === -1) return null;
  return cssText.slice(b, e + endMarker(id).length);
}

function main(argv) {
  const args = new Set(argv);
  const seedArgIdx = argv.indexOf("--seed");
  const mode = {
    all: args.has("--all"),
    check: args.has("--check"),
    print: args.has("--print"),
    report: args.has("--report"),
    seed: seedArgIdx !== -1 ? argv[seedArgIdx + 1] : null,
  };
  if (!mode.all && !mode.check && !mode.print && !mode.report && !mode.seed) {
    console.log(
      "usage: node scripts/generate-theme.mjs [--seed <file>] [--all] [--check] [--print] [--report]",
    );
    process.exit(2);
  }

  const seeds = loadAllSeeds();
  // --seed derives one theme; the registry upsert still spans every dir seed.
  const scope = mode.seed ? [loadSeed(mode.seed)] : seeds;

  // A parked seed is never written or checked, but explicitly targeting it
  // with --seed still derives + validates it (preview for a later wave).
  const results = deriveAll(scope, { includeParked: Boolean(mode.seed) });
  const violated = printValidationSummary(results);
  for (const s of scope.filter((x) => x.parked)) {
    console.log(
      `park ${s.id.padEnd(18)} ${mode.seed ? "derived for preview only — never written" : "skipped (seed kept for a later wave)"}`,
    );
  }

  if (mode.report) contrastReport(results);

  if (violated) {
    console.error("\nvalidation FAILED — nothing written");
    process.exit(1);
  }

  if (mode.print) {
    console.log("\n" + results.map((r) => r.css).join("\n\n"));
  }

  if (mode.check) {
    const cssText = readFileSync(GLOBALS_CSS, "utf8");
    const tsText = readFileSync(THEMES_TS, "utf8");
    let drift = false;
    for (const { seed, css } of results) {
      const current = currentCssSection(cssText, seed.id);
      if (current === null) {
        console.error(`DRIFT ${seed.id}: no @theme marker region in globals.css`);
        drift = true;
      } else if (current !== css) {
        console.error(
          `DRIFT ${seed.id}: globals.css block differs from regenerated output (hand edit or stale seed)`,
        );
        drift = true;
      }
    }
    const expectedTs = upsertRegistry(tsText, seeds.filter((s) => !s.parked));
    if (expectedTs !== tsText) {
      console.error("DRIFT lib/themes.ts: registry differs from regenerated output");
      drift = true;
    }
    if (drift) {
      console.error("\nthemes:check FAILED — run `npm run themes` and commit the result");
      process.exit(1);
    }
    console.log("\nthemes:check OK — emitted blocks match the seeds exactly");
    return;
  }

  if ((mode.all || mode.seed) && !mode.print) {
    const writable = results.filter((r) => !r.seed.parked);
    if (writable.length === 0) {
      console.log("\nnothing to write (parked seeds are preview-only)");
      return;
    }
    const cssText = readFileSync(GLOBALS_CSS, "utf8");
    const nextCss = upsertThemesIntoCss(
      cssText,
      writable.map((r) => ({ id: r.seed.id, css: r.css })),
    );
    if (nextCss !== cssText) writeFileSync(GLOBALS_CSS, nextCss);
    const tsText = readFileSync(THEMES_TS, "utf8");
    const nextTs = upsertRegistry(tsText, seeds.filter((s) => !s.parked));
    if (nextTs !== tsText) writeFileSync(THEMES_TS, nextTs);
    console.log(
      `\nwrote ${writable.length} theme block(s) to app/globals.css and lib/themes.ts`,
    );
  }
}

const invokedAsCli =
  process.argv[1] &&
  path.resolve(process.argv[1]).toLowerCase() ===
    fileURLToPath(import.meta.url).toLowerCase();
if (invokedAsCli) main(process.argv.slice(2));
