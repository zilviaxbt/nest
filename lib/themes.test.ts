import { describe, expect, it } from "vitest";
import {
  CORE_SHELF_IDS,
  DEFAULT_THEME_ID,
  SYSTEM_THEME_ID,
  SYSTEM_THEME_PAIR,
  THEMES,
  getThemeShelves,
  isThemePreference,
  resolveThemePreference,
} from "./themes";

describe("system-auto pairing (Wave 6)", () => {
  it("derives the daybreak ⇄ midnight-amber pair from registry metadata", () => {
    // The pair edge lives on the daybreak seed; polarity is read off the
    // swatch bg, so the registry itself proves which member is the light one.
    expect(SYSTEM_THEME_PAIR).toEqual({ light: "daybreak", dark: "midnight-amber" });
  });

  it("resolves the system preference through prefers-color-scheme, both directions", () => {
    expect(resolveThemePreference(SYSTEM_THEME_ID, true)).toBe("daybreak");
    expect(resolveThemePreference(SYSTEM_THEME_ID, false)).toBe("midnight-amber");
  });

  it("passes concrete ids through and falls back to the default on junk", () => {
    expect(resolveThemePreference("phosphor", true)).toBe("phosphor");
    expect(resolveThemePreference("no-such-theme", false)).toBe(DEFAULT_THEME_ID);
  });

  it("accepts every registry id AND the system sentinel as a preference", () => {
    expect(isThemePreference(SYSTEM_THEME_ID)).toBe(true);
    for (const t of THEMES) expect(isThemePreference(t.id)).toBe(true);
    // Retired ids stay valid so persisted localStorage never 404s.
    expect(isThemePreference("test-1")).toBe(true);
    expect(isThemePreference("hoodrat")).toBe(false);
    expect(isThemePreference(null)).toBe(false);
  });
});

describe("switcher shelves (docs/AURORA.md §5 curation)", () => {
  it("CORE is the owner's tight four in order; FLIGHT DECK holds the rest; retired ids are never listed", () => {
    const shelves = getThemeShelves();
    const core = shelves.find((s) => s.id === "core");
    const deck = shelves.find((s) => s.id === "flight-deck");
    expect(core?.themes.map((t) => t.id)).toEqual([...CORE_SHELF_IDS]);
    // Owner ruling 2026-08-26: Satoshi · Obsidian · Midnight Amber · Flashbang.
    expect(core?.themes.map((t) => t.label)).toEqual([
      "Satoshi",
      "Obsidian",
      "Midnight Amber",
      "Flashbang",
    ]);
    // Owner cull 2026-08-26: neon-orchid, modern-tech, phosphor,
    // golden-night, outrun, vault and obsidian-2 retired from the deck.
    expect(deck?.themes.map((t) => t.id)).toEqual([
      "midnight-emerald",
      "hood-nest",
      "hood-nest-2",
      "verdant",
      "kingfisher",
      "falcon",
    ]);
    for (const s of shelves) {
      expect(s.themes.some((t) => t.retired)).toBe(false);
    }
  });

  it("every non-retired registry theme sits on exactly one shelf", () => {
    const shelved = getThemeShelves().flatMap((s) => s.themes.map((t) => t.id));
    expect(new Set(shelved).size).toBe(shelved.length);
    const listed = THEMES.filter((t) => !t.retired).map((t) => t.id);
    expect(shelved.sort()).toEqual(listed.sort());
  });
});
