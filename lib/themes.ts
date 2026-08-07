/**
 * Theme registry
 * --------------
 * Single source of truth for the color themes the app ships with. The actual
 * colors live in `app/globals.css` as `[data-theme="<id>"]` blocks; this file
 * only describes the available themes for the UI (switcher, persistence, etc.).
 *
 * To add a new theme:
 *   1. Add a `[data-theme="<id>"] { ... }` block in `app/globals.css`.
 *   2. Add an entry to `THEMES` below with the matching `id`.
 * That's it — the provider and switcher pick it up automatically.
 */

export interface Theme {
  /** Must match the `data-theme` attribute value / CSS selector in globals.css. */
  id: string;
  /** Human-readable name shown in the UI. */
  label: string;
  /** Short description of the vibe (optional, shown as a subtitle/tooltip). */
  description?: string;
  /**
   * A representative accent + background swatch for previews in the switcher.
   * These are illustrative only; the real colors come from the CSS variables.
   */
  swatch: { bg: string; accent: string };
}

export const THEMES: Theme[] = [
  {
    id: "midnight-amber",
    label: "Midnight Amber",
    description: "Near-black navy with warm gold/amber accents.",
    swatch: { bg: "#0a0c12", accent: "#f5b400" },
  },
  {
    id: "midnight-emerald",
    label: "Midnight Emerald",
    description: "Near-black navy with neon lime-green accents.",
    swatch: { bg: "#0a0c12", accent: "#c3eb04" },
  },
  {
    id: "neon-orchid",
    label: "Neon Orchid",
    description: "Deep violet with a vivid magenta/orchid accent.",
    swatch: { bg: "#0f0a16", accent: "#e04ce0" },
  },
  {
    id: "hood-nest",
    label: "Hood Nest",
    description: "Stormy deep indigo with an electric green lightning accent.",
    swatch: { bg: "#0f0d1c", accent: "#a6f52b" },
  },
  {
    id: "hood-nest-2",
    label: "Fresh Soil",
    description: "Warm brown-black terminal with an ambient golden-phosphor glow.",
    swatch: { bg: "#120f09", accent: "#c7d43e" },
  },
  {
    id: "verdant",
    label: "Robin Nest",
    description: "Ghostly near-black canvas with a vivid leaf-green accent.",
    swatch: { bg: "#040605", accent: "#86e02a" },
  },
  {
    id: "golden-night",
    label: "Golden Night",
    description: "Neutral black/gray midnight canvas with rich gold accents.",
    swatch: { bg: "#0a0a0a", accent: "#efb42a" },
  },
  {
    id: "modern-tech",
    label: "Blue Dream",
    description: "Blue-black canvas with a bright cyan primary and violet accents.",
    swatch: { bg: "#0d0f14", accent: "#00e5ff" },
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
    swatch: { bg: "#0b0f14", accent: "#2dd4bf" },
  },
  {
    id: "kingfisher",
    label: "Kingfisher",
    description:
      "Petrol blue, burnt-orange actions, electric-cyan focus and graph edges, cream text, gold numbers.",
    swatch: { bg: "#081219", accent: "#f97b16" },
  },
  {
    id: "outrun",
    label: "Outrun",
    description:
      "Violet night, hot-pink actions, cyan focus and wireframes, chrome-gold numbers.",
    swatch: { bg: "#100b17", accent: "#fb31a1" },
  },
  {
    id: "vault",
    label: "Vault",
    description:
      "Emerald felt with gold-leaf actions, cream ledger text, mint gains, oxblood losses.",
    swatch: { bg: "#05100d", accent: "#eeb424" },
  },
  {
    id: "falcon",
    label: "Falcon",
    description:
      "Warm basalt canvas, cold sky-blue actions, copper highlights, sandstone borders.",
    swatch: { bg: "#0e0c0a", accent: "#2ba3f2" },
  },
  {
    id: "obsidian",
    label: "Obsidian",
    description:
      "Pure neutral graphite with a near-white accent — only the data has color.",
    swatch: { bg: "#090909", accent: "#f5f5f5" },
  },
];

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
