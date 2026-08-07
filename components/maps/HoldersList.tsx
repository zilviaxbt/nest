"use client";

import { useState } from "react";
import { LABEL_DISPLAY } from "@/lib/maps/constants";
import { formatShare, shortenAddress } from "@/lib/maps/format";
import { useNestMaps } from "@/lib/maps/hooks/useNestMapsStore";
import { cn } from "@/lib/utils";

export function HoldersList() {
  const {
    tokenDetails,
    hiddenAddresses,
    dispatch,
    selectNode,
    selectedAddress,
  } = useNestMaps();
  const [query, setQuery] = useState("");

  if (!tokenDetails) {
    return (
      <p className="rounded border border-dashed border-border px-3 py-6 text-center text-[11px] text-muted-foreground">
        Loading holders…
      </p>
    );
  }

  const hidden = new Set(hiddenAddresses);
  const q = query.trim().toLowerCase();
  const holders = tokenDetails.topHolders
    .map((h, rank) => ({ h, rank: rank + 1 }))
    .filter(
      ({ h }) =>
        !q ||
        h.address.toLowerCase().includes(q) ||
        (h.nickname ?? "").toLowerCase().includes(q),
    );

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <h3 className="terminal-title">Wallets list</h3>
        <button
          type="button"
          className="text-[10px] text-primary/80 transition-colors hover:text-primary"
          onClick={() => dispatch({ type: "SET_HIDDEN_NODES", addresses: [] })}
        >
          Show all
        </button>
      </div>

      <input
        type="search"
        placeholder="Filter wallets…"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        className="mb-2 h-8 w-full rounded border border-border bg-input px-2.5 text-[11px] text-foreground placeholder:text-muted-foreground focus:border-primary/60 focus:outline-none focus:ring-1 focus:ring-primary/30"
      />

      <div className="space-y-1">
        {holders.map(({ h, rank }) => {
          const key = h.address.toLowerCase();
          const isHidden = hidden.has(key);
          const isSelected = selectedAddress?.toLowerCase() === key;
          return (
            <div
              key={h.address}
              className={cn(
                "flex items-center gap-2 rounded border px-2.5 py-2 transition-colors duration-150",
                isSelected
                  ? "heat-edge-primary border-primary/25 bg-primary/[0.10]"
                  : "border-border/60 bg-card/60 hover:bg-primary/[0.06]",
                isHidden && "opacity-45",
              )}
            >
              <button
                type="button"
                className="min-w-0 flex-1 text-left"
                onClick={() => selectNode(h.address)}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="num text-[10px] font-medium text-muted-foreground">#{rank}</span>
                  <span className="num text-[11px] font-semibold text-foreground">
                    {formatShare(h.share)}
                  </span>
                </div>
                <p className="truncate text-[11px] font-medium text-foreground">
                  {h.nickname ?? shortenAddress(h.address)}
                </p>
                <p className="font-mono text-[9px] text-muted-foreground" title={h.address}>
                  {shortenAddress(h.address, 10, 8)}
                </p>
                {h.labels && h.labels.length > 0 && (
                  <div className="mt-1 flex flex-wrap gap-1">
                    {h.labels.map((l) => (
                      <span
                        key={l}
                        className="rounded bg-muted/60 px-1 text-[9px] text-muted-foreground"
                      >
                        {LABEL_DISPLAY[l] ?? l}
                      </span>
                    ))}
                  </div>
                )}
              </button>

              <button
                type="button"
                title={isHidden ? "Show on map" : "Hide on map"}
                onClick={() => dispatch({ type: "TOGGLE_HIDE_NODE", address: h.address })}
                className={cn(
                  "flex h-8 w-8 shrink-0 items-center justify-center rounded border border-border text-muted-foreground transition-colors duration-150 hover:text-primary",
                  isHidden && "text-muted-foreground/50",
                )}
              >
                {isHidden ? (
                  <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94" />
                    <path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19" />
                    <line x1="1" y1="1" x2="23" y2="23" />
                  </svg>
                ) : (
                  <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
                    <circle cx="12" cy="12" r="3" />
                  </svg>
                )}
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
