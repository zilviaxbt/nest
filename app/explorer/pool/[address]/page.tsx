import { notFound } from "next/navigation";
import Link from "next/link";
import { Waves } from "lucide-react";
import { explorerClient } from "@/lib/explorer/client";
import { formatAmount } from "@/lib/explorer/format";
import { SectionCard, ErrorState, DetailRow, StatCard } from "@/components/explorer/ui/primitives";
import { CopyAckButton } from "@/components/intel/CopyAckButton";
import { EntityBadge, LabelChip } from "@/components/explorer/ui/badges";
import { AddressChip } from "@/components/explorer/ui/AddressChip";
import { OpenInNestMapsButton } from "@/components/explorer/OpenInNestMapsButton";

export const dynamic = "force-dynamic";

const ADDRESS_RE = /^0x[a-fA-F0-9]{40}$/;

export default async function PoolPage({ params }: { params: Promise<{ address: string }> }) {
  const { address } = await params;
  if (!ADDRESS_RE.test(address)) notFound();

  const pool = await explorerClient.getPool(address);
  if (!pool) return <ErrorState title="Pool not found" description="This address is not indexed as a known liquidity pool." />;

  const pairLabel = `${pool.token0.symbol ?? "?"} / ${pool.token1.symbol ?? "?"}`;

  return (
    <div className="page-enter space-y-6">
      {/* Masthead — detail register: 20px title, chip row, mono identifier
          with copy-ack. Machined square icon tile; chrome speaks primary. */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded border border-border bg-primary/10 text-primary"><Waves className="h-5 w-5" /></span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-[20px] font-semibold leading-tight text-foreground">{pairLabel}</h1>
              <EntityBadge type="LIQUIDITY_POOL" />
              <span className="inline-flex h-6 items-center rounded border border-border bg-card/60 px-2 font-mono text-[11px] text-muted-foreground">{pool.version}</span>
            </div>
            <p className="mt-1 flex items-center gap-1 font-mono text-[13px] text-muted-foreground"><span className="break-all">{pool.address}</span><CopyAckButton variant="quiet" value={pool.address} /></p>
            {pool.labels.length > 0 && <div className="mt-2 flex flex-wrap gap-1.5">{pool.labels.map((l) => <LabelChip key={l.name} label={l} />)}</div>}
          </div>
        </div>
        <OpenInNestMapsButton address={address} mode="wallet" label="Investigate pool in Nest Maps" />
      </div>

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <StatCard label={`${pool.token0.symbol ?? "Token0"} reserve`} value={formatAmount(pool.reserve0, pool.token0.decimals ?? 18, 2)} />
        <StatCard label={`${pool.token1.symbol ?? "Token1"} reserve`} value={formatAmount(pool.reserve1, pool.token1.decimals ?? 18, 2)} />
        <StatCard label="Version" value={pool.version} />
        <StatCard label="Created block" value={pool.createdBlock.toLocaleString()} />
      </div>

      <SectionCard title="Pool details">
        <dl>
          <DetailRow label="Token 0"><AddressChip address={pool.token0.address} name={pool.token0.symbol} kind="token" /></DetailRow>
          <DetailRow label="Token 1"><AddressChip address={pool.token1.address} name={pool.token1.symbol} kind="token" /></DetailRow>
          <DetailRow label="Factory">{pool.factory ? <AddressChip address={pool.factory} kind="contract" /> : "—"}</DetailRow>
          <DetailRow label="Analytics"><Link href={`/token/${pool.token0.address}`} className="text-primary transition-colors hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50">Open token analytics →</Link></DetailRow>
        </dl>
      </SectionCard>
    </div>
  );
}
