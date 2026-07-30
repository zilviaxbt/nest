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
    <div className="pointer-events-none absolute bottom-3 left-[11.5rem] z-10 rounded-xl border border-white/10 bg-[hsl(222_28%_8%/0.82)] px-3 py-2 shadow-xl backdrop-blur-xl">
      <p className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-white/40">
        Entity Types
      </p>
      <div className="flex flex-wrap gap-x-3 gap-y-1">
        {LEGEND_ITEMS.map(({ key, label }) => (
          <div key={key} className="flex items-center gap-1.5">
            <span
              className="h-2 w-2 rounded-full"
              style={{
                backgroundColor: NODE_COLORS[key],
                boxShadow: `0 0 6px ${NODE_COLORS[key]}88`,
              }}
            />
            <span className="text-[10px] text-white/65">{label}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
