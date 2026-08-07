"use client";

import { useState, type ReactNode } from "react";
import { cn } from "@/lib/utils";

export interface TabDef {
  id: string;
  label: string;
  count?: number;
  content: ReactNode;
}

/**
 * Client-side tab switcher. Content may be server-rendered nodes.
 * Page-level tab grammar (docs/AURORA.md → "Component grammar" TABS):
 * h-9 13px, active = text-foreground + the 2px primary bottom bar (the heat
 * edge rotated); switching snaps — no slide.
 */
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
              "relative inline-flex h-9 items-center px-3 text-[13px] font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
              active === t.id ? "text-foreground" : "text-muted-foreground hover:text-foreground",
            )}
          >
            {t.label}
            {t.count != null && (
              <span className="num ml-1.5 rounded border border-border bg-card/60 px-1 text-[10px] text-muted-foreground">
                {t.count}
              </span>
            )}
            {active === t.id && <span aria-hidden className="absolute inset-x-0 -bottom-px h-0.5 bg-primary" />}
          </button>
        ))}
      </div>
      <div className="pt-4">{current?.content}</div>
    </div>
  );
}
