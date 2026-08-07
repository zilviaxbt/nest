"use client";

import { NODE_COLORS } from "@/lib/maps/constants";

const LEGEND_ITEMS = [
  { key: "wallet", label: "Wallet" },
  { key: "liquidity_pool", label: "Liquidity Pool" },
  { key: "token_contract", label: "Contract" },
  { key: "exchange", label: "Exchange / Swap" },
  { key: "bridge", label: "Bridge" },
  { key: "blacklisted", label: "Blacklisted" },
  { key: "unknown", label: "Unknown" },
] as const;

export function Legend() {
  return (
    <div className="pointer-events-none absolute bottom-3 left-[11.5rem] z-10 rounded-lg border border-border bg-card px-3 py-2">
      <p className="terminal-title mb-1.5">Entity types</p>
      <div className="flex flex-wrap gap-x-3 gap-y-1">
        {LEGEND_ITEMS.map(({ key, label }) => (
          <div key={key} className="flex items-center gap-1.5">
            {/* Flat egg-dot in the node-category data color — never a glow */}
            <span
              className="h-2 w-2 rounded-full"
              style={{ backgroundColor: NODE_COLORS[key] }}
            />
            <span className="text-[10px] text-muted-foreground">{label}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
