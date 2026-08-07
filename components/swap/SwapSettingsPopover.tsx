"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Settings2 } from "lucide-react";
import { bpsToPercentInput, percentToBps } from "@/lib/swap/widget-logic";
import { cn } from "@/lib/utils";

/**
 * Gear button + popover for transaction settings, on the component grammar:
 * the panel is an L2 surface (solid bg-popover, 1px hairline; dark themes
 * never cast — l2-cast shades only under light-polarity themes), the
 * slippage field is a grammar input (bg-input,
 * mono numerics, focus ring), and Auto is a segmented-style toggle (active =
 * bg-secondary). Slippage is expressed to the user as a percentage (e.g.
 * 0.5%) while remaining basis points internally.
 */
export function SwapSettingsPopover({
  slippageBps,
  defaultBps,
  maxBps,
  onChange,
}: {
  slippageBps: number;
  defaultBps: number;
  maxBps: number;
  onChange: (bps: number) => void;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const panelId = useId();

  const isAuto = slippageBps === defaultBps;
  const [custom, setCustom] = useState(() => bpsToPercentInput(slippageBps));

  useEffect(() => {
    if (isAuto) setCustom(bpsToPercentInput(slippageBps));
  }, [isAuto, slippageBps]);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const highSlippage = slippageBps > 100; // > 1%

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        aria-label="Swap settings"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => setOpen((v) => !v)}
        className="flex h-8 items-center gap-1 rounded px-2 text-muted-foreground transition-colors duration-150 hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
      >
        <Settings2 className="h-4 w-4" />
        <span className="num text-[11px] font-medium">
          {bpsToPercentInput(slippageBps)}%
        </span>
      </button>

      {open ? (
        <div
          id={panelId}
          role="dialog"
          aria-label="Transaction settings"
          className="l2-cast absolute right-0 top-full z-20 mt-2 w-64 rounded border border-border bg-popover p-3 motion-safe:animate-in motion-safe:fade-in-0 motion-safe:slide-in-from-top-1"
        >
          <p className="mb-2 text-[13px] font-semibold text-foreground">Max slippage</p>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => onChange(defaultBps)}
              className={cn(
                "h-8 rounded border border-border px-3 text-[12px] font-semibold transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
                isAuto
                  ? "bg-secondary text-foreground"
                  : "bg-secondary/50 text-muted-foreground hover:bg-secondary hover:text-foreground"
              )}
            >
              Auto
            </button>
            <div
              className={cn(
                "flex h-8 flex-1 items-center rounded border bg-input px-2.5 transition-colors",
                isAuto ? "border-border" : "border-primary/60 ring-1 ring-primary/30"
              )}
            >
              <input
                inputMode="decimal"
                aria-label="Custom slippage percent"
                value={isAuto ? "" : custom}
                placeholder={bpsToPercentInput(defaultBps)}
                onChange={(e) => {
                  const raw = e.target.value.replace(/[^0-9.]/g, "");
                  setCustom(raw);
                  const bps = percentToBps(raw, maxBps);
                  if (bps !== null) onChange(bps);
                }}
                className="w-full min-w-0 border-0 bg-transparent text-right font-mono text-[13px] tabular-nums text-foreground outline-none placeholder:text-muted-foreground/60 focus:outline-none focus:ring-0"
              />
              <span className="pl-1 font-mono text-[11px] text-muted-foreground">%</span>
            </div>
          </div>

          {highSlippage ? (
            <p className="mt-2 font-mono text-[11px] text-destructive">
              High slippage tolerance — your trade may be front-run.
            </p>
          ) : (
            <p className="mt-2 text-[11px] text-muted-foreground">
              Your transaction reverts if the price moves more than this.
            </p>
          )}
        </div>
      ) : null}
    </div>
  );
}
