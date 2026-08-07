"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useNestSearch } from "@/lib/maps/hooks/useNestGraph";
import { useNestMaps } from "@/lib/maps/hooks/useNestMapsStore";
import type { SearchSuggestion, ViewMode } from "@/lib/maps/types";
import { cn } from "@/lib/utils";

export function SearchBar({ compact = false }: { compact?: boolean }) {
  const { dataSource, loadGraph, viewMode, centerAddress, dispatch } = useNestMaps();
  const { query, setQuery, suggestions, loading } = useNestSearch(dataSource);
  const [open, setOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const userEditing = useRef(false);

  // Sync search bar with the active graph center (wallet or token contract address).
  useEffect(() => {
    if (centerAddress && !userEditing.current) {
      setQuery(centerAddress);
    }
  }, [centerAddress, viewMode, setQuery]);

  const handleSelect = useCallback(
    async (s: SearchSuggestion) => {
      setOpen(false);
      setQuery("");

      if (s.type === "label" && s.label) {
        dispatch({ type: "SET_FILTERS", filters: { label: s.label } });
        return;
      }

      const address = s.address;
      if (!address) return;

      const mode: ViewMode = s.type === "token" ? "token" : viewMode;
      if (mode !== viewMode) {
        dispatch({ type: "SET_VIEW_MODE", mode });
      }
      userEditing.current = false;
      await loadGraph(address, mode);
    },
    [dispatch, loadGraph, setQuery, viewMode],
  );

  const handleSubmit = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      const trimmed = query.trim();
      if (!trimmed) return;
      setOpen(false);

      if (/^0x[a-fA-F0-9]{40}$/.test(trimmed)) {
        await loadGraph(trimmed, viewMode);
      }
    },
    [query, loadGraph, viewMode],
  );

  return (
    <form onSubmit={handleSubmit} className={cn("relative", compact ? "w-full min-w-[180px]" : "max-w-xl flex-1")}>
      <div className="relative">
        <svg
          className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-white/40"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
        >
          <circle cx="11" cy="11" r="8" />
          <path d="m21 21-4.35-4.35" />
        </svg>
        <input
          ref={inputRef}
          type="text"
          value={query}
          onChange={(e) => {
            userEditing.current = true;
            setQuery(e.target.value);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onBlur={() => {
            setTimeout(() => setOpen(false), 150);
            userEditing.current = false;
          }}
          placeholder={compact ? "Search address or token…" : "Search wallet, token, symbol, or label…"}
          className={cn(
            "h-9 w-full rounded-xl border border-white/10 bg-black/25 pl-9 pr-3 text-xs text-white/90 placeholder:text-white/35 focus:border-cyan-400/40 focus:outline-none focus:ring-1 focus:ring-cyan-400/25",
            compact && "min-w-0",
          )}
        />
        {loading && (
          <div className="absolute right-3 top-1/2 h-3 w-3 -translate-y-1/2 motion-safe:animate-spin rounded-full border border-cyan-400 border-t-transparent" />
        )}
      </div>

      {open && suggestions.length > 0 && (
        <ul className="absolute left-0 right-0 top-full z-50 mt-1 overflow-hidden rounded-xl border border-white/10 bg-[hsl(222_28%_10%)] shadow-2xl">
          {suggestions.map((s, i) => (
            <li key={`${s.display}-${i}`}>
              <button
                type="button"
                onMouseDown={() => handleSelect(s)}
                className="flex w-full items-center gap-3 px-3 py-2 text-left transition-colors hover:bg-cyan-400/10"
              >
                <span
                  className={cn(
                    "rounded px-1.5 py-0.5 text-[9px] font-semibold uppercase",
                    s.type === "wallet" && "bg-blue-500/15 text-blue-400",
                    s.type === "token" && "bg-cyan-500/15 text-cyan-300",
                    s.type === "label" && "bg-amber-500/15 text-amber-400",
                  )}
                >
                  {s.type}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-xs font-medium text-white/90">{s.display}</p>
                  {s.subtitle && (
                    <p className="truncate font-mono text-[10px] text-white/40">{s.subtitle}</p>
                  )}
                </div>
              </button>
            </li>
          ))}
        </ul>
      )}
    </form>
  );
}
