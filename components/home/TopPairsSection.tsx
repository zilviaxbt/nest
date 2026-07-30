"use client";

import Link from "next/link";
import { PairList } from "@/components/pairs/PairList";

export function TopPairsSection() {
  return (
    <section>
      <div className="flex items-center gap-3 mb-2">
        <h2 className="text-xs font-semibold text-foreground uppercase tracking-wider">
          Top Pairs
        </h2>
        <span className="text-[10px] text-muted-foreground/40">top 10</span>
        <Link
          href="/pairs"
          className="text-[10px] text-muted-foreground hover:text-foreground transition-colors ml-auto"
        >
          View all →
        </Link>
      </div>
      <PairList limit={50} displayLimit={10} compact />
    </section>
  );
}
