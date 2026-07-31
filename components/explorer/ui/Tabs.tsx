"use client";

import { useState, type ReactNode } from "react";
import { cn } from "@/lib/utils";

export interface TabDef {
  id: string;
  label: string;
  count?: number;
  content: ReactNode;
}

/** Client-side tab switcher. Content may be server-rendered nodes. */
export function Tabs({ tabs, initial }: { tabs: TabDef[]; initial?: string }) {
  const [active, setActive] = useState(initial ?? tabs[0]?.id);
  const current = tabs.find((t) => t.id === active) ?? tabs[0];
  return (
    <div>
      <div className="flex flex-wrap gap-1 border-b border-border">
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            // Stable machine-readable hook: external controls (the hero's
            // holdings jump) target tabs by id, not by visible label text.
            data-tab-id={t.id}
            onClick={() => setActive(t.id)}
            className={cn(
              "relative px-3 py-2 text-sm font-medium transition-colors",
              active === t.id ? "text-primary" : "text-muted-foreground hover:text-foreground",
            )}
          >
            {t.label}
            {t.count != null && <span className="ml-1.5 rounded bg-muted px-1.5 py-0.5 text-[10px] tabular-nums text-muted-foreground">{t.count}</span>}
            {active === t.id && <span className="absolute inset-x-0 -bottom-px h-0.5 bg-primary" />}
          </button>
        ))}
      </div>
      <div className="pt-4">{current?.content}</div>
    </div>
  );
}
