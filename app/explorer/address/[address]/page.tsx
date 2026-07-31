import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Wallet, FileCode } from "lucide-react";
import { explorerClient } from "@/lib/explorer/client";
import { explorerFlags } from "@/lib/explorer/flags";
import { formatAmount } from "@/lib/explorer/format";
import { holdingsTotalUsd } from "@/lib/explorer/holdings";
import { addressPageTitle } from "@/lib/explorer/profile-display";
import { getProfile } from "@/lib/profile/store";
import type { PublicProfile } from "@/lib/profile/types";
import { SectionCard, ErrorState } from "@/components/explorer/ui/primitives";
import { CopyButton } from "@/components/explorer/ui/CopyButton";
import { BlockAge } from "@/components/explorer/ui/BlockAge";
import { TimeModeHeader } from "@/components/explorer/ui/TimeModeHeader";
import { Tabs } from "@/components/explorer/ui/Tabs";
import { TransactionTable } from "@/components/explorer/tables";
import { CounterpartyTable } from "@/components/explorer/CounterpartyTable";
import { AddressHoldings } from "@/components/explorer/AddressHoldings";
import { ActivityTimeline } from "@/components/explorer/ActivityTimeline";
import { OpenInNestMapsButton } from "@/components/explorer/OpenInNestMapsButton";
import { RelationshipGraphPanel } from "@/components/explorer/graph/RelationshipGraphPanel";
import { AddressChip } from "@/components/explorer/ui/AddressChip";
import { AddressBackfillBanner } from "@/components/explorer/AddressBackfillBanner";
import { AddressHero } from "@/components/explorer/AddressHero";
import { NftGrid, NFT_PAGE_SIZE } from "@/components/explorer/NftGrid";

export const dynamic = "force-dynamic";

const ADDRESS_RE = /^0x[a-fA-F0-9]{40}$/;

/** Profile lookup that never crashes the page (store/Redis hiccups → null). */
async function getProfileSafe(address: string): Promise<PublicProfile | null> {
  try {
    return await getProfile(address);
  } catch {
    return null;
  }
}

/**
 * Claimed addresses are titled "DisplayName (0x1234…abcd)" so profiles are
 * findable by name in search engines and shared links; unclaimed addresses
 * keep the plain shortened-address title.
 */
export async function generateMetadata({ params }: { params: Promise<{ address: string }> }): Promise<Metadata> {
  const { address } = await params;
  if (!ADDRESS_RE.test(address)) return {};
  const profile = await getProfileSafe(address);
  const title = `${addressPageTitle(profile?.displayName, address)} — Nest Explorer`;
  const description = profile?.bio?.trim() || undefined;
  return { title, description, openGraph: { title, description } };
}

export default async function AddressPage({ params }: { params: Promise<{ address: string }> }) {
  const { address } = await params;
  if (!ADDRESS_RE.test(address)) notFound();

  const [detail, txs, transfers, counterparties, holdings, nfts, profile, graph] = await Promise.all([
    explorerClient.getAddress(address),
    explorerClient.addressTransactions(address, "all", 30),
    explorerClient.addressTransfers(address, 30),
    explorerClient.addressCounterparties(address, 25),
    explorerClient.addressTokens(address, 100),
    explorerClient.addressNfts(address, NFT_PAGE_SIZE),
    getProfileSafe(address),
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
            {/* The claimed profile name wins the page heading — it is what the
                browser tab shows too (generateMetadata above). */}
            <h1 className="text-lg font-bold text-foreground">{profile?.displayName ?? detail.displayName ?? (detail.isContract ? "Contract" : "Wallet")}</h1>
            <p className="mt-1 flex items-center gap-1 font-mono text-sm text-muted-foreground">
              <span className="break-all">{detail.address}</span>
              <CopyButton value={detail.address} />
            </p>
          </div>
        </div>
        <OpenInNestMapsButton address={address} mode="wallet" />
      </div>

      <AddressBackfillBanner address={address} needsBackfill={needsBackfill} initial={backfill} />

      <AddressHero
        nativeSymbol={sym}
        nativeBalance={detail.nativeBalance}
        nativeUsd={detail.nativeUsd ?? null}
        holdingsCount={holdings?.tokens.length ?? 0}
        holdingsUsd={holdings ? holdingsTotalUsd(holdings.tokens) : null}
        transactionCount={detail.transactionCount}
        uniqueCounterparties={detail.uniqueCounterparties}
        createdContracts={detail.createdContracts}
        firstSeenTs={detail.firstSeenTs}
        lastSeenTs={detail.lastSeenTs}
        entityType={detail.entityType}
        riskLevel={detail.riskLevel}
        labels={detail.labels}
        tabsId="address-tabs"
        profile={profile}
      />

      {explorerFlags.graph && (
        <SectionCard title="Counterparty relationships">
          <RelationshipGraphPanel address={address} mode="wallet" initialGraph={graph} />
        </SectionCard>
      )}

      <div id="address-tabs" className="scroll-mt-20">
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
                      <th className="pb-2 font-medium"><TimeModeHeader /></th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border/50">
                    {(transfers?.items ?? []).map((t) => (
                      <tr key={`${t.txHash}-${t.logIndex}`} className="transition-colors hover:bg-accent/30">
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
          {
            id: "nfts",
            label: "NFTs",
            count: nfts?.total,
            content: nfts ? <NftGrid address={address} initial={nfts} /> : <ErrorState title="NFTs unavailable" description="Could not load the NFT index from the backend." />,
          },
          { id: "counterparties", label: "Counterparties", count: counterparties?.items.length, content: <CounterpartyTable items={counterparties?.items ?? []} nativeSymbol={sym} /> },
        ]}
      />
      </div>
    </div>
  );
}
