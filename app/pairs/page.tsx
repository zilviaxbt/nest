import { Metadata } from "next";
import { DensityToggle } from "@/components/layout/DensityToggle";
import { PageHeader } from "@/components/layout/PageHeader";
import { PairList } from "@/components/pairs/PairList";

export const metadata: Metadata = {
  title: "Pairs | Nest",
  description: "Robinhood Chain DEX pairs — liquidity, volume, filters",
};

const dexUrl = process.env.NEXT_PUBLIC_DEX_URL?.replace(/\/$/, "") || "";

export default function PairsPage() {
  // Full-bleed table route: page-header strip only, no 20px title (grammar).
  return (
    <div data-surface="solid" className="page-enter space-y-3">
      <PageHeader breadcrumb={["Markets", "All Pairs"]}>
        {dexUrl ? (
          <a
            href={dexUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="text-[11px] text-muted-foreground transition-colors hover:text-primary"
          >
            Open DEX ↗
          </a>
        ) : null}
        <DensityToggle />
      </PageHeader>
      <PairList limit={100} showSort defaultView="pools" />
    </div>
  );
}
