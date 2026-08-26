/**
 * Theme registry
 * --------------
 * Single source of truth for the color themes the app ships with. The actual
 * colors live in `app/globals.css` as `[data-theme="<id>"]` blocks; this file
 * only describes the available themes for the UI (switcher, persistence, etc.).
 *
 * Both the CSS blocks and the `THEMES` entries between the registry markers
 * below are GENERATED from `themes/seeds/<id>.json` by
 * `scripts/generate-theme.mjs`. To add or change a theme, edit its seed file
 * and run `npm run themes` — the provider and switcher pick it up
 * automatically. `npm run themes:check` (CI) fails on hand edits.
 */

export interface Theme {
  /** Must match the `data-theme` attribute value / CSS selector in globals.css. */
  id: string;
  /** Human-readable name shown in the UI. */
  label: string;
  /** Short description of the vibe (optional, shown as a subtitle/tooltip). */
  description?: string;
  /**
   * Sibling theme id for prefers-color-scheme system-auto pairing
   * (e.g. daybreak ⇄ midnight-amber). Consumed in a later Aurora wave.
   */
  pair?: string;
  /**
   * Retired from the switcher UI in a later wave; the id (and its CSS block)
   * stays valid so a persisted localStorage selection never breaks.
   */
  retired?: boolean;
  /**
   * A representative accent + background swatch for previews in the switcher
   * (the exact hex of the theme's bg/brand seeds).
   */
  swatch: { bg: string; accent: string };
}

// @themes:registry:begin — GENERATED from themes/seeds/*.json; do not
// hand-edit between the markers. Regenerate: npm run themes
export const THEMES: Theme[] = [
  {
    id: "midnight-amber",
    label: "Midnight Amber",
    description: "Near-black navy with warm gold/amber accents.",
    swatch: { bg: "#090b11", accent: "#fabd05" },
  },
  {
    id: "midnight-emerald",
    label: "Midnight Emerald",
    description: "Near-black navy with neon lime-green accents.",
    swatch: { bg: "#090b11", accent: "#c8ef06" },
  },
  {
    id: "neon-orchid",
    label: "Neon Orchid",
    description: "Deep violet with a vivid magenta/orchid accent.",
    swatch: { bg: "#0e0915", accent: "#ef4def" },
  },
  {
    id: "hood-nest",
    label: "Hood Nest",
    description: "Stormy deep indigo with an electric green lightning accent.",
    swatch: { bg: "#0e0c18", accent: "#93f425" },
  },
  {
    id: "hood-nest-2",
    label: "Fresh Soil",
    description: "Warm brown-black terminal with an ambient golden-phosphor glow.",
    swatch: { bg: "#0f0d0a", accent: "#cdde35" },
  },
  {
    id: "verdant",
    label: "Robin Nest",
    description: "Ghostly near-black canvas with a vivid leaf-green accent.",
    swatch: { bg: "#060706", accent: "#6be817" },
  },
  {
    id: "golden-night",
    label: "Golden Night",
    description: "Neutral black/gray midnight canvas with rich gold accents.",
    swatch: { bg: "#0a0a0a", accent: "#f0b319" },
  },
  {
    id: "modern-tech",
    label: "Blue Dream",
    description: "Blue-black canvas with a bright cyan primary and violet accents.",
    swatch: { bg: "#0c0e13", accent: "#00e5ff" },
  },
  {
    id: "phosphor",
    label: "Phosphor",
    description: "Pure-black CRT with classic green-phosphor text.",
    swatch: { bg: "#040604", accent: "#1aff1a" },
  },
  {
    id: "test-1",
    label: "Test 1",
    description: "Near-black slate with teal accent, amber numbers, and chart-friendly secondaries.",
    retired: true,
    swatch: { bg: "#0b0f14", accent: "#2bd4bd" },
  },
  {
    id: "kingfisher",
    label: "Kingfisher",
    description: "Petrol blue, burnt-orange actions, electric-cyan focus and graph edges, cream text, gold numbers.",
    swatch: { bg: "#081014", accent: "#f87720" },
  },
  {
    id: "outrun",
    label: "Outrun",
    description: "Violet night, hot-pink actions, cyan focus and wireframes, chrome-gold numbers.",
    swatch: { bg: "#0e0a17", accent: "#fc36a6" },
  },
  {
    id: "vault",
    label: "Vault",
    description: "Emerald felt with gold-leaf actions, cream ledger text, mint gains, oxblood losses.",
    swatch: { bg: "#080f0e", accent: "#f3b720" },
  },
  {
    id: "falcon",
    label: "Falcon",
    description: "Warm basalt canvas, cold sky-blue actions, copper highlights, sandstone borders.",
    swatch: { bg: "#0e0d0b", accent: "#239ef6" },
  },
  {
    id: "obsidian",
    label: "Obsidian",
    description: "Pure neutral graphite with a near-white accent — only the data has color.",
    swatch: { bg: "#090909", accent: "#ededed" },
  },
  {
    id: "daybreak",
    label: "Flashbang",
    description: "Warm paper-white with amber actions — the light sibling of Midnight Amber.",
    pair: "midnight-amber",
    swatch: { bg: "#faf8f5", accent: "#9b6303" },
  },
  {
    id: "obsidian-2",
    label: "Obsidian 2",
    description: "Obsidian's machined grays, lifted a step and struck with signal orange. Owner palette: #FF9800 · #808080 · #464646 · #323232 · #1A1A1A.",
    swatch: { bg: "#1a1a1a", accent: "#ff9900" },
  },
  {
    id: "obsidian-3",
    label: "Satoshi",
    description: "Obsidian's exact graphite, struck in signal orange #FF9800 — buttons, values, highlights burn; everything else untouched.",
    swatch: { bg: "#090909", accent: "#ff9900" },
  },
  {
    id: "satoshi-2",
    label: "Satoshi 2",
    description: "Satoshi with button labels resting white inside their orange borders — the wording ignites to orange under the pointer.",
    swatch: { bg: "#090909", accent: "#ff9900" },
  },
  {
    id: "satoshi-3",
    label: "Satoshi 3",
    description: "Satoshi 2 with button labels resting mid-gray #808080 instead of white — quieter wording inside the same orange borders, igniting on approach.",
    swatch: { bg: "#090909", accent: "#ff9900" },
  },
  {
    id: "stak",
    label: "Stak",
    description: "The nest logo as a canvas: deep navy ground, sage-green actions, warm cream text.",
    swatch: { bg: "#0c1522", accent: "#97bb90" },
  },
  {
    id: "stak-2",
    label: "Stak 2",
    description: "Stak on a near-black navy canvas: every panel, table and widget sits at #041121, actions in sage #A6C0AB.",
    swatch: { bg: "#041121", accent: "#a6c0ab" },
  },
  {
    id: "stak-3",
    label: "Stak 3",
    description: "Stak 2 exactly — near-black navy canvas, #041121 panels — with the actions struck in the logo's cream white instead of sage.",
    swatch: { bg: "#041121", accent: "#f4efe6" },
  },
  {
    id: "satoshi-21",
    label: "Satoshi 21",
    description: "Satoshi 2 struck in Bitcoin orange #F7931A instead of #FF9900 — button labels rest white inside their orange borders and ignite on approach.",
    swatch: { bg: "#090909", accent: "#f7931a" },
  },
];
// @themes:registry:end

/** Owner ruling 2026-08-26: Satoshi 2 is the site default (was midnight-amber). */
export const DEFAULT_THEME_ID = "satoshi-2";

/** localStorage key used to persist the user's theme choice. */
export const THEME_STORAGE_KEY = "nest-theme";

export const THEME_IDS = THEMES.map((t) => t.id);

export function isThemeId(value: unknown): value is string {
  return typeof value === "string" && THEME_IDS.includes(value);
}

export function getTheme(id: string): Theme | undefined {
  return THEMES.find((t) => t.id === id);
}

/* ── System-auto pairing (Wave 6) ────────────────────────────────────────
 * "system" is a persisted PREFERENCE, not a theme id: it resolves to one
 * side of the registry's light⇄dark pair via prefers-color-scheme. The
 * pairing itself comes from the seeds' `pair` metadata (daybreak declares
 * pair="midnight-amber"); which member is the light one is read off the
 * swatch bg, mirroring the generator's OK-L(bg) ≥ 0.5 polarity rule.
 * ──────────────────────────────────────────────────────────────────────── */

/** Sentinel stored under THEME_STORAGE_KEY when the user picks "System". */
export const SYSTEM_THEME_ID = "system";

export interface SystemThemePair {
  /** Theme id applied under prefers-color-scheme: light. */
  light: string;
  /** Theme id applied otherwise (dark / no-preference). */
  dark: string;
}

/**
 * Polarity of a swatch bg hex — OK-L approximated as cbrt of WCAG relative
 * luminance (exact for achromatic canvases, within a hair for tinted ones;
 * every registry bg sits far from the 0.5 boundary on either side).
 */
function swatchIsLight(bgHex: string): boolean {
  const hex = bgHex.replace("#", "");
  const chan = (i: number) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  };
  const y = 0.2126 * chan(0) + 0.7152 * chan(2) + 0.0722 * chan(4);
  return Math.cbrt(y) >= 0.5;
}

function findSystemPair(): SystemThemePair | null {
  for (const t of THEMES) {
    if (!t.pair || t.retired) continue;
    const sibling = getTheme(t.pair);
    if (!sibling || sibling.retired) continue;
    const tLight = swatchIsLight(t.swatch.bg);
    if (tLight === swatchIsLight(sibling.swatch.bg)) continue; // must span polarities
    return tLight
      ? { light: t.id, dark: sibling.id }
      : { light: sibling.id, dark: t.id };
  }
  return null;
}

/**
 * The registry's prefers-color-scheme pairing (daybreak ⇄ midnight-amber),
 * or null if no cross-polarity pair is registered — consumers must render
 * the System option only when this exists ("every control is real or absent").
 */
export const SYSTEM_THEME_PAIR: SystemThemePair | null = findSystemPair();

/** A valid persisted value: any registry theme id, or the "system" sentinel. */
export function isThemePreference(value: unknown): value is string {
  return value === SYSTEM_THEME_ID || isThemeId(value);
}

/** Resolve a persisted preference to the concrete theme id to apply. */
export function resolveThemePreference(
  preference: string,
  prefersLight: boolean,
): string {
  if (preference === SYSTEM_THEME_ID) {
    if (!SYSTEM_THEME_PAIR) return DEFAULT_THEME_ID;
    return prefersLight ? SYSTEM_THEME_PAIR.light : SYSTEM_THEME_PAIR.dark;
  }
  return isThemeId(preference) ? preference : DEFAULT_THEME_ID;
}

/* ── Switcher shelves (docs/AURORA.md, seed table §5) ────────────────────
 * The switcher is curated, not alphabetical: CORE holds the distinct
 * personalities (Daybreak joins in Wave 6, next to its midnight sibling);
 * everything else non-retired rides the FLIGHT DECK shelf. Retired ids
 * (test-1) keep working as persisted aliases but are never listed.
 * ──────────────────────────────────────────────────────────────────────── */

export const CORE_SHELF_IDS = [
  "midnight-amber",
  "daybreak",
  "golden-night",
  "modern-tech",
  "phosphor",
  "kingfisher",
  "outrun",
  "vault",
  "obsidian",
  "obsidian-2",
  "obsidian-3",
  "satoshi-2",
  "satoshi-3",
  "satoshi-21",
  "stak",
  "stak-2",
  "stak-3",
] as const;

export interface ThemeShelf {
  id: "core" | "flight-deck";
  /** Rendered as a micro-label (the CSS uppercases it). */
  label: string;
  themes: Theme[];
}

export function getThemeShelves(): ThemeShelf[] {
  const core = CORE_SHELF_IDS.map((id) => getTheme(id)).filter(
    (t): t is Theme => Boolean(t && !t.retired),
  );
  const coreIds = new Set<string>(CORE_SHELF_IDS);
  const deck = THEMES.filter((t) => !t.retired && !coreIds.has(t.id));
  return [
    { id: "core", label: "Core", themes: core },
    { id: "flight-deck", label: "Flight deck", themes: deck },
  ];
}
