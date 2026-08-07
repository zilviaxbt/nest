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
];
// @themes:registry:end

export const DEFAULT_THEME_ID = "midnight-amber";

/** localStorage key used to persist the user's theme choice. */
export const THEME_STORAGE_KEY = "nest-theme";

export const THEME_IDS = THEMES.map((t) => t.id);

export function isThemeId(value: unknown): value is string {
  return typeof value === "string" && THEME_IDS.includes(value);
}

export function getTheme(id: string): Theme | undefined {
  return THEMES.find((t) => t.id === id);
}
