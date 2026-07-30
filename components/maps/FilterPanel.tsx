"use client";

import { LABEL_DISPLAY } from "@/lib/maps/constants";
import { useNestMaps } from "@/lib/maps/hooks/useNestMapsStore";
import type { LabelType, NodeCategory } from "@/lib/maps/types";

const WALLET_TYPES: { value: NodeCategory; label: string }[] = [
  { value: "wallet", label: "Wallet" },
  { value: "liquidity_pool", label: "Liquidity Pool" },
  { value: "token_contract", label: "Token Contract" },
  { value: "exchange", label: "Exchange" },
  { value: "bridge", label: "Bridge" },
];

export function FilterPanel() {
  const { filters, dispatch, showFilters, showSettings, settings } = useNestMaps();

  if (!showFilters && !showSettings) return null;

  return (
    <div className="absolute right-3 top-[4.25rem] z-30 w-72 rounded-2xl border border-white/10 bg-[hsl(222_28%_9%/0.95)] p-4 shadow-2xl backdrop-blur-xl">
      {showFilters && (
        <div className="space-y-3">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            Filters
          </h3>

          <FilterRow label="Min balance (USD)">
            <input
              type="number"
              placeholder="0"
              className="filter-input"
              value={filters.minBalance ?? ""}
              onChange={(e) =>
                dispatch({
                  type: "SET_FILTERS",
                  filters: { minBalance: e.target.value ? Number(e.target.value) : null },
                })
              }
            />
          </FilterRow>

          <FilterRow label="Max balance (USD)">
            <input
              type="number"
              placeholder="∞"
              className="filter-input"
              value={filters.maxBalance ?? ""}
              onChange={(e) =>
                dispatch({
                  type: "SET_FILTERS",
                  filters: { maxBalance: e.target.value ? Number(e.target.value) : null },
                })
              }
            />
          </FilterRow>

          <FilterRow label="Min transfer (USD)">
            <input
              type="number"
              placeholder="0"
              className="filter-input"
              value={filters.minTransferValue ?? ""}
              onChange={(e) =>
                dispatch({
                  type: "SET_FILTERS",
                  filters: { minTransferValue: e.target.value ? Number(e.target.value) : null },
                })
              }
            />
          </FilterRow>

          <FilterRow label="Wallet type">
            <select
              className="filter-input"
              value={filters.walletType ?? ""}
              onChange={(e) =>
                dispatch({
                  type: "SET_FILTERS",
                  filters: { walletType: (e.target.value || null) as NodeCategory | null },
                })
              }
            >
              <option value="">All types</option>
              {WALLET_TYPES.map((t) => (
                <option key={t.value} value={t.value}>
                  {t.label}
                </option>
              ))}
            </select>
          </FilterRow>

          <FilterRow label="Label">
            <select
              className="filter-input"
              value={filters.label ?? ""}
              onChange={(e) =>
                dispatch({
                  type: "SET_FILTERS",
                  filters: { label: (e.target.value || null) as LabelType | null },
                })
              }
            >
              <option value="">All labels</option>
              {Object.entries(LABEL_DISPLAY).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </FilterRow>

          <div className="space-y-2 pt-1">
            <ToggleFilter
              label="Exclude contracts"
              checked={filters.excludeContracts}
              onChange={(v) => dispatch({ type: "SET_FILTERS", filters: { excludeContracts: v } })}
            />
            <ToggleFilter
              label="Exclude LPs"
              checked={filters.excludeLps}
              onChange={(v) => dispatch({ type: "SET_FILTERS", filters: { excludeLps: v } })}
            />
            <ToggleFilter
              label="Hide small holders"
              checked={filters.hideSmallHolders}
              onChange={(v) => dispatch({ type: "SET_FILTERS", filters: { hideSmallHolders: v } })}
            />
            <ToggleFilter
              label="Direct neighbors only"
              checked={filters.directNeighborsOnly}
              onChange={(v) => dispatch({ type: "SET_FILTERS", filters: { directNeighborsOnly: v } })}
            />
          </div>
        </div>
      )}

      {showSettings && (
        <div className={showFilters ? "mt-4 border-t border-border pt-4" : ""}>
          <h3 className="mb-3 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            Display
          </h3>
          <div className="space-y-2">
            <ToggleFilter
              label="Show Cluster Labels"
              checked={settings.showLabels}
              onChange={(v) => dispatch({ type: "SET_SETTINGS", settings: { showLabels: v } })}
            />
            <ToggleFilter
              label="Show Transfer Labels"
              checked={settings.showTransferLabels}
              onChange={(v) =>
                dispatch({ type: "SET_SETTINGS", settings: { showTransferLabels: v } })
              }
            />
            <ToggleFilter
              label="Animate transfers"
              checked={settings.animateEdges}
              onChange={(v) => dispatch({ type: "SET_SETTINGS", settings: { animateEdges: v } })}
            />
            <ToggleFilter
              label="Cluster unknown"
              checked={settings.clusterUnknown}
              onChange={(v) => dispatch({ type: "SET_SETTINGS", settings: { clusterUnknown: v } })}
            />
          </div>
        </div>
      )}
    </div>
  );
}

function FilterRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <label className="mb-1 block text-[10px] text-muted-foreground">{label}</label>
      {children}
    </div>
  );
}

function ToggleFilter({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <label className="flex cursor-pointer items-center justify-between gap-2 text-[11px] text-foreground">
      <span>{label}</span>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        onClick={() => onChange(!checked)}
        className={`relative h-5 w-9 rounded-full transition-colors ${checked ? "bg-primary" : "bg-muted"}`}
      >
        <span
          className={`absolute top-0.5 h-4 w-4 rounded-full bg-white transition-transform ${checked ? "left-4" : "left-0.5"}`}
        />
      </button>
    </label>
  );
}
