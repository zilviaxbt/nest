import type { Metadata } from "next";
import { notFound } from "next/navigation";
import Link from "next/link";
import { FileCode } from "lucide-react";
import { explorerClient } from "@/lib/explorer/client";
import { explorerFlags } from "@/lib/explorer/flags";
import { NATIVE_SYMBOL, shortenHash } from "@/lib/explorer/format";
import { holdingsTotalUsd } from "@/lib/explorer/holdings";
import { addressPageTitle } from "@/lib/explorer/profile-display";
import { SectionCard, ErrorState, DetailRow } from "@/components/explorer/ui/primitives";
import { CopyAckButton } from "@/components/intel/CopyAckButton";
import { EntityBadge } from "@/components/explorer/ui/badges";
import { AddressChip } from "@/components/explorer/ui/AddressChip";
import { Tabs } from "@/components/explorer/ui/Tabs";
import { TransactionTable } from "@/components/explorer/tables";
import { AddressHoldings } from "@/components/explorer/AddressHoldings";
import { OpenInNestMapsButton } from "@/components/explorer/OpenInNestMapsButton";
import { AddressHero } from "@/components/explorer/AddressHero";
import { NftGrid, NFT_PAGE_SIZE } from "@/components/explorer/NftGrid";
import nextDynamic from "next/dynamic";

export const dynamic = "force-dynamic";

// React Flow (~100KB gz plus its stylesheet) stays out of the route's initial
// JS: the relationship-graph chunk loads only when the tab actually renders —
// the same lazy-load treatment the pair page gives its graph panel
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

export async function generateMetadata({ params }: { params: Promise<{ address: string }> }): Promise<Metadata> {
  const { address } = await params;
  if (!ADDRESS_RE.test(address)) return {};
  const title = `${addressPageTitle(null, address, "Contract")} — Nest Explorer`;
  return { title, openGraph: { title } };
}

export default async function ContractPage({ params }: { params: Promise<{ address: string }> }) {
  const { address } = await params;
  if (!ADDRESS_RE.test(address)) notFound();

  // Contracts hold ETH and ERC-20 balances just like wallets (routers, lockers,
  // treasuries), so the balance hero + holdings view are shared with the
  // address page: getAddress supplies the wallet-shaped facts (native balance,
  // first/last seen, counterparties) that the contract DTO doesn't carry.
  const [contract, addr, txs, holdings, nfts, graph] = await Promise.all([
    explorerClient.getContract(address),
    explorerClient.getAddress(address),
    explorerClient.addressTransactions(address, "all", 30),
    explorerClient.addressTokens(address, 100),
    explorerClient.addressNfts(address, NFT_PAGE_SIZE),
    explorerFlags.graph ? explorerClient.addressGraph(address, "all", 40) : Promise.resolve(null),
  ]);

  if (!contract) return <ErrorState title="Contract not found" description="This address is not indexed as a contract, or is invalid." />;

  const overview = (
    <div className="space-y-6">
      {!contract.verified && (
        // Attention voice — the ember (--heat), never raw amber.
        <div className="rounded border border-heat/30 bg-heat/[0.06] px-4 py-3 text-[13px]">
          <span className="font-medium text-heat">Unverified contract.</span>{" "}
          <span className="text-muted-foreground">No verified source is available. Decoded read/write interaction is limited to indexed events and known selectors.</span>
        </div>
      )}
      <SectionCard title="Contract details">
        <dl>
          <DetailRow label="Type"><EntityBadge type={contract.entityType} /></DetailRow>
          <DetailRow label="Creator">{contract.creator ? <AddressChip address={contract.creator} /> : "—"}</DetailRow>
          <DetailRow label="Creation tx">{contract.creationTx ? <Link href={`/explorer/tx/${contract.creationTx}`} title={contract.creationTx} className="font-mono text-primary transition-colors hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50">{shortenHash(contract.creationTx, 8)}</Link> : "—"}</DetailRow>
          <DetailRow label="Creation block">{contract.creationBlock != null ? <Link href={`/explorer/block/${contract.creationBlock}`} className="num text-primary transition-colors hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50">{contract.creationBlock.toLocaleString()}</Link> : "—"}</DetailRow>
          <DetailRow label="Bytecode hash">
            {contract.bytecodeHash ? (
              <span className="inline-flex items-center gap-1">
                <span className="font-mono text-xs" title={contract.bytecodeHash}>{shortenHash(contract.bytecodeHash, 12)}</span>
                <CopyAckButton variant="quiet" value={contract.bytecodeHash} label="Copy bytecode hash" />
              </span>
            ) : (
              "—"
            )}
          </DetailRow>
          <DetailRow label="Proxy">{contract.isProxy ? "Yes" : "No"}</DetailRow>
          <DetailRow label="Implementation">{contract.implementation ? <AddressChip address={contract.implementation} kind="contract" /> : "—"}</DetailRow>
          <DetailRow label="Token standard">{contract.tokenStandard ?? "—"}</DetailRow>
        </dl>
      </SectionCard>
    </div>
  );

  // One symbol for hero and tables alike — the address page does the same.
  const sym = addr?.nativeSymbol || NATIVE_SYMBOL;

  return (
    <div className="page-enter space-y-6">
      {/* Masthead — detail register: 20px title, mono identifier + copy-ack. */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded border border-border bg-primary/10 text-primary"><FileCode className="h-5 w-5" /></span>
          <div className="min-w-0">
            <h1 className="text-[20px] font-semibold leading-tight text-foreground">{addr?.displayName ?? "Contract"}</h1>
            <p className="mt-1 flex items-center gap-1 font-mono text-[13px] text-muted-foreground"><span className="break-all">{contract.address}</span><CopyAckButton variant="quiet" value={contract.address} /></p>
          </div>
        </div>
        <OpenInNestMapsButton address={address} mode="wallet" />
      </div>

      <AddressHero
        nativeSymbol={sym}
        nativeBalance={addr?.nativeBalance ?? null}
        nativeUsd={addr?.nativeUsd ?? null}
        holdingsCount={holdings?.tokens.length ?? 0}
        holdingsUsd={holdings ? holdingsTotalUsd(holdings.tokens) : null}
        transactionCount={contract.transactionCount}
        uniqueCounterparties={addr?.uniqueCounterparties ?? null}
        createdContracts={addr?.createdContracts ?? null}
        firstSeenTs={addr?.firstSeenTs ?? null}
        lastSeenTs={addr?.lastSeenTs ?? null}
        entityType={contract.entityType}
        riskLevel={addr?.riskLevel}
        labels={contract.labels}
        tabsId="contract-tabs"
        contract={{
          creator: contract.creator,
          creationTx: contract.creationTx,
          isProxy: contract.isProxy,
          tokenStandard: contract.tokenStandard,
          verified: contract.verified,
        }}
      />

      <div id="contract-tabs" className="scroll-mt-20">
      <Tabs
        // Land on Transactions: the hero above already shows the Overview tab's
        // headline facts (creator, creation tx, badges) — opening Overview by
        // default rendered them twice at first paint. Raw details stay one click
        // away, nothing removed.
        initial="txns"
        tabs={[
          { id: "overview", label: "Overview", content: overview },
          { id: "txns", label: "Transactions", count: txs?.items.length, content: <TransactionTable transactions={txs?.items ?? []} showBlock nativeSymbol={sym} /> },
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
          ...(explorerFlags.graph ? [{ id: "rel", label: "Relationships", content: <RelationshipGraphPanel address={address} mode="wallet" initialGraph={graph} /> }] : []),
        ]}
      />
      </div>
    </div>
  );
}
