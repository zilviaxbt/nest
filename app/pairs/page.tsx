import { Metadata } from "next";
import { PairList } from "@/components/pairs/PairList";

export const metadata: Metadata = {
  title: "Pairs | Nest",
  description: "Robinhood Chain DEX pairs — liquidity, volume, filters",
};

const dexUrl = process.env.NEXT_PUBLIC_DEX_URL?.replace(/\/$/, "") || "";

export default function PairsPage() {
  return (
    <div className="space-y-3">
      <div className="flex items-center gap-3">
        <h1 className="text-xs font-semibold text-foreground uppercase tracking-wider">All Pairs</h1>
        {dexUrl ? (
          <a
            href={dexUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="text-[10px] text-muted-foreground hover:text-primary transition-colors"
          >
            Open DEX ↗
          </a>
        ) : null}
      </div>
      <PairList limit={100} showSort defaultView="pools" />
    </div>
  );
}
