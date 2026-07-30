import { Cuboid } from "lucide-react";
import { explorerClient } from "@/lib/explorer/client";
import { formatNative, formatNumber, formatTimestamp, NATIVE_SYMBOL } from "@/lib/explorer/format";
import { SectionCard, ErrorState, DetailRow, StatCard } from "@/components/explorer/ui/primitives";
import { CopyButton } from "@/components/explorer/ui/CopyButton";
import { AddressChip } from "@/components/explorer/ui/AddressChip";
import { BlockAge } from "@/components/explorer/ui/BlockAge";
import { TransactionTable } from "@/components/explorer/tables";

export const dynamic = "force-dynamic";

export default async function BlockPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const data = await explorerClient.getBlock(id);

  if (!data) return <ErrorState title="Block not found" description="This block is not indexed yet, or the identifier is invalid." />;

  const { block, transactions, categoryDistribution } = data;
  const categories = Object.entries(categoryDistribution).sort((a, b) => b[1] - a[1]);

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <span className="flex h-11 w-11 items-center justify-center rounded-xl bg-primary/10 text-primary"><Cuboid className="h-5 w-5" /></span>
        <div>
          <h1 className="flex items-center gap-2 text-xl font-bold text-foreground">
            Block #{block.number.toLocaleString()}
            <CopyButton value={String(block.number)} />
          </h1>
          <p className="text-sm text-muted-foreground"><BlockAge ts={block.ts} /> · {formatTimestamp(block.ts)}</p>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <StatCard label="Transactions" value={block.txCount} />
        <StatCard label="Token transfers" value={block.tokenTransferCount} />
        <StatCard label="Deployments" value={block.contractDeployments} />
        <StatCard label="Failed txns" value={block.failedTxCount} accent={block.failedTxCount > 0 ? "danger" : undefined} />
      </div>

      <SectionCard title="Block details">
        <dl>
          <DetailRow label="Hash"><span className="font-mono break-all">{block.hash}</span> <CopyButton value={block.hash} /></DetailRow>
          <DetailRow label="Timestamp">{formatTimestamp(block.ts)}</DetailRow>
          <DetailRow label="Sequencer">{block.miner ? <AddressChip address={block.miner} /> : "—"}</DetailRow>
          <DetailRow label="Gas used">{formatNumber(Number(block.gasUsed), 0)} / {formatNumber(Number(block.gasLimit), 0)}</DetailRow>
          <DetailRow label="Base fee">{block.baseFee ? `${formatNumber(Number(block.baseFee) / 1e9, 4)} Gwei` : "—"}</DetailRow>
          <DetailRow label="Value transferred">{formatNative(block.nativeValue, NATIVE_SYMBOL, 4)}</DetailRow>
        </dl>
      </SectionCard>

      {categories.length > 0 && (
        <SectionCard title="Method / category distribution">
          <div className="flex flex-wrap gap-2">
            {categories.map(([cat, count]) => (
              <span key={cat} className="inline-flex items-center gap-1.5 rounded-full bg-accent/60 px-2.5 py-1 text-xs text-accent-foreground ring-1 ring-border">
                {cat} <span className="font-semibold tabular-nums text-foreground">{count}</span>
              </span>
            ))}
          </div>
        </SectionCard>
      )}

      <SectionCard title={`Transactions (${transactions.length})`}>
        <TransactionTable transactions={transactions} nativeSymbol={NATIVE_SYMBOL} />
      </SectionCard>
    </div>
  );
}
