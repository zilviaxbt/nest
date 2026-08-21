import { Metadata } from "next";
import { PageHeader } from "@/components/layout/PageHeader";
import { PairList } from "@/components/pairs/PairList";

export const metadata: Metadata = {
  title: "Pairs | Nest",
  description: "Robinhood Chain DEX pairs — liquidity, volume, filters",
};


export default function PairsPage() {
  // Full-bleed table route: page-header strip only, no 20px title (grammar).
  return (
    <div data-surface="solid" className="page-enter space-y-3">
      <PageHeader>
        {/* External DEX link removed 2026-08-21 (owner) — swaps stay on Nest. */}
      </PageHeader>
      <PairList limit={100} showSort defaultView="pools" />
    </div>
  );
}
