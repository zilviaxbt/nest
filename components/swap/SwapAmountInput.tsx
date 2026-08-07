"use client";

import { EM_DASH } from "@/lib/format";
import { cn } from "@/lib/utils";

/**
 * Large, borderless numeric amount input per the swap grammar
 * (docs/AURORA.md → Component grammar, INPUTS): text-right text-[24px]
 * font-mono tabular-nums, borderless inside its panel. Rejects invalid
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
        aria-label={`${ariaLabel} loading`}
        className="num w-full text-right text-[24px] font-medium leading-[30px] tracking-tight text-muted-foreground/50"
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
        "w-full min-w-0 border-0 bg-transparent p-0 text-right font-mono text-[24px] font-medium leading-[30px] tabular-nums tracking-tight text-foreground outline-none placeholder:text-muted-foreground/50 focus:outline-none focus:ring-0",
        readOnly && "cursor-default"
      )}
    />
  );
}
