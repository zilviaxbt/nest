"use client";

import Link from "next/link";
import { PairList } from "@/components/pairs/PairList";

export function TopPairsSection() {
  return (
    <section>
      <div className="flex items-center justify-between mb-2">
        <h2 className="text-sm font-semibold text-foreground">Top Pairs</h2>
        <Link href="/pairs" className="text-xs text-primary hover:underline">
          View all →
        </Link>
      </div>
      <PairList limit={50} displayLimit={10} compact />
    </section>
  );
}
