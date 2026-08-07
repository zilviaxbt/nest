"use client";

import { Search } from "lucide-react";

/**
 * Search field for the token modal (name, symbol, or pasted address), on the
 * input grammar: h-9, bg-input, hairline border; focus sharpens the border
 * to primary with a soft ring — no glow.
 */
export function TokenSearchInput({
  value,
  onChange,
  autoFocus,
}: {
  value: string;
  onChange: (value: string) => void;
  autoFocus?: boolean;
}) {
  return (
    <div className="flex h-9 items-center gap-2 rounded border border-border bg-input px-3 ring-1 ring-transparent transition-colors focus-within:border-primary/60 focus-within:ring-primary/30">
      <Search className="h-4 w-4 shrink-0 text-muted-foreground" />
      <input
        autoFocus={autoFocus}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder="Search name or paste address"
        aria-label="Search tokens"
        className="w-full min-w-0 border-0 bg-transparent text-[13px] text-foreground outline-none placeholder:text-muted-foreground/70 focus:outline-none focus:ring-0"
      />
    </div>
  );
}
