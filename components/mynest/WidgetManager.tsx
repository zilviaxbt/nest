"use client";

import { useEffect, useRef, useState } from "react";
import { Check, LayoutGrid, Plus, X } from "lucide-react";

export type WidgetCatalogEntry = { id: string; label: string };

/**
 * Toolbar dropdown for adding/removing My Nest widgets: toggle any built-in
 * widget's visibility, and add/remove extra chart instances. State is owned
 * by MyNestClient; this is presentation + interaction only.
 */
export function WidgetManager({
  catalog,
  hidden,
  extraCharts,
  maxExtraCharts,
  onToggle,
  onAddChart,
  onRemoveChart,
}: {
  catalog: WidgetCatalogEntry[];
  hidden: string[];
  extraCharts: string[];
  maxExtraCharts: number;
  onToggle: (id: string) => void;
  onAddChart: () => void;
  onRemoveChart: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    function onClick(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") setOpen(false);
    }
    document.addEventListener("mousedown", onClick);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onClick);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div ref={ref} className="relative shrink-0">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="true"
        aria-expanded={open}
        className={`rgl-no-drag inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 font-mono text-[10px] uppercase tracking-widest transition-colors ${
          open
            ? "border-primary/50 text-primary"
            : "border-border text-muted-foreground hover:border-primary/40 hover:text-foreground"
        }`}
        title="Add or remove dashboard widgets"
      >
        <LayoutGrid className="h-3.5 w-3.5" />
        Widgets
      </button>

      {open ? (
        <div className="absolute right-0 z-[70] mt-2 w-64 overflow-hidden rounded-md border border-border bg-card">
          <p className="border-b border-border px-3 py-2 font-mono text-[10px] uppercase tracking-widest text-muted-foreground">
            Dashboard widgets
          </p>

          <ul className="max-h-72 overflow-y-auto py-1">
            {catalog.map((w) => {
              const shown = !hidden.includes(w.id);
              return (
                <li key={w.id}>
                  <button
                    type="button"
                    onClick={() => onToggle(w.id)}
                    aria-pressed={shown}
                    className="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left text-xs text-foreground/90 transition-colors hover:bg-muted/50"
                  >
                    {w.label}
                    <span
                      aria-hidden
                      className={`flex h-3.5 w-3.5 items-center justify-center rounded-sm border transition-colors ${
                        shown
                          ? "border-primary bg-primary/15 text-primary"
                          : "border-border text-transparent"
                      }`}
                    >
                      <Check className="h-2.5 w-2.5" strokeWidth={3} />
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>

          <div className="border-t border-border py-1">
            {extraCharts.map((id, i) => (
              <div
                key={id}
                className="flex items-center justify-between gap-2 px-3 py-1.5 text-xs text-foreground/90"
              >
                Chart {i + 2}
                <button
                  type="button"
                  onClick={() => onRemoveChart(id)}
                  aria-label={`Remove chart ${i + 2}`}
                  className="rounded-sm p-0.5 text-muted-foreground transition-colors hover:bg-muted hover:text-[hsl(var(--destructive))]"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            ))}
            <button
              type="button"
              onClick={onAddChart}
              disabled={extraCharts.length >= maxExtraCharts}
              className="flex w-full items-center gap-1.5 px-3 py-1.5 text-left font-mono text-[10px] uppercase tracking-widest text-primary transition-colors hover:bg-muted/50 disabled:cursor-default disabled:text-muted-foreground/50 disabled:hover:bg-transparent"
            >
              <Plus className="h-3 w-3" />
              Add chart
              {extraCharts.length >= maxExtraCharts ? " (max)" : ""}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
