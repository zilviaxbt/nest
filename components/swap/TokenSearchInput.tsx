"use client";

import { Search } from "lucide-react";

/** Search field for the token modal (name, symbol, or pasted address). */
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
    <div className="flex items-center gap-2 rounded-2xl bg-muted/50 px-3.5 py-3 ring-1 ring-transparent focus-within:ring-primary/40">
      <Search className="h-4 w-4 shrink-0 text-muted-foreground" />
      <input
        // eslint-disable-next-line jsx-a11y/no-autofocus
        autoFocus={autoFocus}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder="Search name or paste address"
        aria-label="Search tokens"
        className="w-full min-w-0 border-0 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground/70 focus:outline-none focus:ring-0"
      />
    </div>
  );
}
