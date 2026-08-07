"use client";

import { ArrowUpDown } from "lucide-react";

/**
 * The route seam between "You pay" and "You receive": the deck panel's
 * dashed gold line with the direction-flip button in the middle. The line is
 * STATIC here — the landing demo's marching dashes are showroom-only; in the
 * live ticket an infinite animation carrying no data is banned motion
 * (docs/AURORA.md → Motion table).
 */
export function SwapDirectionButton({
  onClick,
  disabled,
}: {
  onClick: () => void;
  disabled?: boolean;
}) {
  const dash = (
    <svg aria-hidden className="h-2 min-w-0 flex-1">
      <line
        x1="0"
        y1="50%"
        x2="100%"
        y2="50%"
        stroke="hsl(var(--primary))"
        strokeWidth="1.5"
        strokeDasharray="4 4"
      />
    </svg>
  );
  return (
    <div className="flex items-center gap-2 px-1 py-0.5">
      {dash}
      <button
        type="button"
        onClick={onClick}
        disabled={disabled}
        aria-label="Switch direction"
        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-border bg-card text-muted-foreground transition-colors duration-150 hover:border-primary/40 hover:text-primary active:translate-y-px focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-40"
      >
        <ArrowUpDown className="h-3.5 w-3.5" />
      </button>
      {dash}
    </div>
  );
}
