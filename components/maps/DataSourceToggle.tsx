"use client";

import { isMapsDevSourcesEnabled } from "@/lib/maps/data-source";
import { useNestMaps } from "@/lib/maps/hooks/useNestMapsStore";
import type { MapsDataSource } from "@/lib/maps/types";
import { cn } from "@/lib/utils";

/**
 * Dev-only Mock / Indexer toggle — remove before production.
 */
export function DataSourceToggle() {
  const { dataSource, setDataSource, loading } = useNestMaps();

  if (!isMapsDevSourcesEnabled()) return null;

  const setSource = (source: MapsDataSource) => {
    void setDataSource(source);
  };

  return (
    <div className="flex shrink-0 items-center justify-between gap-4 border-b border-[hsl(var(--heat)/0.25)] bg-[hsl(var(--heat)/0.05)] px-4 py-2.5">
      <div className="flex items-center gap-2">
        {/* Risk-tier micro-label chip (furniture, not a button) */}
        <span className="rounded bg-[hsl(var(--heat)/0.12)] px-2 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-[0.1em] text-[hsl(var(--heat))]">
          Dev only
        </span>
        <p className="text-xs text-muted-foreground">
          Data source — remove this toggle before production
        </p>
      </div>

      {/* Control-level segmented control (Component grammar → TABS) */}
      <div className="flex items-center gap-0.5 rounded border border-border p-0.5">
        {(
          [
            { id: "mock" as const, label: "Mock mode", desc: "Sample graph data" },
            { id: "indexer" as const, label: "Live mode", desc: "Indexed explorer data" },
          ] as const
        ).map(({ id, label, desc }) => (
          <button
            key={id}
            type="button"
            disabled={loading}
            onClick={() => setSource(id)}
            title={desc}
            className={cn(
              "h-7 rounded px-3 text-[12px] font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
              dataSource === id
                ? "bg-secondary text-foreground"
                : "text-muted-foreground hover:text-foreground",
              loading && "opacity-60",
            )}
          >
            {label}
          </button>
        ))}
      </div>
    </div>
  );
}
