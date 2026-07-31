import { notFound } from "next/navigation";
import Link from "next/link";
import { FileCode } from "lucide-react";
import { explorerClient } from "@/lib/explorer/client";
import { explorerFlags } from "@/lib/explorer/flags";
import { SectionCard, ErrorState, DetailRow, StatCard } from "@/components/explorer/ui/primitives";
import { CopyButton } from "@/components/explorer/ui/CopyButton";
import { EntityBadge, LabelChip } from "@/components/explorer/ui/badges";
import { AddressChip } from "@/components/explorer/ui/AddressChip";
import { Tabs } from "@/components/explorer/ui/Tabs";
import { TransactionTable } from "@/components/explorer/tables";
import { AddressHoldings } from "@/components/explorer/AddressHoldings";
import { RelationshipGraphPanel } from "@/components/explorer/graph/RelationshipGraphPanel";
import { OpenInNestMapsButton } from "@/components/explorer/OpenInNestMapsButton";

export const dynamic = "force-dynamic";

const ADDRESS_RE = /^0x[a-fA-F0-9]{40}$/;

export default async function ContractPage({ params }: { params: Promise<{ address: string }> }) {
  const { address } = await params;
  if (!ADDRESS_RE.test(address)) notFound();

  // Contracts hold ERC-20 balances just like wallets (routers, lockers,
  // treasuries), so the holdings view is shared with the address page.
  const [contract, txs, holdings, graph] = await Promise.all([
    explorerClient.getContract(address),
    explorerClient.addressTransactions(address, "all", 30),
    explorerClient.addressTokens(address, 100),
    explorerFlags.graph ? explorerClient.addressGraph(address, "all", 40) : Promise.resolve(null),
  ]);

  if (!contract) return <ErrorState title="Contract not found" description="This address is not indexed as a contract, or is invalid." />;

  const overview = (
    <div className="space-y-6">
      {!contract.verified && (
        <div className="rounded-lg border border-yellow-500/30 bg-yellow-500/5 px-4 py-3 text-sm text-yellow-300">
          No verified source is available for this contract. Decoded read/write interaction is limited to indexed events and known selectors.
        </div>
      )}
      <SectionCard title="Contract details">
        <dl>
          <DetailRow label="Type"><EntityBadge type={contract.entityType} /></DetailRow>
          <DetailRow label="Creator">{contract.creator ? <AddressChip address={contract.creator} /> : "—"}</DetailRow>
          <DetailRow label="Creation tx">{contract.creationTx ? <Link href={`/explorer/tx/${contract.creationTx}`} className="font-mono text-primary hover:underline">{contract.creationTx.slice(0, 12)}…</Link> : "—"}</DetailRow>
          <DetailRow label="Creation block">{contract.creationBlock != null ? <Link href={`/explorer/block/${contract.creationBlock}`} className="text-primary hover:underline">{contract.creationBlock.toLocaleString()}</Link> : "—"}</DetailRow>
          <DetailRow label="Bytecode hash"><span className="font-mono break-all text-xs">{contract.bytecodeHash ?? "—"}</span></DetailRow>
          <DetailRow label="Proxy">{contract.isProxy ? "Yes" : "No"}</DetailRow>
          <DetailRow label="Implementation">{contract.implementation ? <AddressChip address={contract.implementation} kind="contract" /> : "—"}</DetailRow>
          <DetailRow label="Token standard">{contract.tokenStandard ?? "—"}</DetailRow>
        </dl>
      </SectionCard>
    </div>
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-3">
          <span className="flex h-11 w-11 items-center justify-center rounded-xl bg-purple-500/10 text-purple-400"><FileCode className="h-5 w-5" /></span>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-lg font-bold text-foreground">Contract</h1>
              <EntityBadge type={contract.entityType} />
              {contract.isProxy && <span className="rounded-full bg-fuchsia-500/10 px-2 py-0.5 text-[10px] font-semibold uppercase text-fuchsia-400 ring-1 ring-fuchsia-500/30">Proxy</span>}
            </div>
            <p className="mt-1 flex items-center gap-1 font-mono text-sm text-muted-foreground"><span className="break-all">{contract.address}</span><CopyButton value={contract.address} /></p>
            {contract.labels.length > 0 && <div className="mt-2 flex flex-wrap gap-1.5">{contract.labels.map((l) => <LabelChip key={l.name} label={l} />)}</div>}
          </div>
        </div>
        <OpenInNestMapsButton address={address} mode="wallet" />
      </div>

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <StatCard label="Transactions" value={contract.transactionCount.toLocaleString()} />
        <StatCard label="Verified" value={contract.verified ? "Yes" : "No"} />
        <StatCard label="Proxy" value={contract.isProxy ? "Yes" : "No"} />
        <StatCard label="Token" value={contract.tokenStandard ?? "—"} />
      </div>

      <Tabs
        tabs={[
          { id: "overview", label: "Overview", content: overview },
          { id: "txns", label: "Transactions", count: txs?.items.length, content: <TransactionTable transactions={txs?.items ?? []} showBlock /> },
          {
            id: "holdings",
            label: "Holdings",
            count: holdings?.tokens.length,
            content: holdings ? <AddressHoldings data={holdings} /> : <ErrorState title="Holdings unavailable" description="Could not load token balances from the backend." />,
          },
          ...(explorerFlags.graph ? [{ id: "rel", label: "Relationships", content: <RelationshipGraphPanel address={address} mode="wallet" initialGraph={graph} /> }] : []),
        ]}
      />
    </div>
  );
}
