import { notFound } from "next/navigation";
import Link from "next/link";
import Image from "next/image";
import { Images } from "lucide-react";
import { explorerClient } from "@/lib/explorer/client";
import { explorerFlags } from "@/lib/explorer/flags";
import { formatAmount, formatNumber, shortenAddress, shortenHash } from "@/lib/explorer/format";
import type { NftCollectionDetail, NftTransferDto, Paginated, TokenDetail } from "@/lib/explorer/types";
import { SectionCard, ErrorState, StatCard, CursorPager, DetailRow } from "@/components/explorer/ui/primitives";
import { CopyAckButton } from "@/components/intel/CopyAckButton";
import { EntityBadge, LabelChip } from "@/components/explorer/ui/badges";
import { BlockAge } from "@/components/explorer/ui/BlockAge";
import { AddressChip } from "@/components/explorer/ui/AddressChip";
import { Tabs } from "@/components/explorer/ui/Tabs";
import { NftTransferTable, TransferTable } from "@/components/explorer/tables";
import { TokenHolders } from "@/components/explorer/TokenHolders";
import { OpenInNestMapsButton } from "@/components/explorer/OpenInNestMapsButton";
import nextDynamic from "next/dynamic";

export const dynamic = "force-dynamic";

// React Flow (~100KB gz plus its stylesheet) stays out of the route's initial
// JS: the bubble-map chunk loads only when the tab actually renders — the same
// lazy-load treatment the pair page gives this exact panel
// (app/pair/[pairAddress]/PairDetailClient.tsx). Aliased import because the
// segment config above already owns the name `dynamic`.
const BubbleMapPanel = nextDynamic(
  () =>
    import("@/components/explorer/graph/BubbleMapPanel").then((m) => m.BubbleMapPanel),
  { loading: () => <div className="skeleton h-[460px] w-full rounded-lg" /> },
);

const ADDRESS_RE = /^0x[a-fA-F0-9]{40}$/;
// Legacy bare block number OR the composite "block:logIndex" nextCursor.
const CURSOR_RE = /^\d+(?::\d+)?$/;

export default async function TokenPage({
  params,
  searchParams,
}: {
  params: Promise<{ address: string }>;
  searchParams: Promise<{ cursor?: string }>;
}) {
  const { address } = await params;
  if (!ADDRESS_RE.test(address)) notFound();
  const { cursor: rawCursor } = await searchParams;
  const cursor = rawCursor && CURSOR_RE.test(rawCursor) ? rawCursor : undefined;

  // nftCollection is the NFT authority: non-null → render the collection
  // view instead of pretending this is an ERC-20. It nulls for real ERC-20s
  // AND on backends that predate the endpoint, so the ERC-20 path below is the
  // graceful default either way.
  const [token, transfers, holders, collection, nftTransfers, bubbleMap] = await Promise.all([
    explorerClient.getToken(address),
    explorerClient.tokenTransfers(address, 30, cursor),
    explorerClient.tokenHolders(address, 50),
    explorerClient.nftCollection(address),
    explorerClient.nftCollectionTransfers(address, 30, cursor),
    explorerFlags.graph ? explorerClient.tokenBubbleMap(address, 60) : Promise.resolve(null),
  ]);

  if (collection) {
    return (
      <NftCollectionView
        collection={collection}
        token={token}
        transfers={nftTransfers}
        address={address}
        paged={Boolean(cursor)}
      />
    );
  }

  if (!token) return <ErrorState title="Token not found" description="This token contract is not indexed yet, or the address is invalid." />;

  const transfersTable = (
    <div>
      <TransferTable transfers={transfers?.items ?? []} lead="tx" fallbackDecimals={token.decimals} />
      {/* Prefer the composite nextCursor: the bare block cursor skips a
          block's remainder when one block holds more transfers than a page. */}
      <CursorPager
        basePath={`/explorer/token/${address}`}
        nextCursor={transfers?.nextCursor ?? transfers?.cursor ?? null}
      />
    </div>
  );

  return (
    <div className="page-enter space-y-6">
      {/* Masthead — the pair-masthead voice at the detail register: round
          market-object avatar, 20px title, mono symbol, chip row, mono
          identifier + copy-ack. */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          {token.logoUrl ? (
            <Image src={token.logoUrl} alt={token.symbol} width={40} height={40} className="h-10 w-10 shrink-0 rounded-full object-cover" unoptimized />
          ) : (
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-muted text-sm font-bold text-muted-foreground">
              {(token.symbol || "?").slice(0, 1).toUpperCase()}
            </span>
          )}
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-[20px] font-semibold leading-tight text-foreground">{token.name || token.symbol}</h1>
              <span className="font-mono text-[13px] text-muted-foreground">{token.symbol}</span>
              <EntityBadge type="TOKEN" />
            </div>
            <p className="mt-1 flex items-center gap-1 font-mono text-[13px] text-muted-foreground">
              <span className="break-all">{token.address}</span>
              <CopyAckButton variant="quiet" value={token.address} />
            </p>
            {token.labels.length > 0 && <div className="mt-2 flex flex-wrap gap-1.5">{token.labels.map((l) => <LabelChip key={l.name} label={l} />)}</div>}
          </div>
        </div>
        <div className="flex gap-2">
          <Link
            href={`/token/${token.address}`}
            className="inline-flex h-9 items-center rounded border border-border bg-secondary/50 px-4 text-[13px] font-medium text-foreground transition-colors duration-150 hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            Token analytics
          </Link>
          <OpenInNestMapsButton address={address} mode="token" />
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 lg:grid-cols-6">
        {/* The tokens table stores "0" for unknown supply — render an em dash, not a fake zero. */}
        <StatCard label="Total supply" value={token.totalSupply !== "0" ? formatAmount(token.totalSupply, token.decimals, 0) : "—"} />
        <StatCard label="Holders" value={token.holderCount.toLocaleString()} />
        <StatCard label="Transfers" value={formatNumber(token.transferCount, 0)} />
        <StatCard label="Decimals" value={token.decimals} />
        <StatCard label="Pools" value={token.pools.length} />
        <StatCard
          label="Created"
          value={token.creationTs ? <BlockAge ts={token.creationTs} /> : token.deploymentTx ? "Yes" : "—"}
        />
      </div>

      <Tabs
        // A pager navigation carries ?cursor= — land on the transfers tab the
        // pager belongs to instead of resetting to the overview.
        initial={cursor ? "transfers" : undefined}
        tabs={[
          {
            id: "overview",
            label: "Overview",
            content: (
              <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
                <SectionCard title="Holder distribution">
                  {holders ? <TokenHolders data={holders} /> : <ErrorState />}
                </SectionCard>
                <SectionCard title="Details">
                  <dl>
                    <DetailRow label="Contract"><AddressChip address={token.address} kind="contract" /></DetailRow>
                    <DetailRow label="Token standard">ERC-20</DetailRow>
                    <DetailRow label="Total supply"><span className="num">{token.totalSupply !== "0" ? `${formatAmount(token.totalSupply, token.decimals, 0)} ${token.symbol}` : "—"}</span></DetailRow>
                    <DetailRow label="Deployer">{token.deployer ? <AddressChip address={token.deployer} /> : "—"}</DetailRow>
                    <DetailRow label="Deployment tx">{token.deploymentTx ? <Link href={`/explorer/tx/${token.deploymentTx}`} title={token.deploymentTx} className="font-mono text-primary transition-colors hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50">{shortenHash(token.deploymentTx, 6)}</Link> : "—"}</DetailRow>
                    <DetailRow label="Creation block">{token.creationBlock != null ? <Link href={`/explorer/block/${token.creationBlock}`} className="num text-primary transition-colors hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50">{token.creationBlock.toLocaleString()}</Link> : "—"}</DetailRow>
                    <DetailRow label="First seen block"><Link href={`/explorer/block/${token.firstSeenBlock}`} className="num text-primary transition-colors hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50">{token.firstSeenBlock.toLocaleString()}</Link></DetailRow>
                  </dl>
                </SectionCard>
              </div>
            ),
          },
          { id: "transfers", label: "Transfers", count: transfers?.items.length, content: transfersTable },
          { id: "holders", label: "Holders", count: holders?.holders.length, content: holders ? <TokenHolders data={holders} /> : <ErrorState /> },
          {
            id: "pools",
            label: "Pools",
            count: token.pools.length,
            content: token.pools.length ? (
              <ul className="space-y-2">
                {token.pools.map((p) => (
                  <li key={p.address} className="flex items-center justify-between gap-3 rounded border border-border bg-background/40 px-3 py-2 text-[13px]">
                    <AddressChip address={p.address} kind="pool" />
                    <span className="font-mono text-[11px] text-muted-foreground">
                      {p.version}
                      {p.factory ? <> · factory <span title={p.factory}>{shortenAddress(p.factory, 4)}</span></> : null}
                    </span>
                  </li>
                ))}
              </ul>
            ) : <ErrorState title="No pools" description="No liquidity pools indexed for this token." />,
          },
          ...(explorerFlags.graph
            ? [{
                id: "bubble-map",
                label: "Bubble Map",
                content: <BubbleMapPanel address={address} initialGraph={bubbleMap} height={460} />,
              }]
            : []),
        ]}
      />
    </div>
  );
}

/**
 * NFT collection view: collection stats (holders / tokens / transfers)
 * and an NFT-transfers tab. ERC-20 concepts (supply, decimals, pools, balance
 * holders) do not apply and are not faked. `token` is enrichment only — many
 * collections have no row in the ERC-20 tokens table. `standard` comes from
 * the backend (older backends omit it → ERC-721, the only standard they index).
 */
function NftCollectionView({
  collection,
  token,
  transfers,
  address,
  paged,
}: {
  collection: NftCollectionDetail;
  token: TokenDetail | null;
  transfers: Paginated<NftTransferDto> | null;
  address: string;
  paged: boolean;
}) {
  const name = collection.name?.trim() || token?.name || "NFT Collection";
  const symbol = collection.symbol?.trim() || token?.symbol || null;
  const labels = token?.labels ?? [];
  const standardLabel = collection.standard === "erc1155" ? "ERC-1155" : "ERC-721";

  const transfersTable = transfers?.items.length || paged ? (
    <div>
      <NftTransferTable transfers={transfers?.items ?? []} />
      {/* Prefer the composite nextCursor: the bare block cursor skips a
          block's remainder when one block holds more transfers than a page
          (exactly the mint-burst case NFT collections hit). */}
      <CursorPager
        basePath={`/explorer/token/${address}`}
        nextCursor={transfers?.nextCursor ?? transfers?.cursor ?? null}
      />
    </div>
  ) : (
    <ErrorState
      title="No transfers"
      description={
        collection.standard === "erc1155"
          ? "This collection's ERC-1155 activity is indexed as holder balances; the per-collection transfer list covers ERC-721 transfers only for now."
          : "No ERC-721 transfers indexed for this collection yet."
      }
    />
  );

  return (
    <div className="page-enter space-y-6">
      {/* Masthead — detail register; the collection logo is a market object
          (round), the standard rides a neutral chip. */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          {token?.logoUrl ? (
            <Image src={token.logoUrl} alt={symbol ?? name} width={40} height={40} className="h-10 w-10 shrink-0 rounded-full object-cover" unoptimized />
          ) : (
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground"><Images className="h-5 w-5" /></span>
          )}
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-[20px] font-semibold leading-tight text-foreground">{name}</h1>
              {symbol && <span className="font-mono text-[13px] text-muted-foreground">{symbol}</span>}
              <EntityBadge type="TOKEN" />
              <span className="inline-flex h-6 items-center rounded border border-border bg-card/60 px-2 font-mono text-[11px] text-muted-foreground">
                {standardLabel}
              </span>
            </div>
            <p className="mt-1 flex items-center gap-1 font-mono text-[13px] text-muted-foreground">
              <span className="break-all">{collection.contract}</span>
              <CopyAckButton variant="quiet" value={collection.contract} />
            </p>
            {labels.length > 0 && <div className="mt-2 flex flex-wrap gap-1.5">{labels.map((l) => <LabelChip key={l.name} label={l} />)}</div>}
          </div>
        </div>
        <OpenInNestMapsButton address={address} mode="token" />
      </div>

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <StatCard label="Holders" value={collection.holderCount.toLocaleString()} hint="unique owners" />
        <StatCard label="Tokens" value={collection.tokenCount.toLocaleString()} hint="indexed token IDs" />
        <StatCard label="Transfers" value={formatNumber(collection.transferCount, 0)} />
        <StatCard
          label="Created"
          value={token?.creationTs ? <BlockAge ts={token.creationTs} /> : token?.deploymentTx ? "Yes" : "—"}
        />
      </div>

      <Tabs
        initial="transfers"
        tabs={[
          { id: "transfers", label: "NFT Transfers", count: transfers?.items.length, content: transfersTable },
          {
            id: "overview",
            label: "Details",
            content: (
              <SectionCard title="Details">
                <dl>
                  <DetailRow label="Contract"><AddressChip address={collection.contract} kind="contract" /></DetailRow>
                  <DetailRow label="Token standard">{standardLabel}</DetailRow>
                  <DetailRow label="Deployer">{token?.deployer ? <AddressChip address={token.deployer} /> : "—"}</DetailRow>
                  <DetailRow label="Deployment tx">{token?.deploymentTx ? <Link href={`/explorer/tx/${token.deploymentTx}`} title={token.deploymentTx} className="font-mono text-primary transition-colors hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50">{shortenHash(token.deploymentTx, 6)}</Link> : "—"}</DetailRow>
                  <DetailRow label="Creation block">{token?.creationBlock != null ? <Link href={`/explorer/block/${token.creationBlock}`} className="num text-primary transition-colors hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50">{token.creationBlock.toLocaleString()}</Link> : "—"}</DetailRow>
                </dl>
              </SectionCard>
            ),
          },
        ]}
      />
    </div>
  );
}
