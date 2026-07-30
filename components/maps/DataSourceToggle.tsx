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
    <div className="flex shrink-0 items-center justify-between gap-4 border-b border-amber-500/25 bg-amber-500/5 px-4 py-2.5">
      <div className="flex items-center gap-2">
        <span className="rounded bg-amber-500/15 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-amber-400">
          Dev only
        </span>
        <p className="text-xs text-muted-foreground">
          Data source — remove this toggle before production
        </p>
      </div>

      <div className="flex items-center gap-1 rounded-xl border border-border bg-background/80 p-1 shadow-inner">
        {(
          [
            { id: "mock" as const, label: "Mock Mode", desc: "Sample graph data" },
            { id: "indexer" as const, label: "Live Mode", desc: "Indexed explorer data" },
          ] as const
        ).map(({ id, label, desc }) => (
          <button
            key={id}
            type="button"
            disabled={loading}
            onClick={() => setSource(id)}
            title={desc}
            className={cn(
              "relative rounded-lg px-5 py-2 text-left transition-all duration-200",
              dataSource === id
                ? id === "mock"
                  ? "bg-violet-500/20 text-violet-300 ring-1 ring-violet-500/40 shadow-[0_0_20px_rgba(139,92,246,0.15)]"
                  : "bg-emerald-500/20 text-emerald-300 ring-1 ring-emerald-500/40 shadow-[0_0_20px_rgba(16,185,129,0.15)]"
                : "text-muted-foreground hover:bg-muted/40 hover:text-foreground",
              loading && "opacity-60",
            )}
          >
            <span className="block text-xs font-bold tracking-wide">{label}</span>
            <span className="block text-[10px] opacity-70">{desc}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
