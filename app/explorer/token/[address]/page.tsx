import { notFound } from "next/navigation";
import Link from "next/link";
import Image from "next/image";
import { Coins, Images } from "lucide-react";
import { explorerClient } from "@/lib/explorer/client";
import { explorerFlags } from "@/lib/explorer/flags";
import { formatAmount, formatNumber, shortenHash } from "@/lib/explorer/format";
import { formatTokenId } from "@/lib/explorer/nft-display";
import type { NftCollectionDetail, NftTransferDto, Paginated, TokenDetail } from "@/lib/explorer/types";
import { SectionCard, ErrorState, StatCard, CursorPager } from "@/components/explorer/ui/primitives";
import { CopyButton } from "@/components/explorer/ui/CopyButton";
import { EntityBadge, LabelChip } from "@/components/explorer/ui/badges";
import { BlockAge } from "@/components/explorer/ui/BlockAge";
import { TimeModeHeader } from "@/components/explorer/ui/TimeModeHeader";
import { AddressChip } from "@/components/explorer/ui/AddressChip";
import { Tabs } from "@/components/explorer/ui/Tabs";
import { TokenHolders } from "@/components/explorer/TokenHolders";
import { OpenInNestMapsButton } from "@/components/explorer/OpenInNestMapsButton";
import { BubbleMapPanel } from "@/components/explorer/graph/BubbleMapPanel";

export const dynamic = "force-dynamic";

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
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-[11px] uppercase tracking-wide text-muted-foreground">
            <th className="pb-2 font-medium">Txn</th>
            <th className="pb-2 font-medium">From</th>
            <th className="pb-2 font-medium">To</th>
            <th className="pb-2 text-right font-medium">Amount</th>
            <th className="pb-2 font-medium"><TimeModeHeader /></th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border/50">
          {(transfers?.items ?? []).map((t) => (
            <tr key={`${t.txHash}-${t.logIndex}`} className="transition-colors hover:bg-accent/30">
              <td className="py-2.5"><Link href={`/explorer/tx/${t.txHash}`} className="font-mono text-primary hover:underline">{t.txHash.slice(0, 10)}…</Link></td>
              <td className="py-2.5"><AddressChip address={t.from} showCopy={false} /></td>
              <td className="py-2.5"><AddressChip address={t.to} showCopy={false} /></td>
              <td className="py-2.5 text-right tabular-nums">{formatAmount(t.amount, t.decimals ?? token.decimals)}</td>
              <td className="py-2.5 text-muted-foreground"><BlockAge ts={t.ts} /></td>
            </tr>
          ))}
        </tbody>
      </table>
      {/* Prefer the composite nextCursor: the bare block cursor skips a
          block's remainder when one block holds more transfers than a page. */}
      <CursorPager
        basePath={`/explorer/token/${address}`}
        nextCursor={transfers?.nextCursor ?? transfers?.cursor ?? null}
      />
    </div>
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-3">
          {token.logoUrl ? (
            <Image src={token.logoUrl} alt={token.symbol} width={44} height={44} className="h-11 w-11 rounded-full" unoptimized />
          ) : (
            <span className="flex h-11 w-11 items-center justify-center rounded-full bg-purple-500/10 text-purple-400"><Coins className="h-5 w-5" /></span>
          )}
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-lg font-bold text-foreground">{token.name || token.symbol}</h1>
              <span className="text-sm text-muted-foreground">{token.symbol}</span>
              <EntityBadge type="TOKEN" />
            </div>
            <p className="mt-1 flex items-center gap-1 font-mono text-sm text-muted-foreground">
              <span className="break-all">{token.address}</span>
              <CopyButton value={token.address} />
            </p>
            {token.labels.length > 0 && <div className="mt-2 flex flex-wrap gap-1.5">{token.labels.map((l) => <LabelChip key={l.name} label={l} />)}</div>}
          </div>
        </div>
        <div className="flex gap-2">
          <Link href={`/token/${token.address}`} className="inline-flex items-center rounded-lg border border-border px-3 py-1.5 text-sm text-foreground hover:bg-accent">Token analytics</Link>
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
                  <dl className="text-sm">
                    <div className="flex justify-between border-b border-border/50 py-2"><dt className="text-muted-foreground">Contract</dt><dd><AddressChip address={token.address} kind="contract" /></dd></div>
                    <div className="flex justify-between border-b border-border/50 py-2"><dt className="text-muted-foreground">Token standard</dt><dd>ERC-20</dd></div>
                    <div className="flex justify-between border-b border-border/50 py-2"><dt className="text-muted-foreground">Total supply</dt><dd className="tabular-nums">{token.totalSupply !== "0" ? `${formatAmount(token.totalSupply, token.decimals, 0)} ${token.symbol}` : "—"}</dd></div>
                    <div className="flex justify-between border-b border-border/50 py-2"><dt className="text-muted-foreground">Deployer</dt><dd>{token.deployer ? <AddressChip address={token.deployer} /> : "—"}</dd></div>
                    <div className="flex justify-between border-b border-border/50 py-2"><dt className="text-muted-foreground">Deployment tx</dt><dd>{token.deploymentTx ? <Link href={`/explorer/tx/${token.deploymentTx}`} className="font-mono text-primary hover:underline">{token.deploymentTx.slice(0, 10)}…</Link> : "—"}</dd></div>
                    <div className="flex justify-between border-b border-border/50 py-2"><dt className="text-muted-foreground">Creation block</dt><dd className="tabular-nums">{token.creationBlock != null ? <Link href={`/explorer/block/${token.creationBlock}`} className="text-primary hover:underline">{token.creationBlock.toLocaleString()}</Link> : "—"}</dd></div>
                    <div className="flex justify-between border-b border-border/50 py-2"><dt className="text-muted-foreground">First seen block</dt><dd className="tabular-nums"><Link href={`/explorer/block/${token.firstSeenBlock}`} className="text-primary hover:underline">{token.firstSeenBlock.toLocaleString()}</Link></dd></div>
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
                  <li key={p.address} className="flex items-center justify-between rounded-lg border border-border bg-background/40 px-3 py-2 text-sm">
                    <AddressChip address={p.address} kind="pool" />
                    <span className="text-xs text-muted-foreground">{p.version} · {p.factory ? `factory ${p.factory.slice(0, 8)}…` : ""}</span>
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
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-[11px] uppercase tracking-wide text-muted-foreground">
            <th className="pb-2 font-medium">Txn</th>
            <th className="pb-2 font-medium">Token ID</th>
            <th className="pb-2 font-medium">From</th>
            <th className="pb-2 font-medium">To</th>
            <th className="pb-2 font-medium">Type</th>
            <th className="pb-2 font-medium"><TimeModeHeader /></th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border/50">
          {(transfers?.items ?? []).map((t) => (
            <tr key={`${t.txHash}-${t.logIndex}`} className="transition-colors hover:bg-accent/30">
              <td className="py-2.5"><Link href={`/explorer/tx/${t.txHash}`} className="font-mono text-primary hover:underline">{shortenHash(t.txHash, 4)}</Link></td>
              <td className="py-2.5 font-mono tabular-nums" title={`Token ID ${t.tokenId}`}>#{formatTokenId(t.tokenId, 12)}</td>
              <td className="py-2.5"><AddressChip address={t.from} showCopy={false} /></td>
              <td className="py-2.5"><AddressChip address={t.to} showCopy={false} /></td>
              <td className="py-2.5">
                {t.isMint ? (
                  <span className="inline-flex items-center rounded-full bg-success/10 px-2 py-0.5 text-[10px] font-semibold uppercase text-success ring-1 ring-success/30">Mint</span>
                ) : t.isBurn ? (
                  <span className="inline-flex items-center rounded-full bg-destructive/10 px-2 py-0.5 text-[10px] font-semibold uppercase text-destructive ring-1 ring-destructive/30">Burn</span>
                ) : (
                  <span className="text-xs text-muted-foreground">Transfer</span>
                )}
              </td>
              <td className="py-2.5 text-muted-foreground"><BlockAge ts={t.ts} /></td>
            </tr>
          ))}
        </tbody>
      </table>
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
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-3">
          {token?.logoUrl ? (
            <Image src={token.logoUrl} alt={symbol ?? name} width={44} height={44} className="h-11 w-11 rounded-xl object-cover" unoptimized />
          ) : (
            <span className="flex h-11 w-11 items-center justify-center rounded-xl bg-purple-500/10 text-purple-400"><Images className="h-5 w-5" /></span>
          )}
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-lg font-bold text-foreground">{name}</h1>
              {symbol && <span className="text-sm text-muted-foreground">{symbol}</span>}
              <EntityBadge type="TOKEN" />
              <span className="rounded-full bg-purple-500/10 px-2 py-0.5 text-[10px] font-semibold uppercase text-purple-400 ring-1 ring-purple-500/30">
                {standardLabel}
              </span>
            </div>
            <p className="mt-1 flex items-center gap-1 font-mono text-sm text-muted-foreground">
              <span className="break-all">{collection.contract}</span>
              <CopyButton value={collection.contract} />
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
                <dl className="text-sm">
                  <div className="flex justify-between border-b border-border/50 py-2"><dt className="text-muted-foreground">Contract</dt><dd><AddressChip address={collection.contract} kind="contract" /></dd></div>
                  <div className="flex justify-between border-b border-border/50 py-2"><dt className="text-muted-foreground">Token standard</dt><dd>{standardLabel}</dd></div>
                  <div className="flex justify-between border-b border-border/50 py-2"><dt className="text-muted-foreground">Deployer</dt><dd>{token?.deployer ? <AddressChip address={token.deployer} /> : "—"}</dd></div>
                  <div className="flex justify-between border-b border-border/50 py-2"><dt className="text-muted-foreground">Deployment tx</dt><dd>{token?.deploymentTx ? <Link href={`/explorer/tx/${token.deploymentTx}`} className="font-mono text-primary hover:underline">{shortenHash(token.deploymentTx, 4)}</Link> : "—"}</dd></div>
                  <div className="flex justify-between border-b border-border/50 py-2"><dt className="text-muted-foreground">Creation block</dt><dd className="tabular-nums">{token?.creationBlock != null ? <Link href={`/explorer/block/${token.creationBlock}`} className="text-primary hover:underline">{token.creationBlock.toLocaleString()}</Link> : "—"}</dd></div>
                </dl>
              </SectionCard>
            ),
          },
        ]}
      />
    </div>
  );
}
