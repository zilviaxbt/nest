"use client";

import { useEffect, useRef, useState } from "react";
import { Check, LayoutGrid, Plus, X } from "lucide-react";

export type WidgetCatalogEntry = { id: string; label: string };

/**
 * Toolbar dropdown for adding/removing My Nest widgets: toggle any built-in
 * widget's visibility, and add/remove extra chart instances. State is owned
 * by MyNestClient; this is presentation + interaction only.
 *
 * Component grammar: sm secondary trigger (sans, never uppercase), L2 popover
 * (solid bg-popover, hairline, no shadow) entering per the motion table.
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
        className={`rgl-no-drag inline-flex h-8 items-center gap-1.5 rounded border px-3 text-[12px] font-semibold transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-2 focus-visible:ring-offset-background active:translate-y-px ${
          open
            ? "border-primary/50 bg-primary/[0.06] text-foreground"
            : "border-border bg-secondary/50 text-foreground hover:bg-secondary"
        }`}
        title="Add or remove dashboard widgets"
      >
        <LayoutGrid className="h-3.5 w-3.5" />
        Widgets
      </button>

      {open ? (
        <div className="animate-dropdown-in absolute right-0 z-[70] mt-2 w-64 overflow-hidden rounded border border-border bg-popover">
          <p className="terminal-title border-b border-border px-3 py-2">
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
                    className="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left text-[12px] text-foreground/90 transition-colors duration-150 hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
                  >
                    {w.label}
                    <span
                      aria-hidden
                      className={`flex h-3.5 w-3.5 items-center justify-center rounded-sm border transition-colors duration-150 ${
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
                className="flex items-center justify-between gap-2 px-3 py-1.5 text-[12px] text-foreground/90"
              >
                Chart {i + 2}
                <button
                  type="button"
                  onClick={() => onRemoveChart(id)}
                  aria-label={`Remove chart ${i + 2}`}
                  className="rounded-sm p-0.5 text-muted-foreground transition-colors duration-150 hover:bg-muted hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            ))}
            <button
              type="button"
              onClick={onAddChart}
              disabled={extraCharts.length >= maxExtraCharts}
              className="flex w-full items-center gap-1.5 px-3 py-1.5 text-left text-[12px] font-medium text-primary transition-colors duration-150 hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-40"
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
