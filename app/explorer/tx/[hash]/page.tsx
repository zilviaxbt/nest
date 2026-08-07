import { explorerClient } from "@/lib/explorer/client";
import { formatNative, formatNumber, formatTimestamp, NATIVE_SYMBOL } from "@/lib/explorer/format";
import { SectionCard, ErrorState, DetailRow } from "@/components/explorer/ui/primitives";
import { CopyAckButton } from "@/components/intel/CopyAckButton";
import { AddressChip } from "@/components/explorer/ui/AddressChip";
import { BlockAge } from "@/components/explorer/ui/BlockAge";
import { StatusBadge, MethodBadge, EntityBadge, LabelChip } from "@/components/explorer/ui/badges";
import { TransactionFlow } from "@/components/explorer/TransactionFlow";
import { TxSummary, CollapsibleCard } from "@/components/explorer/TxSummary";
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
  const movementCount = data.tokenTransfers.length + (tx.value !== "0" ? 1 : 0);

  return (
    <div className="page-enter space-y-6">
      {/* Masthead — detail register: 20px title, mono identifier + copy-ack. */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-[20px] font-semibold leading-tight text-foreground">Transaction</h1>
          <p className="mt-1 flex items-center gap-1 font-mono text-[13px] text-muted-foreground">
            <span className="break-all">{tx.hash}</span>
            <CopyAckButton variant="quiet" value={tx.hash} />
          </p>
        </div>
        <OpenInNestMapsButton address={tx.from} mode="wallet" label="Investigate in Nest Maps" />
      </div>

      {/* Human-first summary: the action headline, failure never buried. */}
      <TxSummary
        from={tx.from}
        fromName={tx.entityFrom.displayName}
        to={tx.to}
        toName={tx.entityTo?.displayName}
        createdContract={tx.createdContract}
        methodName={tx.methodName}
        category={tx.category}
        value={tx.value}
        fee={fee}
        status={tx.status}
        error={tx.error}
        ts={tx.ts}
        tokenTransfers={data.tokenTransfers}
        nativeSymbol={NATIVE_SYMBOL}
      />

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

      <CollapsibleCard title="Asset movements" count={movementCount} defaultOpen>
        <AssetMovementList tokenTransfers={data.tokenTransfers} nativeTransfer={data.nativeTransfer} nativeValue={tx.value} nativeSymbol={NATIVE_SYMBOL} from={tx.from} to={tx.to} />
      </CollapsibleCard>

      <CollapsibleCard title="Transaction details" defaultOpen>
        <dl>
          <DetailRow label="Status"><StatusBadge status={tx.status} /></DetailRow>
          {tx.error && <DetailRow label="Revert reason"><span className="font-mono text-destructive">{tx.error}</span></DetailRow>}
          <DetailRow label="Block"><Link href={`/explorer/block/${tx.blockNumber}`} className="num text-primary transition-colors hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50">{tx.blockNumber.toLocaleString()}</Link></DetailRow>
          <DetailRow label="Timestamp"><span className="num"><BlockAge ts={tx.ts} /> · {formatTimestamp(tx.ts)}</span></DetailRow>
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
          <DetailRow label="Value"><span className="num">{formatNative(tx.value, NATIVE_SYMBOL, 6)}</span></DetailRow>
          <DetailRow label="Transaction fee"><span className="num">{fee ? formatNative(fee, NATIVE_SYMBOL, 8) : "—"}</span></DetailRow>
          <DetailRow label="Gas used"><span className="num">{tx.gasUsed ? formatNumber(Number(tx.gasUsed), 0) : "—"}</span></DetailRow>
          <DetailRow label="Gas price"><span className="num">{tx.effectiveGasPrice ? `${formatNumber(Number(tx.effectiveGasPrice) / 1e9, 4)} Gwei` : "—"}</span></DetailRow>
          <DetailRow label="Nonce"><span className="num">{tx.nonce ?? "—"}</span></DetailRow>
          <DetailRow label="Txn type"><span className="num">{tx.txType ?? "—"}</span></DetailRow>
        </dl>
      </CollapsibleCard>

      <CollapsibleCard title="Event logs" count={data.logs.length}>
        <EventLogViewer logs={data.logs} />
      </CollapsibleCard>

      <CollapsibleCard title="Input data">
        <div className="space-y-2 text-sm">
          <div className="flex items-center gap-2">
            <span className="terminal-title">Method selector</span>
            <span className="font-mono text-[13px]">{tx.methodSelector ?? "—"}</span>
          </div>
          <div>
            <span className="terminal-title">Raw calldata</span>
            <div className="mt-1 flex items-start gap-2">
              <pre className="max-h-40 flex-1 overflow-auto rounded bg-muted/40 p-2 font-mono text-[11px] break-all text-muted-foreground">{tx.input || "0x"}</pre>
              <CopyAckButton variant="quiet" value={tx.input || "0x"} label="Copy calldata" />
            </div>
          </div>
        </div>
      </CollapsibleCard>

      {data.relatedEntities.length > 0 && (
        <SectionCard title="Related entities">
          <div className="flex flex-wrap gap-2">
            {data.relatedEntities.map((e) => (
              <span key={e.address} className="inline-flex items-center gap-2 rounded border border-border bg-background/40 px-2.5 py-1.5">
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
