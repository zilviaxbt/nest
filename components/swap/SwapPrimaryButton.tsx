"use client";

import { Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";

/** Full-width primary action button with prominent, high-contrast styling. */
export function SwapPrimaryButton({
  label,
  disabled,
  loading,
  onClick,
}: {
  label: string;
  disabled?: boolean;
  loading?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled || loading}
      className={cn(
        "flex w-full items-center justify-center gap-2 rounded-md px-4 py-3.5 font-mono text-[12px] font-bold uppercase tracking-widest transition-colors focus:outline-none focus:ring-2 focus:ring-ring/60",
        disabled || loading
          ? "cursor-not-allowed bg-muted text-muted-foreground"
          : "bg-primary text-primary-foreground hover:bg-primary/90"
      )}
    >
      {loading ? <Loader2 className="h-4 w-4 motion-safe:animate-spin" /> : null}
      {label}
    </button>
  );
}
