"use client";

import { cn } from "@/lib/utils";

/**
 * Large, borderless numeric amount input. Transparent background, no visible
 * border — the panel provides the surface. Rejects invalid characters while
 * preserving decimal entry; base-unit conversion happens upstream.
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
      <div className="h-[30px] w-full max-w-[60%] motion-safe:animate-pulse self-center rounded-md bg-muted/70" aria-label={`${ariaLabel} loading`} />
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
        "w-full min-w-0 border-0 bg-transparent p-0 font-mono text-[24px] font-medium leading-[30px] tabular-nums tracking-tight text-foreground outline-none placeholder:text-muted-foreground/50 focus:outline-none focus:ring-0",
        readOnly && "cursor-default"
      )}
    />
  );
}
