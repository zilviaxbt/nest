import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Wallet, FileCode } from "lucide-react";
import { explorerClient } from "@/lib/explorer/client";
import { explorerFlags } from "@/lib/explorer/flags";
import { holdingsTotalUsd } from "@/lib/explorer/holdings";
import { addressPageTitle } from "@/lib/explorer/profile-display";
import { getProfile } from "@/lib/profile/store";
import type { PublicProfile } from "@/lib/profile/types";
import { SectionCard, ErrorState } from "@/components/explorer/ui/primitives";
import { CopyAckButton } from "@/components/intel/CopyAckButton";
import { Tabs } from "@/components/explorer/ui/Tabs";
import { TransactionTable, TransferTable } from "@/components/explorer/tables";
import { CounterpartyTable } from "@/components/explorer/CounterpartyTable";
import { AddressHoldings } from "@/components/explorer/AddressHoldings";
import { ActivityTimeline } from "@/components/explorer/ActivityTimeline";
import { OpenInNestMapsButton } from "@/components/explorer/OpenInNestMapsButton";
import { AddressBackfillBanner } from "@/components/explorer/AddressBackfillBanner";
import { AddressHero } from "@/components/explorer/AddressHero";
import { NftGrid, NFT_PAGE_SIZE } from "@/components/explorer/NftGrid";
import nextDynamic from "next/dynamic";

export const dynamic = "force-dynamic";

// React Flow (~100KB gz plus its stylesheet) stays out of the route's initial
// JS: the relationship-graph chunk streams in after first paint — the same
// lazy-load treatment the pair page gives its graph panel
// (app/pair/[pairAddress]/PairDetailClient.tsx). Aliased import because the
// segment config above already owns the name `dynamic`.
const RelationshipGraphPanel = nextDynamic(
  () =>
    import("@/components/explorer/graph/RelationshipGraphPanel").then(
      (m) => m.RelationshipGraphPanel,
    ),
  { loading: () => <div className="skeleton h-[400px] w-full rounded-lg" /> },
);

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

  // Fetch failure ≠ nonexistence: every syntactically valid address is a real
  // page (zero balance, no history — like any block explorer), so a backend
  // error must say "couldn't load", never "not found". The claimed-identity
  // flow depends on this: a wallet with no Robinhood history can hold a
  // username, and its page must be reachable by everyone.
  if (!detail)
    return (
      <ErrorState
        title="Could not load this address right now"
        description="The indexer did not answer. The address is valid — try again shortly."
      />
    );

  const needsBackfill = detail.transactionCount === 0 && !detail.firstSeenTs;
  const backfill = detail.backfill;

  const sym = detail.nativeSymbol || "ETH";
  const Icon = detail.isContract ? FileCode : Wallet;

  const timeline = (
    <ActivityTimeline address={address} transactions={txs?.items ?? []} transfers={transfers?.items ?? []} nativeSymbol={sym} />
  );

  return (
    <div className="page-enter space-y-6">
      {/* Masthead — the pair-page voice at the detail register: 20px Satoshi
          600 title, the mono identifier with copy-ack beneath, chip rows in
          the hero. Square icon tile: chrome is machined, not a market object. */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded border border-border bg-primary/10 text-primary"><Icon className="h-5 w-5" /></span>
          <div className="min-w-0">
            {/* The claimed profile name wins the page heading — it is what the
                browser tab shows too (generateMetadata above). */}
            <h1 className="text-[20px] font-semibold leading-tight text-foreground">{profile?.displayName ?? detail.displayName ?? (detail.isContract ? "Contract" : "Wallet")}</h1>
            <p className="mt-1 flex items-center gap-1 font-mono text-[13px] text-muted-foreground">
              <span className="break-all">{detail.address}</span>
              <CopyAckButton variant="quiet" value={detail.address} />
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
            content: <TransferTable transfers={transfers?.items ?? []} lead="token" />,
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
