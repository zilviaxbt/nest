"use client";

import { EM_DASH } from "@/lib/format";
import { cn } from "@/lib/utils";

/**
 * Large, borderless numeric amount input per the swap grammar
 * (docs/AURORA.md → Component grammar, INPUTS): text-left text-[24px]
 * font-mono tabular-nums, borderless inside its panel. Left, not right:
 * the amount LEADS its panel and the token selector trails it (owner
 * ruling 2026-08-07) — the table right-alignment law governs columns of
 * numbers being compared, which a single ticket field is not. Rejects invalid
 * characters while preserving decimal entry; base-unit conversion happens
 * upstream. While a quote is loading the read-only side renders the muted
 * em dash — numbers never skeleton.
 */
export function SwapAmountInput({
  value,
  onChange,
  readOnly,
  loading,
  placeholder = "0",
  ariaLabel,
}: {
  value: string;
  onChange?: (value: string) => void;
  readOnly?: boolean;
  loading?: boolean;
  placeholder?: string;
  ariaLabel: string;
}) {
  if (readOnly && loading) {
    return (
      <div
        // role="img" so the label is actually exposed: a plain div is
        // role=generic, which prohibits an accessible name, and the labelled
        // <input> is unmounted in this branch — the value would otherwise
        // vanish from the accessibility tree while a quote loads.
        role="img"
        aria-label={`${ariaLabel} loading`}
        className="num w-full text-left text-[24px] font-medium leading-[30px] tracking-tight text-muted-foreground/50"
      >
        {EM_DASH}
      </div>
    );
  }
  return (
    <input
      inputMode="decimal"
      autoComplete="off"
      aria-label={ariaLabel}
      value={value}
      readOnly={readOnly}
      placeholder={placeholder}
      onChange={
        onChange
          ? (e) => {
              // Allow digits and a single decimal point only.
              const raw = e.target.value.replace(/[^0-9.]/g, "");
              const parts = raw.split(".");
              const normalized =
                parts.length > 2 ? `${parts[0]}.${parts.slice(1).join("")}` : raw;
              onChange(normalized);
            }
          : undefined
      }
      className={cn(
        // The panel's focus-within border is not a focus affordance for THIS
        // control (it fires for the selector and Max too), and the amount now
        // leads the tab order — so it carries the house ring like every other
        // interactive element (docs/AURORA.md → Component grammar).
        "w-full min-w-0 rounded-sm border-0 bg-transparent p-0 text-left font-mono text-[24px] font-medium leading-[30px] tabular-nums tracking-tight text-foreground outline-none placeholder:text-muted-foreground/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
        readOnly && "cursor-default"
      )}
    />
  );
}
