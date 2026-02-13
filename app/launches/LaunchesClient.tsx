"use client";

import { useEffect, useState, useMemo } from "react";
import Image from "next/image";
import type { Launch } from "@/lib/types";
import { useTokenImages, type TokenImgInfo } from "@/lib/token-image-cache";

type LaunchMeta = {
  source: string;
  tableAvailable: boolean;
  tableEmpty: boolean;
  error?: string;
};

type TokenInfo = TokenImgInfo;

function toNum(v: string | number | null | undefined): number | null {
  if (v == null) return null;
  const n = typeof v === "string" ? parseFloat(v) : v;
  return Number.isNaN(n) ? null : n;
}

function launchDisplayName(launch: Launch): string {
  const typ = launch.selling_token_type;
  if (typ && typ !== "none" && typ !== "null") return typ;
  const col = launch.selling_token_collection;
  if (col && col !== "none" && col !== "null") return col;
  return "Unknown";
}

function launchAssetId(launch: Launch): string | null {
  const parts = [
    launch.selling_token_collection,
    launch.selling_token_category,
    launch.selling_token_type,
    launch.selling_token_additional_key,
  ];
  if (!parts[0]) return null;
  return parts.join("/");
}

function pumpUrl(launch: Launch): string {
  const type = launch.selling_token_type;
  if (type) return `https://pump.gala.com/token/${encodeURIComponent(type)}`;
  return "https://pump.gala.com";
}

function graduationProgress(launch: Launch): number | null {
  const maxSupply = toNum(launch.max_supply);
  const remaining = toNum(launch.selling_token_quantity);
  if (maxSupply == null || maxSupply <= 0 || remaining == null) return null;
  const sold = maxSupply - remaining;
  return Math.max(0, Math.min(100, (sold / maxSupply) * 100));
}

function statusLabel(status: string | null | undefined): string {
  if (!status) return "—";
  const s = status.toLowerCase();
  if (s === "ongoing") return "Live";
  if (s === "finished") return "Graduated";
  return status;
}

function statusStyle(status: string | null | undefined): { bg: string; text: string } {
  if (!status) return { bg: "bg-white/5", text: "text-muted-foreground" };
  const s = status.toLowerCase();
  if (s === "ongoing" || s === "active" || s === "live")
    return { bg: "bg-emerald-500/10", text: "text-emerald-400" };
  if (s === "finished" || s === "completed" || s === "ended")
    return { bg: "bg-white/5", text: "text-muted-foreground/60" };
  if (s === "upcoming")
    return { bg: "bg-amber-500/10", text: "text-amber-400" };
  return { bg: "bg-white/5", text: "text-muted-foreground" };
}

function formatSupply(n: number | null): string {
  if (n == null) return "—";
  if (n >= 1e6) return (n / 1e6).toFixed(2) + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(1) + "K";
  return n.toFixed(0);
}

function formatUsd(n: number | null): string {
  if (n == null || n === 0) return "—";
  if (n >= 1e9) return "$" + (n / 1e9).toFixed(2) + "B";
  if (n >= 1e6) return "$" + (n / 1e6).toFixed(2) + "M";
  if (n >= 1e3) return "$" + (n / 1e3).toFixed(1) + "K";
  if (n >= 1) return "$" + n.toFixed(2);
  if (n >= 0.0001) return "$" + n.toFixed(4);
  if (n > 0) return "$" + n.toFixed(6);
  return "—";
}

function TokenIcon({ name, imageUrl }: { name: string; imageUrl?: string | null }) {
  const [err, setErr] = useState(false);
  const letter = (name.slice(0, 1) || "?").toUpperCase();
  const hue = (name.charCodeAt(0) * 17) % 360;

  if (imageUrl && !err) {
    return (
      <Image
        src={imageUrl}
        alt={name}
        width={32}
        height={32}
        className="h-8 w-8 rounded-full object-cover shrink-0"
        onError={() => setErr(true)}
        unoptimized
      />
    );
  }
  return (
    <span
      className="inline-flex h-8 w-8 items-center justify-center rounded-full text-[11px] font-bold shrink-0"
      style={{ backgroundColor: `hsl(${hue} 25% 18%)`, color: `hsl(${hue} 40% 65%)` }}
    >
      {letter}
    </span>
  );
}

/* Thin inline progress bar for the table */
function ProgressBar({ percent }: { percent: number }) {
  const clamped = Math.max(0, Math.min(100, percent));
  return (
    <div className="w-full h-1.5 rounded-full overflow-hidden bg-white/[0.06]" title={`${clamped.toFixed(1)}% sold`}>
      <div
        className="h-full rounded-full transition-all duration-500"
        style={{
          width: `${clamped}%`,
          background: clamped >= 95
            ? "hsl(45 96% 50%)"
            : "hsl(45 96% 50% / 0.5)",
        }}
      />
    </div>
  );
}

function formatAge(ts: string | null | undefined): string {
  if (!ts) return "—";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "—";
  const diffMs = Date.now() - d.getTime();
  const mins = Math.floor(diffMs / 60000);
  if (mins < 1) return "now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 30) return `${days}d ago`;
  return `${Math.floor(days / 30)}mo ago`;
}

/* ─── Recent launches horizontal strip ─── */
function RecentLaunchesStrip({
  launches,
  images,
}: {
  launches: Launch[];
  images: Record<string, TokenInfo>;
}) {
  // Sort by created_at descending (newest first)
  const sorted = [...launches].sort((a, b) => {
    const ta = a.created_at ? new Date(a.created_at).getTime() : 0;
    const tb = b.created_at ? new Date(b.created_at).getTime() : 0;
    return tb - ta;
  });

  return (
    <section className="mb-3">
      <h3 className="text-xs font-semibold text-foreground uppercase tracking-wider mb-1.5">Newest Launches</h3>
      <div className="flex gap-2 overflow-x-auto pb-1 scrollbar-none">
        {sorted.slice(0, 20).map((launch, i) => {
          const name = launchDisplayName(launch);
          const assetId = launchAssetId(launch);
          const img = assetId ? images[assetId]?.image ?? null : null;
          const href = pumpUrl(launch);
          const age = formatAge(launch.created_at);

          return (
            <a
              key={i}
              href={href}
              target="_blank"
              rel="noopener noreferrer"
              className="group flex-shrink-0 flex items-center gap-2 rounded-lg px-2.5 py-1.5 bg-white/[0.025] border border-white/[0.04] hover:border-primary/20 hover:bg-white/[0.055] transition-all duration-150"
            >
              <TokenIcon name={name} imageUrl={img} />
              <div className="min-w-0">
                <span className="text-[11px] font-medium text-foreground/90 group-hover:text-primary transition-colors truncate block">
                  ${name}
                </span>
                <span className="text-[9px] text-muted-foreground/40 tabular-nums">{age}</span>
              </div>
            </a>
          );
        })}
      </div>
    </section>
  );
}

/** Estimate price from bonding curve: price = base_price * e^(exponent_factor * sold) 
 *  Result is in native token (GALA) units. */
function bondingCurvePrice(launch: Launch): number | null {
  const base = toNum(launch.base_price);
  const exp = toNum(launch.exponent_factor);
  const maxSupply = toNum(launch.max_supply);
  const remaining = toNum(launch.selling_token_quantity);
  if (base == null || exp == null || maxSupply == null || remaining == null) return null;
  if (base <= 0) return null;
  const sold = maxSupply - remaining;
  if (sold <= 0) return base;
  return base * Math.exp(exp * sold);
}

export function LaunchesClient() {
  const [launches, setLaunches] = useState<Launch[]>([]);
  const [loading, setLoading] = useState(true);
  const [meta, setMeta] = useState<LaunchMeta | null>(null);

  useEffect(() => {
    fetch("/api/launches")
      .then(async (r) => {
        if (!r.ok) return { launches: [] as Launch[], _meta: null };
        const data = await r.json();
        if (Array.isArray(data)) return { launches: data, _meta: null };
        return { launches: data.launches ?? [], _meta: data._meta ?? null };
      })
      .then(({ launches: list, _meta: m }) => {
        setLaunches(list);
        if (list.length === 0) {
          fetch("/api/launches?diagnostic=1")
            .then((r) => (r.ok ? r.json() : { _meta: null }))
            .then((d: { _meta?: LaunchMeta | null }) => setMeta(d._meta ?? null))
            .catch(() => setMeta(null));
        } else {
          setMeta(null);
        }
      })
      .catch(() => setLaunches([]))
      .finally(() => setLoading(false));
  }, []);

  // Shared global token image cache — includes GALA for bonding curve conversion
  const launchAssetIds = useMemo(() => {
    const ids = launches.map((l) => launchAssetId(l)).filter((id): id is string => id !== null);
    ids.push("GALA/Unit/none/none");
    return ids;
  }, [launches]);
  const images = useTokenImages(launchAssetIds);
  const galaPriceUsd = images["GALA/Unit/none/none"]?.price_usd ?? null;

  // Sort main table by progress descending (closest to graduating first)
  const sortedByProgress = [...launches].sort((a, b) => {
    const pa = graduationProgress(a) ?? -1;
    const pb = graduationProgress(b) ?? -1;
    return pb - pa;
  });

  if (loading) {
    return (
      <div className="overflow-x-auto rounded border border-border bg-card">
        <div className="space-y-0">
          {Array.from({ length: 12 }).map((_, i) => (
            <div key={i} className="h-10 animate-pulse border-b border-border bg-muted/20" />
          ))}
        </div>
      </div>
    );
  }

  if (launches.length === 0) {
    return (
      <div className="rounded-lg border border-border bg-card px-5 py-4 text-sm text-muted-foreground space-y-2">
        <p className="font-medium text-foreground">No launchpad tokens found</p>
        {meta && !meta.tableAvailable && meta.error && (
          <p>Launchpad table unavailable: <code className="text-xs break-all">{meta.error.slice(0, 200)}</code></p>
        )}
        {meta && meta.tableAvailable && meta.tableEmpty && (
          <p>The table <code className="bg-muted px-1 rounded">dim_gc_launchpad</code> exists but has no rows.</p>
        )}
        <p>
          Visit{" "}
          <a href="https://pump.gala.com" target="_blank" rel="noopener noreferrer" className="text-primary hover:underline">
            pump.gala.com
          </a>{" "}
          directly to browse active launches.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {/* Recently created strip */}
      <RecentLaunchesStrip launches={launches} images={images} />

      {/* Main table sorted by closest to graduating */}
      <h3 className="text-xs font-semibold text-foreground uppercase tracking-wider mb-1.5">Hottest Launches</h3>
      <div className="overflow-x-auto rounded border border-border bg-card">
        <table className="screener-table w-full text-[11px]">
          <thead>
            <tr className="border-b border-border">
              <th className="w-8 px-2 py-2 text-left text-[10px] font-medium text-muted-foreground uppercase tracking-wider whitespace-nowrap">#</th>
              <th className="px-2 py-2 text-left text-[10px] font-medium text-muted-foreground uppercase tracking-wider whitespace-nowrap">Token</th>
              <th className="px-2 py-2 text-left text-[10px] font-medium text-muted-foreground uppercase tracking-wider whitespace-nowrap" style={{ minWidth: 100 }}>Progress</th>
              <th className="px-2 py-2 text-center text-[10px] font-medium text-muted-foreground uppercase tracking-wider whitespace-nowrap">Status</th>
              <th className="px-2 py-2 text-right text-[10px] font-medium text-muted-foreground uppercase tracking-wider whitespace-nowrap">Price</th>
              <th className="px-2 py-2 text-right text-[10px] font-medium text-muted-foreground uppercase tracking-wider whitespace-nowrap">Mkt Cap</th>
              <th className="px-2 py-2 text-right text-[10px] font-medium text-muted-foreground uppercase tracking-wider whitespace-nowrap">Sold</th>
              <th className="px-2 py-2 text-right text-[10px] font-medium text-muted-foreground uppercase tracking-wider whitespace-nowrap">Max Supply</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {sortedByProgress.map((launch, idx) => {
            const name = launchDisplayName(launch);
            const assetId = launchAssetId(launch);
            const img = assetId ? images[assetId]?.image ?? null : null;
            const progress = graduationProgress(launch);
            const maxSupply = toNum(launch.max_supply);
            const remaining = toNum(launch.selling_token_quantity);
            const sold = maxSupply != null && remaining != null ? maxSupply - remaining : null;
            const href = pumpUrl(launch);
            const sLabel = statusLabel(launch.sale_status);
            const sStyle = statusStyle(launch.sale_status);
            // Price: try asset dispatcher first, then bonding curve estimate * GALA price
            let priceUsd = assetId ? images[assetId]?.price_usd ?? null : null;
            if ((priceUsd == null || priceUsd === 0) && galaPriceUsd != null) {
              const curvePrice = bondingCurvePrice(launch);
              if (curvePrice != null && curvePrice > 0) {
                priceUsd = curvePrice * galaPriceUsd;
              }
            }
            const mcap = priceUsd != null && priceUsd > 0 && maxSupply != null && maxSupply > 0
              ? priceUsd * maxSupply
              : null;

            return (
              <tr key={idx} className="group">
                <td className="px-2 py-3 text-muted-foreground/50 tabular-nums whitespace-nowrap">{idx + 1}</td>
                <td className="px-2 py-3 whitespace-nowrap">
                  <a
                    href={href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex items-center gap-2.5 group/token"
                  >
                    <TokenIcon name={name} imageUrl={img} />
                    <span className="font-medium text-foreground group-hover/token:text-primary transition-colors">
                      ${name}
                    </span>
                  </a>
                </td>
                {/* Progress bar + percentage */}
                <td className="px-2 py-3 whitespace-nowrap">
                  {progress !== null ? (
                    <div className="flex items-center gap-1.5">
                      <div className="w-[60px]">
                        <ProgressBar percent={progress} />
                      </div>
                      <span className={`text-[10px] tabular-nums shrink-0 ${progress >= 95 ? "text-primary font-semibold" : "text-foreground/70"}`}>
                        {progress.toFixed(1)}%
                      </span>
                    </div>
                  ) : (
                    <span className="text-muted-foreground/50">—</span>
                  )}
                </td>
                <td className="px-2 py-3 text-center whitespace-nowrap">
                  <span className={`text-[9px] font-medium px-1.5 py-[1px] rounded-full ${sStyle.bg} ${sStyle.text}`}>
                    {sLabel}
                  </span>
                </td>
                <td className="px-2 py-3 text-right tabular-nums whitespace-nowrap">
                  <span className={priceUsd != null ? "text-foreground" : "text-muted-foreground/50"}>
                    {formatUsd(priceUsd)}
                  </span>
                </td>
                <td className="px-2 py-3 text-right tabular-nums whitespace-nowrap">
                  <span className={mcap != null ? "text-foreground" : "text-muted-foreground/50"}>
                    {formatUsd(mcap)}
                  </span>
                </td>
                <td className="px-2 py-3 text-right tabular-nums text-muted-foreground/70 whitespace-nowrap">
                  {formatSupply(sold)}
                </td>
                <td className="px-2 py-3 text-right tabular-nums text-muted-foreground/70 whitespace-nowrap">
                  {formatSupply(maxSupply)}
                </td>
              </tr>
            );
          })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
