import { notFound } from "next/navigation";
import { Wallet, FileCode } from "lucide-react";
import { explorerClient } from "@/lib/explorer/client";
import { explorerFlags } from "@/lib/explorer/flags";
import { formatNative, formatTimestamp, formatAmount } from "@/lib/explorer/format";
import { SectionCard, ErrorState, StatCard } from "@/components/explorer/ui/primitives";
import { CopyButton } from "@/components/explorer/ui/CopyButton";
import { EntityBadge, RiskBadge, LabelChip } from "@/components/explorer/ui/badges";
import { BlockAge } from "@/components/explorer/ui/BlockAge";
import { Tabs } from "@/components/explorer/ui/Tabs";
import { TransactionTable } from "@/components/explorer/tables";
import { CounterpartyTable } from "@/components/explorer/CounterpartyTable";
import { AddressHoldings } from "@/components/explorer/AddressHoldings";
import { ActivityTimeline } from "@/components/explorer/ActivityTimeline";
import { OpenInNestMapsButton } from "@/components/explorer/OpenInNestMapsButton";
import { RelationshipGraphPanel } from "@/components/explorer/graph/RelationshipGraphPanel";
import { AddressChip } from "@/components/explorer/ui/AddressChip";
import { AddressBackfillBanner } from "@/components/explorer/AddressBackfillBanner";

export const dynamic = "force-dynamic";

const ADDRESS_RE = /^0x[a-fA-F0-9]{40}$/;

export default async function AddressPage({ params }: { params: Promise<{ address: string }> }) {
  const { address } = await params;
  if (!ADDRESS_RE.test(address)) notFound();

  const [detail, txs, transfers, counterparties, holdings, graph] = await Promise.all([
    explorerClient.getAddress(address),
    explorerClient.addressTransactions(address, "all", 30),
    explorerClient.addressTransfers(address, 30),
    explorerClient.addressCounterparties(address, 25),
    explorerClient.addressTokens(address, 100),
    explorerFlags.graph ? explorerClient.addressGraph(address, "all", 40) : Promise.resolve(null),
  ]);

  if (!detail) return <ErrorState title="Address not found" description="Could not load address data from the backend." />;

  const needsBackfill = detail.transactionCount === 0 && !detail.firstSeenTs;
  const backfill = detail.backfill;

  const sym = detail.nativeSymbol || "ETH";
  const Icon = detail.isContract ? FileCode : Wallet;

  const timeline = (
    <ActivityTimeline address={address} transactions={txs?.items ?? []} transfers={transfers?.items ?? []} nativeSymbol={sym} />
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-3">
          <span className="flex h-11 w-11 items-center justify-center rounded-xl bg-primary/10 text-primary"><Icon className="h-5 w-5" /></span>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-lg font-bold text-foreground">{detail.displayName ?? (detail.isContract ? "Contract" : "Wallet")}</h1>
              <EntityBadge type={detail.entityType} />
              <RiskBadge level={detail.riskLevel} />
            </div>
            <p className="mt-1 flex items-center gap-1 font-mono text-sm text-muted-foreground">
              <span className="break-all">{detail.address}</span>
              <CopyButton value={detail.address} />
            </p>
            {detail.labels.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {detail.labels.map((l) => <LabelChip key={l.name} label={l} />)}
              </div>
            )}
          </div>
        </div>
        <OpenInNestMapsButton address={address} mode="wallet" />
      </div>

      <AddressBackfillBanner address={address} needsBackfill={needsBackfill} initial={backfill} />

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4 lg:grid-cols-6">
        <StatCard label={`${sym} balance`} value={detail.nativeBalance != null ? formatNative(detail.nativeBalance, sym, 4) : "—"} accent="primary" />
        <StatCard label="Transactions" value={detail.transactionCount.toLocaleString()} />
        <StatCard label="Counterparties" value={detail.uniqueCounterparties.toLocaleString()} />
        <StatCard label="Contracts made" value={detail.createdContracts.toLocaleString()} />
        <StatCard label="First seen" value={detail.firstSeenTs ? <BlockAge ts={detail.firstSeenTs} /> : "—"} hint={detail.firstSeenTs ? formatTimestamp(detail.firstSeenTs) : undefined} />
        <StatCard label="Last active" value={detail.lastSeenTs ? <BlockAge ts={detail.lastSeenTs} /> : "—"} />
      </div>

      {explorerFlags.graph && (
        <SectionCard title="Counterparty relationships">
          <RelationshipGraphPanel address={address} mode="wallet" initialGraph={graph} />
        </SectionCard>
      )}

      <Tabs
        tabs={[
          { id: "activity", label: "Activity", content: timeline },
          { id: "txns", label: "Transactions", count: txs?.items.length, content: <TransactionTable transactions={txs?.items ?? []} showBlock nativeSymbol={sym} /> },
          {
            id: "transfers",
            label: "Token Transfers",
            count: transfers?.items.length,
            content: (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-left text-[11px] uppercase tracking-wide text-muted-foreground">
                      <th className="pb-2 font-medium">Token</th>
                      <th className="pb-2 font-medium">From</th>
                      <th className="pb-2 font-medium">To</th>
                      <th className="pb-2 text-right font-medium">Amount</th>
                      <th className="pb-2 font-medium">Age</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border/50">
                    {(transfers?.items ?? []).map((t) => (
                      <tr key={`${t.txHash}-${t.logIndex}`} className="hover:bg-accent/30">
                        <td className="py-2.5"><AddressChip address={t.token} name={t.symbol ?? undefined} kind="token" showCopy={false} /></td>
                        <td className="py-2.5"><AddressChip address={t.from} showCopy={false} /></td>
                        <td className="py-2.5"><AddressChip address={t.to} showCopy={false} /></td>
                        <td className="py-2.5 text-right tabular-nums">{formatAmount(t.amount, t.decimals)}</td>
                        <td className="py-2.5 text-muted-foreground"><BlockAge ts={t.ts} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ),
          },
          {
            id: "holdings",
            label: "Holdings",
            count: holdings?.tokens.length,
            content: holdings ? <AddressHoldings data={holdings} /> : <ErrorState title="Holdings unavailable" description="Could not load token balances from the backend." />,
          },
          { id: "counterparties", label: "Counterparties", count: counterparties?.items.length, content: <CounterpartyTable items={counterparties?.items ?? []} nativeSymbol={sym} /> },
        ]}
      />
    </div>
  );
}
