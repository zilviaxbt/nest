import { explorerClient } from "@/lib/explorer/client";
import { formatNative, formatNumber, formatTimestamp, NATIVE_SYMBOL } from "@/lib/explorer/format";
import { SectionCard, ErrorState, DetailRow } from "@/components/explorer/ui/primitives";
import { CopyButton } from "@/components/explorer/ui/CopyButton";
import { AddressChip } from "@/components/explorer/ui/AddressChip";
import { BlockAge } from "@/components/explorer/ui/BlockAge";
import { StatusBadge, MethodBadge, EntityBadge, LabelChip } from "@/components/explorer/ui/badges";
import { TransactionFlow } from "@/components/explorer/TransactionFlow";
import { AssetMovementList } from "@/components/explorer/AssetMovementList";
import { EventLogViewer } from "@/components/explorer/EventLogViewer";
import { OpenInNestMapsButton } from "@/components/explorer/OpenInNestMapsButton";
import Link from "next/link";

export const dynamic = "force-dynamic";

export default async function TxPage({ params }: { params: Promise<{ hash: string }> }) {
  const { hash } = await params;
  const data = await explorerClient.getTransaction(hash);

  if (!data) return <ErrorState title="Transaction not found" description="This transaction is not indexed yet, or the hash is invalid." />;

  const tx = data.transaction;
  const fee = tx.gasUsed && tx.effectiveGasPrice ? (BigInt(tx.gasUsed) * BigInt(tx.effectiveGasPrice)).toString() : tx.fee;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h1 className="text-xl font-bold text-foreground">Transaction</h1>
            <StatusBadge status={tx.status} />
          </div>
          <p className="mt-1 flex items-center gap-1 font-mono text-sm text-muted-foreground">
            <span className="break-all">{tx.hash}</span>
            <CopyButton value={tx.hash} />
          </p>
        </div>
        <OpenInNestMapsButton address={tx.from} mode="wallet" label="Investigate in Nest Maps" />
      </div>

      <SectionCard title="Visual flow">
        <TransactionFlow
          from={tx.from}
          to={tx.to}
          createdContract={tx.createdContract}
          method={tx.methodName}
          nativeValue={tx.value}
          nativeSymbol={NATIVE_SYMBOL}
          tokenTransfers={data.tokenTransfers}
        />
      </SectionCard>

      <SectionCard title="Summary">
        <dl>
          <DetailRow label="Status"><StatusBadge status={tx.status} /></DetailRow>
          <DetailRow label="Block"><Link href={`/explorer/block/${tx.blockNumber}`} className="text-primary hover:underline">{tx.blockNumber.toLocaleString()}</Link></DetailRow>
          <DetailRow label="Timestamp"><BlockAge ts={tx.ts} /> · {formatTimestamp(tx.ts)}</DetailRow>
          <DetailRow label="From">
            <span className="flex flex-wrap items-center gap-2">
              <AddressChip address={tx.from} name={tx.entityFrom.displayName} />
              <EntityBadge type={tx.entityFrom.entityType} />
              {tx.entityFrom.labels.map((l) => <LabelChip key={l.name} label={l} />)}
            </span>
          </DetailRow>
          <DetailRow label={tx.createdContract ? "Created contract" : "To"}>
            {tx.createdContract ? (
              <AddressChip address={tx.createdContract} kind="contract" />
            ) : (
              <span className="flex flex-wrap items-center gap-2">
                <AddressChip address={tx.to} name={tx.entityTo?.displayName} />
                {tx.entityTo && <EntityBadge type={tx.entityTo.entityType} />}
                {tx.entityTo?.labels.map((l) => <LabelChip key={l.name} label={l} />)}
              </span>
            )}
          </DetailRow>
          <DetailRow label="Method"><MethodBadge method={tx.methodName} selector={tx.methodSelector} /></DetailRow>
          <DetailRow label="Value">{formatNative(tx.value, NATIVE_SYMBOL, 6)}</DetailRow>
          <DetailRow label="Transaction fee">{fee ? formatNative(fee, NATIVE_SYMBOL, 8) : "—"}</DetailRow>
          <DetailRow label="Gas used">{tx.gasUsed ? formatNumber(Number(tx.gasUsed), 0) : "—"}</DetailRow>
          <DetailRow label="Gas price">{tx.effectiveGasPrice ? `${formatNumber(Number(tx.effectiveGasPrice) / 1e9, 4)} Gwei` : "—"}</DetailRow>
          <DetailRow label="Nonce">{tx.nonce ?? "—"}</DetailRow>
          <DetailRow label="Txn type">{tx.txType ?? "—"}</DetailRow>
        </dl>
      </SectionCard>

      <SectionCard title="Asset movements">
        <AssetMovementList tokenTransfers={data.tokenTransfers} nativeTransfer={data.nativeTransfer} nativeValue={tx.value} nativeSymbol={NATIVE_SYMBOL} from={tx.from} to={tx.to} />
      </SectionCard>

      <SectionCard title={`Event logs (${data.logs.length})`}>
        <EventLogViewer logs={data.logs} />
      </SectionCard>

      <SectionCard title="Input data">
        <div className="space-y-2 text-sm">
          <div className="flex items-center gap-2">
            <span className="text-xs uppercase text-muted-foreground">Method selector</span>
            <span className="font-mono">{tx.methodSelector ?? "—"}</span>
          </div>
          <div>
            <span className="text-xs uppercase text-muted-foreground">Raw calldata</span>
            <div className="mt-1 flex items-start gap-2">
              <pre className="max-h-40 flex-1 overflow-auto rounded bg-muted/40 p-2 font-mono text-[11px] break-all text-muted-foreground">{tx.input || "0x"}</pre>
              <CopyButton value={tx.input || "0x"} />
            </div>
          </div>
        </div>
      </SectionCard>

      {data.relatedEntities.length > 0 && (
        <SectionCard title="Related entities">
          <div className="flex flex-wrap gap-2">
            {data.relatedEntities.map((e) => (
              <span key={e.address} className="inline-flex items-center gap-2 rounded-lg border border-border bg-background/40 px-2.5 py-1.5">
                <AddressChip address={e.address} name={e.displayName} showCopy={false} />
                <EntityBadge type={e.entityType} />
              </span>
            ))}
          </div>
        </SectionCard>
      )}
    </div>
  );
}
