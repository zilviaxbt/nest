import { notFound } from "next/navigation";
import Link from "next/link";
import Image from "next/image";
import { Coins } from "lucide-react";
import { explorerClient } from "@/lib/explorer/client";
import { explorerFlags } from "@/lib/explorer/flags";
import { formatAmount, formatNumber } from "@/lib/explorer/format";
import { SectionCard, ErrorState, StatCard } from "@/components/explorer/ui/primitives";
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

export default async function TokenPage({ params }: { params: Promise<{ address: string }> }) {
  const { address } = await params;
  if (!ADDRESS_RE.test(address)) notFound();

  const [token, transfers, holders, bubbleMap] = await Promise.all([
    explorerClient.getToken(address),
    explorerClient.tokenTransfers(address, 30),
    explorerClient.tokenHolders(address, 50),
    explorerFlags.graph ? explorerClient.tokenBubbleMap(address, 60) : Promise.resolve(null),
  ]);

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
