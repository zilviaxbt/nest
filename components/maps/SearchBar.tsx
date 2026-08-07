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
          className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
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
            "h-8 w-full rounded border border-border bg-input pl-9 pr-3 font-mono text-xs text-foreground placeholder:text-muted-foreground focus:border-primary/60 focus:outline-none focus:ring-1 focus:ring-primary/30",
            compact && "min-w-0",
          )}
        />
        {loading && (
          <div className="absolute right-3 top-1/2 h-3 w-3 -translate-y-1/2 motion-safe:animate-spin rounded-full border border-primary border-t-transparent" />
        )}
      </div>

      {open && suggestions.length > 0 && (
        // L2 popover surface — solid bg-popover + hairline, no shadow.
        <ul className="absolute left-0 right-0 top-full z-50 mt-1 overflow-hidden rounded border border-border bg-popover">
          {suggestions.map((s, i) => (
            <li key={`${s.display}-${i}`}>
              <button
                type="button"
                onMouseDown={() => handleSelect(s)}
                className="flex w-full items-center gap-3 px-3 py-2 text-left transition-colors duration-150 hover:bg-primary/[0.06]"
              >
                <span
                  className={cn(
                    "rounded px-1.5 py-0.5 font-mono text-[9px] font-semibold uppercase tracking-[0.1em]",
                    s.type === "wallet" && "bg-muted/60 text-muted-foreground",
                    s.type === "token" && "bg-primary/10 text-primary",
                    s.type === "label" && "bg-[hsl(var(--heat)/0.12)] text-[hsl(var(--heat))]",
                  )}
                >
                  {s.type}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-xs font-medium text-foreground">{s.display}</p>
                  {s.subtitle && (
                    <p className="truncate font-mono text-[10px] text-muted-foreground">{s.subtitle}</p>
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
