"use client";

import { ArrowDown, ArrowUpDown } from "lucide-react";

/**
 * The seam between "You pay" and "You receive" (owner ruling 2026-08-07):
 * the flip control notched INTO the 4px gap between the panels — the shape
 * every trader already knows. The 4px ring is the card surface, so the
 * button reads as punched through the seam instead of floating on it, and
 * the row itself is only 4px tall: the button overflows it symmetrically,
 * overlapping both panels without pushing them apart.
 *
 * The deck's dashed gold line is retired from the live ticket; it stays a
 * showroom device on the landing demo (components/landing/SwapDeckDemo).
 *
 * Rest shows the flow (↓); hover reveals the reversal (↕) — the control
 * says what it does only when you approach it. Centering is flex, NOT a
 * translate: a centering transform would be clobbered by active:translate-y.
 */
export function SwapDirectionButton({
  onClick,
  disabled,
}: {
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <div className="relative z-10 flex h-1 items-center justify-center">
      <button
        type="button"
        onClick={onClick}
        disabled={disabled}
        aria-label="Switch direction"
        className="group flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl border-4 border-card bg-secondary text-foreground transition-colors duration-150 hover:bg-muted hover:text-primary active:translate-y-px focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-40"
      >
        <ArrowDown className="h-4 w-4 group-hover:hidden" />
        <ArrowUpDown className="hidden h-4 w-4 group-hover:block" />
      </button>
    </div>
  );
}
