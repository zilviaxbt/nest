import { Metadata } from "next";
import { PairList } from "@/components/pairs/PairList";

export const metadata: Metadata = {
  title: "Pairs | MoonWatcher",
  description: "GalaChain DEX pairs — liquidity, volume, filters",
};

export default function PairsPage() {
  return (
    <div className="space-y-3">
      <div className="flex items-center gap-3">
        <h1 className="text-xs font-semibold text-foreground uppercase tracking-wider">All Pairs</h1>
        <span className="text-[10px] text-muted-foreground">swap.gala.com</span>
      </div>
      <PairList limit={100} showSort />
    </div>
  );
}
