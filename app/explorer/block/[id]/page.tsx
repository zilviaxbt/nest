import { Cuboid } from "lucide-react";
import { explorerClient } from "@/lib/explorer/client";
import { formatNative, formatNumber, formatTimestamp, shortenHash, NATIVE_SYMBOL } from "@/lib/explorer/format";
import { SectionCard, ErrorState, DetailRow, StatCard } from "@/components/explorer/ui/primitives";
import { CopyAckButton } from "@/components/intel/CopyAckButton";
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
    <div className="page-enter space-y-6">
      {/* Masthead — detail register: 20px title with the mono block number
          (live identifiers stay mono even in headings) + copy-ack. */}
      <div className="flex items-center gap-3">
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded border border-border bg-primary/10 text-primary"><Cuboid className="h-5 w-5" /></span>
        <div>
          <h1 className="flex items-center gap-2 text-[20px] font-semibold leading-tight text-foreground">
            Block <span className="num">#{block.number.toLocaleString()}</span>
            <CopyAckButton variant="quiet" value={String(block.number)} label="Copy block number" />
          </h1>
          <p className="num mt-0.5 text-[13px] text-muted-foreground"><BlockAge ts={block.ts} /> · {formatTimestamp(block.ts)}</p>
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
          <DetailRow label="Hash">
            <span className="inline-flex items-center gap-1">
              <span className="font-mono" title={block.hash}>{shortenHash(block.hash, 12)}</span>
              <CopyAckButton variant="quiet" value={block.hash} label="Copy block hash" />
            </span>
          </DetailRow>
          <DetailRow label="Timestamp"><span className="num">{formatTimestamp(block.ts)}</span></DetailRow>
          <DetailRow label="Sequencer">{block.miner ? <AddressChip address={block.miner} /> : "—"}</DetailRow>
          <DetailRow label="Gas used"><span className="num">{formatNumber(Number(block.gasUsed), 0)} / {formatNumber(Number(block.gasLimit), 0)}</span></DetailRow>
          <DetailRow label="Base fee"><span className="num">{block.baseFee ? `${formatNumber(Number(block.baseFee) / 1e9, 4)} Gwei` : "—"}</span></DetailRow>
          <DetailRow label="Value transferred"><span className="num">{formatNative(block.nativeValue, NATIVE_SYMBOL, 4)}</span></DetailRow>
        </dl>
      </SectionCard>

      {categories.length > 0 && (
        <SectionCard title="Method / category distribution">
          <div className="flex flex-wrap gap-2">
            {categories.map(([cat, count]) => (
              <span key={cat} className="inline-flex h-6 items-center gap-1.5 rounded border border-border bg-card/60 px-2 font-mono text-[11px] text-muted-foreground">
                {cat} <span className="num font-semibold text-foreground">{count}</span>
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
