import Link from "next/link";
import { explorerClient } from "@/lib/explorer/client";
import { formatNumber } from "@/lib/explorer/format";
import { listProfiles } from "@/lib/profile/store";
import type { PublicProfile } from "@/lib/profile/types";
import { StatCard, SectionCard, ErrorState } from "@/components/explorer/ui/primitives";
import { BlockTable, TransactionTable } from "@/components/explorer/tables";
import { LiveActivity } from "@/components/explorer/LiveActivity";
import { RecentProfilesStrip } from "@/components/explorer/RecentProfilesStrip";

export const dynamic = "force-dynamic";

export default async function ExplorerHomePage() {
  const [overview, recentProfiles] = await Promise.all([
    explorerClient.overview(),
    // Discovery strip: gracefully absent on an empty directory or store hiccup.
    listProfiles({ limit: 6, offset: 0 })
      .then((r) => r.items)
      .catch((): PublicProfile[] => []),
  ]);

  if (!overview) {
    return (
      <div className="page-enter space-y-6">
        <ErrorState title="Explorer backend unavailable" description="Could not reach the Nest indexer. Confirm the backend is running and EXPLORER_ENABLED / EXPLORER_CORE_INDEXER_ENABLED are set." />
      </div>
    );
  }

  const { network, latestBlocks, latestTransactions } = overview;
  const sym = network.nativeSymbol || "ETH";

  return (
    <div className="page-enter space-y-6">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 lg:grid-cols-6">
        <StatCard label="Latest block" value={network.latestBlock != null ? `#${network.latestBlock.toLocaleString()}` : "—"} accent="primary" />
        <StatCard label="Avg block time" value={network.avgBlockTime != null ? `${network.avgBlockTime.toFixed(1)}s` : "—"} />
        <StatCard label="Txns (24h)" value={network.transactions24h != null ? formatNumber(network.transactions24h, 0) : "—"} />
        <StatCard label="Transfers (24h)" value={network.tokenTransfers24h != null ? formatNumber(network.tokenTransfers24h, 0) : "—"} />
        <StatCard label="Total txns" value={formatNumber(network.totalTransactions, 0)} />
        <StatCard
          label="Indexer lag"
          value={network.indexerLag != null ? `${network.indexerLag} blk` : "—"}
          accent={network.indexerLag != null && network.indexerLag > 5 ? "warning" : "success"}
        />
      </div>

      <RecentProfilesStrip profiles={recentProfiles} />

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
        <div className="lg:col-span-2 space-y-6">
          <SectionCard
            title="Latest blocks"
            action={<Link href="/explorer/blocks" className="text-[12px] text-primary transition-colors hover:underline">View all →</Link>}
          >
            <BlockTable blocks={latestBlocks} nativeSymbol={sym} />
          </SectionCard>

          <SectionCard
            title="Latest transactions"
            action={<Link href="/explorer/transactions" className="text-[12px] text-primary transition-colors hover:underline">View all →</Link>}
          >
            <TransactionTable transactions={latestTransactions} nativeSymbol={sym} />
          </SectionCard>
        </div>

        <div className="space-y-6">
          <SectionCard>
            <LiveActivity initial={latestTransactions} nativeSymbol={sym} />
          </SectionCard>
        </div>
      </div>
    </div>
  );
}
