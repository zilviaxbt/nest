"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Settings2 } from "lucide-react";
import { bpsToPercentInput, percentToBps } from "@/lib/swap/widget-logic";
import { cn } from "@/lib/utils";

/**
 * Gear button + popover for transaction settings. Slippage is expressed to the
 * user as a percentage (e.g. 0.5%) while remaining basis points internally.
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
        className="flex items-center gap-1 rounded-full px-2 py-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus:outline-none focus:ring-2 focus:ring-ring/50"
      >
        <Settings2 className="h-4 w-4" />
        <span className="text-[12px] font-medium tabular-nums">
          {bpsToPercentInput(slippageBps)}%
        </span>
      </button>

      {open ? (
        <div
          id={panelId}
          role="dialog"
          aria-label="Transaction settings"
          className="absolute right-0 top-full z-20 mt-2 w-64 rounded-2xl border border-border bg-card p-4 shadow-2xl"
        >
          <p className="mb-2 text-[13px] font-semibold text-foreground">Max slippage</p>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => onChange(defaultBps)}
              className={cn(
                "rounded-lg px-3 py-1.5 text-[12px] font-semibold transition-colors",
                isAuto ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground hover:text-foreground"
              )}
            >
              Auto
            </button>
            <div
              className={cn(
                "flex flex-1 items-center rounded-lg bg-muted px-2.5 py-1.5 text-[13px]",
                !isAuto && "ring-1 ring-primary/40"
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
                className="w-full min-w-0 border-0 bg-transparent text-right text-foreground outline-none placeholder:text-muted-foreground/60 focus:outline-none focus:ring-0"
              />
              <span className="pl-1 text-muted-foreground">%</span>
            </div>
          </div>

          {highSlippage ? (
            <p className="mt-2 text-[11px] text-destructive">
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
