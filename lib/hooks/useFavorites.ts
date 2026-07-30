"use client";

import { useCallback, useEffect, useState } from "react";

const STORAGE_KEY = "nest_favorites";
/** Fired on the same tab when favorites change (storage events only fire cross-tab). */
const FAVORITES_EVENT = "nest_favorites_changed";

function readFavorites(): Set<string> {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored) return new Set<string>(JSON.parse(stored));
  } catch {}
  return new Set<string>();
}

/**
 * Shared favorites store backed by localStorage (`nest_favorites`).
 *
 * Favorites are keyed by `pool.pool_name`. All mounted instances stay in sync:
 * cross-tab via the `storage` event and same-tab via a custom event dispatched
 * on toggle. Used by the screener table, the watchlist, and the pair page.
 */
export function useFavorites(): {
  favorites: Set<string>;
  isFavorite: (key: string) => boolean;
  toggleFavorite: (key: string) => void;
} {
  const [favorites, setFavorites] = useState<Set<string>>(new Set());

  useEffect(() => {
    setFavorites(readFavorites());
    const sync = () => setFavorites(readFavorites());
    window.addEventListener("storage", sync);
    window.addEventListener(FAVORITES_EVENT, sync);
    return () => {
      window.removeEventListener("storage", sync);
      window.removeEventListener(FAVORITES_EVENT, sync);
    };
  }, []);

  const toggleFavorite = useCallback((key: string) => {
    if (!key) return;
    const next = readFavorites();
    if (next.has(key)) next.delete(key);
    else next.add(key);
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify([...next]));
    } catch {}
    setFavorites(next);
    window.dispatchEvent(new Event(FAVORITES_EVENT));
  }, []);

  const isFavorite = useCallback((key: string) => favorites.has(key), [favorites]);

  return { favorites, isFavorite, toggleFavorite };
}
