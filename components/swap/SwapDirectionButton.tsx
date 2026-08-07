"use client";

import { ArrowUpDown } from "lucide-react";

/**
 * The route seam between YOU PAY and YOU RECEIVE: the landing panel's
 * animated dashed gold line, with the direction-flip button sitting in the
 * middle of it.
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
        className="motion-safe:animate-[deck-route_1.6s_linear_infinite]"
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
        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-border bg-card text-muted-foreground transition-colors hover:border-primary/40 hover:text-primary focus:outline-none focus:ring-2 focus:ring-ring/60 disabled:cursor-not-allowed disabled:opacity-50"
      >
        <ArrowUpDown className="h-3.5 w-3.5" />
      </button>
      {dash}
    </div>
  );
}
