"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import {
  DEFAULT_THEME_ID,
  THEMES,
  THEME_STORAGE_KEY,
  isThemeId,
  type Theme,
} from "@/lib/themes";

interface ThemeContextValue {
  /** The active theme id (matches `data-theme` on <html>). */
  themeId: string;
  /** Full metadata for the active theme. */
  theme: Theme;
  /** All available themes (for building a switcher). */
  themes: Theme[];
  /** Switch to a theme by id. No-op for unknown ids. */
  setTheme: (id: string) => void;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

/** Reads the theme that the pre-hydration script already applied to <html>. */
function readInitialThemeId(): string {
  if (typeof document !== "undefined") {
    const applied = document.documentElement.dataset.theme;
    if (isThemeId(applied)) return applied;
  }
  return DEFAULT_THEME_ID;
}

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [themeId, setThemeId] = useState<string>(DEFAULT_THEME_ID);

  // Sync from the DOM/localStorage once mounted (the inline script in the
  // layout sets the attribute before paint to avoid a flash of the wrong theme).
  useEffect(() => {
    setThemeId(readInitialThemeId());
  }, []);

  const setTheme = useCallback((id: string) => {
    if (!isThemeId(id)) return;
    setThemeId(id);
    document.documentElement.dataset.theme = id;
    try {
      localStorage.setItem(THEME_STORAGE_KEY, id);
    } catch {
      /* localStorage may be unavailable (private mode, etc.) — ignore. */
    }
  }, []);

  const value = useMemo<ThemeContextValue>(() => {
    const active =
      THEMES.find((t) => t.id === themeId) ??
      THEMES.find((t) => t.id === DEFAULT_THEME_ID) ??
      THEMES[0];
    return { themeId: active.id, theme: active, themes: THEMES, setTheme };
  }, [themeId, setTheme]);

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext);
  if (!ctx) {
    throw new Error("useTheme must be used within a <ThemeProvider>");
  }
  return ctx;
}
