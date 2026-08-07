"use client";

import { Loader2 } from "lucide-react";

/**
 * Full-width primary action per the button grammar (docs/AURORA.md →
 * Component grammar): lg size (h-11, 14px Satoshi 600), sentence case —
 * uppercase never on buttons. Loading keeps the label with a 14px spinner in
 * the icon slot; width stays locked (w-full).
 */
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
      className="flex h-11 w-full items-center justify-center gap-2 rounded border border-btn/50 bg-transparent px-6 font-sans text-[14px] font-semibold text-btn-ink transition-colors duration-150 hover:border-primary hover:bg-primary/10 hover:text-primary active:translate-y-px disabled:pointer-events-none disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-2 focus-visible:ring-offset-background"
    >
      {loading ? (
        <Loader2 aria-hidden className="h-3.5 w-3.5 motion-safe:animate-spin" />
      ) : null}
      {label}
    </button>
  );
}
