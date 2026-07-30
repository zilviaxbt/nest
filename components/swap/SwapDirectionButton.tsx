"use client";

import { ArrowDown } from "lucide-react";

/**
 * Circular swap-direction button that overlaps the gap between the two asset
 * panels (Uniswap/CoW style). Renders inside a zero-height, centered wrapper so
 * it floats over the seam between panels.
 */
export function SwapDirectionButton({
  onClick,
  disabled,
}: {
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <div className="relative z-10 -my-3 flex h-0 items-center justify-center">
      <button
        type="button"
        onClick={onClick}
        disabled={disabled}
        aria-label="Switch direction"
        className="flex h-9 w-9 items-center justify-center rounded-xl border-4 border-card bg-muted text-foreground transition-colors hover:bg-accent hover:text-primary focus:outline-none focus:ring-2 focus:ring-ring/60 disabled:cursor-not-allowed disabled:opacity-50"
      >
        <ArrowDown className="h-4 w-4" />
      </button>
    </div>
  );
}
