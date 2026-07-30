"use client";

import { useEffect, useState, useMemo, useCallback } from "react";
import Image from "next/image";
import type { Launch } from "@/lib/types";
import { useTokenImages, type TokenImgInfo } from "@/lib/token-image-cache";
import { isTokenNameTrending } from "@/lib/trending";

/* ─── Types ─── */
type LaunchMeta = { source: string; tableAvailable: boolean; tableEmpty: boolean; error?: string };
type TokenInfo = TokenImgInfo;

/* ─── Helpers ─── */
function toNum(v: string | number | null | undefined): number | null {
  if (v == null) return null;
  const n = typeof v === "string" ? parseFloat(v) : v;
  return Number.isNaN(n) ? null : n;
}

function launchDisplayName(launch: Launch): string {
  const typ = launch.selling_token_type;
  if (typ && typ !== "none" && typ !== "null") return typ;
  const col = launch.selling_token_collection;
  if (col && col !== "none" && col !== "null") {
    if (/^0x[a-fA-F0-9]{40}$/.test(col)) return col.slice(0, 6) + "…" + col.slice(-4);
    return col;
  }
  return "Unknown";
}

function launchAssetId(launch: Launch): string | null {
  const token = (launch as { token_address?: string }).token_address;
  if (token && /^0x[a-fA-F0-9]{40}$/.test(token)) return token;
  const col = launch.selling_token_collection;
  if (col && /^0x[a-fA-F0-9]{40}$/.test(col)) return col;
  return null;
}

function launchHref(launch: Launch): string {
  const pair = (launch as { pair_href?: string }).pair_href;
  if (pair) return pair;
  const pool = (launch as { pool_address?: string }).pool_address ?? launch.vault_address;
  if (pool) return `/pair/${pool}`;
  return (launch as { launchpad_url?: string }).launchpad_url || "https://fun.noxa.fi/rh";
}

function graduationTarget(launch: Launch): number {
  const t = toNum((launch as { graduation_target?: number }).graduation_target);
  return t != null && t > 0 ? t : 4.2;
}

function graduationProgress(launch: Launch): number | null {
  const cached = toNum((launch as { graduation_progress?: number }).graduation_progress);
  if (cached != null) return cached;
  if (launch.sale_status?.toLowerCase() === "finished") return 100;
  const currentPool = toNum(launch.native_token_quantity);
  if (currentPool == null) return null;
  return Math.max(0, Math.min(100, (currentPool / graduationTarget(launch)) * 100));
}

function launchPriceUsd(launch: Launch): number | null {
  return toNum((launch as { price_usd?: number }).price_usd);
}

function launchMcapUsd(launch: Launch): number | null {
  return toNum((launch as { market_cap_usd?: number }).market_cap_usd);
}

function launchImageUrl(launch: Launch): string | null {
  return (launch as { image_url?: string | null }).image_url ?? null;
}

function statusLabel(s: string | null | undefined): string {
  if (!s) return "—";
  const l = s.toLowerCase();
  if (l === "ongoing") return "In Progress";
  if (l === "finished") return "Graduated";
  if (l === "upcoming") return "Upcoming";
  return s;
}

function formatEth(n: number | null): string {
  if (n == null || !Number.isFinite(n)) return "—";
  if (n >= 1e3) return n.toFixed(1) + "K";
  if (n >= 1) return n.toFixed(3);
  if (n >= 0.0001) return n.toFixed(4);
  return n.toFixed(6);
}

function formatUsd(n: number | null): string {
  if (n == null || n === 0 || !Number.isFinite(n)) return "—";
  if (n >= 1e9) return "$" + (n / 1e9).toFixed(2) + "B";
  if (n >= 1e6) return "$" + (n / 1e6).toFixed(2) + "M";
  if (n >= 1e3) return "$" + (n / 1e3).toFixed(1) + "K";
  if (n >= 1) return "$" + n.toFixed(2);
  if (n >= 0.0001) return "$" + n.toFixed(4);
  if (n > 0) return "$" + n.toFixed(6);
  return "—";
}

function formatAge(ts: string | null | undefined): string {
  if (!ts) return "";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "";
  const diffMs = Date.now() - d.getTime();
  const mins = Math.floor(diffMs / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 30) return `${days}d ago`;
  return `${Math.floor(days / 30)}mo ago`;
}

/* ─── Token Image Component ─── */
function TokenImg({ name, url, size = 40 }: { name: string; url?: string | null; size?: number }) {
  const [err, setErr] = useState(false);
  const letter = (name.slice(0, 1) || "?").toUpperCase();
  const hue = (name.charCodeAt(0) * 17) % 360;
  if (url && !err) {
    return (
      <Image
        src={url} alt={name} width={size} height={size} unoptimized
        className="rounded-full object-cover shrink-0"
        style={{ width: size, height: size }}
        onError={() => setErr(true)}
      />
    );
  }
  return (
    <span
      className="inline-flex items-center justify-center rounded-full font-bold shrink-0"
      style={{ width: size, height: size, fontSize: size * 0.35, backgroundColor: `hsl(${hue} 25% 18%)`, color: `hsl(${hue} 40% 65%)` }}
    >
      {letter}
    </span>
  );
}

/* ─── Gradient progress bar ─── */
function GradientBar({ percent, height = 6 }: { percent: number; height?: number }) {
  const c = Math.max(0, Math.min(100, percent));
  return (
    <div className="w-full rounded-full overflow-hidden bg-white/[0.06]" style={{ height }}>
      <div
        className="h-full rounded-full transition-all duration-700"
        style={{
          width: `${c}%`,
          background: c >= 80
            ? "linear-gradient(90deg, hsl(45 96% 50%), hsl(30 100% 55%))"
            : c >= 40
              ? "linear-gradient(90deg, hsl(45 96% 50% / 0.7), hsl(45 96% 50%))"
              : "linear-gradient(90deg, hsl(45 96% 50% / 0.3), hsl(45 96% 50% / 0.6))",
        }}
      />
    </div>
  );
}

/* ─── Stat card for the overview widget ─── */
function StatCard({ label, value, sub, accent }: { label: string; value: string; sub?: string; accent?: "emerald" | "amber" }) {
  const valueColor = accent === "emerald" ? "text-emerald-400" : accent === "amber" ? "text-amber-400" : "text-foreground";
  return (
    <div className="rounded-md border border-white/[0.06] bg-white/[0.02] px-2.5 py-1.5 flex items-center gap-2">
      <div className="min-w-0">
        <div className="text-[7px] text-muted-foreground/50 uppercase tracking-widest font-medium leading-none">{label}</div>
        <div className={`text-sm font-bold tabular-nums leading-tight mt-0.5 ${valueColor}`}>{value}</div>
      </div>
      {sub && <div className="text-[8px] text-muted-foreground/40 tabular-nums whitespace-nowrap">{sub}</div>}
    </div>
  );
}

/* ─── Featured card (image-rich launchpad style) ─── */
function LaunchCard({
  launch, images, rank,
}: {
  launch: Launch; images: Record<string, TokenInfo>; rank: number;
}) {
  const name = launchDisplayName(launch);
  const assetId = launchAssetId(launch);
  const img = launchImageUrl(launch) ?? (assetId ? images[assetId]?.image ?? null : null);
  const progress = graduationProgress(launch);
  const nativePool = toNum(launch.native_token_quantity);
  const href = launchHref(launch);
  const external = href.startsWith("http");
  const age = formatAge(launch.created_at ?? launch.updated_at);
  const owner = launch.sale_owner;
  const shortOwner = owner ? (owner.length > 20 ? owner.slice(0, 8) + ".." + owner.slice(-4) : owner) : null;

  let priceUsd = launchPriceUsd(launch);
  if (priceUsd == null || priceUsd === 0) {
    priceUsd = assetId ? images[assetId]?.price_usd ?? null : null;
  }
  if (priceUsd != null && !Number.isFinite(priceUsd)) priceUsd = null;
  const mcap = launchMcapUsd(launch);

  return (
    <a
      href={href}
      {...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})}
      className="group relative flex flex-col rounded-xl overflow-hidden border border-white/[0.06] hover:border-primary/60 bg-gradient-to-b from-white/[0.03] to-transparent transition-all duration-200 hover:scale-[1.03] hover:brightness-110 hover:bg-white/[0.06]"
      style={{ transition: "all 0.2s, box-shadow 0.2s" }}
      onMouseEnter={(e) => { e.currentTarget.style.boxShadow = "0 0 20px 4px hsl(var(--primary) / 0.3), 0 0 40px 8px hsl(var(--primary) / 0.15)"; }}
      onMouseLeave={(e) => { e.currentTarget.style.boxShadow = "none"; }}
    >
      {/* Rank badge */}
      <div className="absolute top-1.5 left-1.5 z-10 h-4 w-4 flex items-center justify-center rounded-full bg-black/60 backdrop-blur text-[8px] font-bold text-white/60">
        {rank}
      </div>
      {/* Token image hero — image fills the card */}
      <div className="relative w-full aspect-[1/1] bg-black/20 overflow-hidden">
        {img ? (
          <Image
            src={img} alt={name} fill unoptimized
            className="object-cover"
            onError={(e) => { (e.target as HTMLImageElement).style.display = "none"; }}
          />
        ) : (
          <div className="absolute inset-0 flex items-center justify-center">
            <TokenImg name={name} url={null} size={64} />
          </div>
        )}
        <div className="absolute inset-0 bg-gradient-to-t from-black/70 via-black/10 to-transparent" />
        {/* Status pill */}
        <div className="absolute top-1.5 right-1.5">
          <span className={`text-[7px] font-semibold px-1 py-[1px] rounded-full backdrop-blur ${
            launch.sale_status?.toLowerCase() === "ongoing" ? "bg-emerald-500/20 text-emerald-300" :
            launch.sale_status?.toLowerCase() === "finished" ? "bg-green-500/20 text-green-300" :
            "bg-amber-500/20 text-amber-300"
          }`}>
            {statusLabel(launch.sale_status)}
          </span>
        </div>
        {/* Bottom overlay info */}
        <div className="absolute bottom-0 left-0 right-0 px-2 pb-1.5 pt-5">
          <div className="text-[11px] font-bold text-white group-hover:text-primary transition-colors truncate">${name}</div>
          {shortOwner && (
            <div className="text-[7px] text-white/35 truncate">by {shortOwner}</div>
          )}
        </div>
      </div>
      {/* Bottom data section */}
      <div className="px-1.5 py-1 space-y-0.5">
        {/* Progress */}
        {progress !== null && (
          <div>
            <div className="flex justify-between items-center">
              <span className="text-[7px] text-muted-foreground/50 uppercase tracking-wider">Progress</span>
              <span className={`text-[9px] font-semibold tabular-nums ${progress >= 80 ? "text-amber-400" : "text-foreground/80"}`}>
                {progress.toFixed(1)}%
              </span>
            </div>
            <GradientBar percent={progress} height={3} />
          </div>
        )}
        {/* Stats row */}
        <div className="grid grid-cols-2 gap-x-1.5">
          <div>
            <div className="text-[6px] text-muted-foreground/40 uppercase tracking-wider">Price</div>
            <div className="text-[9px] font-medium tabular-nums text-foreground/90">{formatUsd(priceUsd)}</div>
          </div>
          <div className="text-right">
            <div className="text-[6px] text-muted-foreground/40 uppercase tracking-wider">Mkt Cap</div>
            <div className="text-[9px] font-medium tabular-nums text-foreground/90">{formatUsd(mcap)}</div>
          </div>
        </div>
        {(nativePool != null || age) && (
          <div className="flex justify-between text-[7px] text-muted-foreground/40">
            <span>{nativePool != null ? `${formatEth(nativePool)} ETH` : ""}</span>
            <span>{age}</span>
          </div>
        )}
      </div>
    </a>
  );
}

/* ─── Main Component ─── */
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

  const launchAssetIds = useMemo(() => {
    return launches.map((l) => launchAssetId(l)).filter((id): id is string => id !== null);
  }, [launches]);
  const images = useTokenImages(launchAssetIds);

  // Active launches sorted by progress
  const hotLaunches = useMemo(
    () =>
      [...launches]
        .filter((l) => {
          const s = l.sale_status?.toLowerCase();
          return s === "ongoing" || s === "active" || s === "live";
        })
        .sort((a, b) => (graduationProgress(b) ?? 0) - (graduationProgress(a) ?? 0)),
    [launches]
  );

  // Recent launches sorted by time
  const recentLaunches = useMemo(
    () =>
      [...launches].sort((a, b) => {
        const ta = new Date(a.created_at ?? a.updated_at ?? 0).getTime() || 0;
        const tb = new Date(b.created_at ?? b.updated_at ?? 0).getTime() || 0;
        return tb - ta;
      }),
    [launches]
  );

  // ─── Hide graduated toggle ───
  const [hideGraduated, setHideGraduated] = useState(false);

  // All sorted by progress for the table
  const allSorted = useMemo(
    () => {
      const filtered = hideGraduated
        ? launches.filter((l) => l.sale_status?.toLowerCase() !== "finished")
        : launches;
      return [...filtered].sort((a, b) => (graduationProgress(b) ?? -1) - (graduationProgress(a) ?? -1));
    },
    [launches, hideGraduated]
  );

  // ─── Pagination for All Launches table ───
  const PAGE_SIZE = 50;
  const [currentPage, setCurrentPage] = useState(1);
  const totalPages = Math.max(1, Math.ceil(allSorted.length / PAGE_SIZE));
  // Reset to page 1 if data changes and current page is out of range
  useEffect(() => {
    if (currentPage > totalPages) setCurrentPage(1);
  }, [totalPages, currentPage]);
  const pagedLaunches = useMemo(
    () => allSorted.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE),
    [allSorted, currentPage]
  );
  const handlePrevPage = useCallback(() => setCurrentPage((p) => Math.max(1, p - 1)), []);
  const handleNextPage = useCallback(() => setCurrentPage((p) => Math.min(totalPages, p + 1)), [totalPages]);

  // ─── Aggregate stats ───
  const stats = useMemo(() => {
    const total = launches.length;
    const active = launches.filter((l) => l.sale_status?.toLowerCase() === "ongoing").length;
    const graduated = launches.filter((l) => l.sale_status?.toLowerCase() === "finished").length;
    const upcoming = launches.filter((l) => l.sale_status?.toLowerCase() === "upcoming").length;

    let totalEthLocked = 0;
    let totalMcap = 0;
    let progressSum = 0;
    let progressCount = 0;
    const creators = new Set<string>();

    for (const l of launches) {
      const pool = toNum(l.native_token_quantity);
      if (pool != null && pool > 0) totalEthLocked += pool;

      const p = graduationProgress(l);
      if (p != null) { progressSum += p; progressCount++; }

      if (l.sale_owner) creators.add(l.sale_owner);

      const mcap = launchMcapUsd(l);
      if (mcap != null && Number.isFinite(mcap) && mcap > 0) totalMcap += mcap;
    }

    const avgProgress = progressCount > 0 ? progressSum / progressCount : 0;
    const gradRate = total > 0 ? (graduated / total) * 100 : 0;

    return { total, active, graduated, upcoming, totalEthLocked, avgProgress, totalMcap, creators: creators.size, gradRate };
  }, [launches]);

  /* ─── Loading skeleton ─── */
  if (loading) {
    return (
      <div className="space-y-6">
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-3">
          {Array.from({ length: 6 }).map((_, i) => (
            <div key={i} className="aspect-square rounded-xl animate-pulse bg-white/[0.03]" />
          ))}
        </div>
        <div className="space-y-0">
          {Array.from({ length: 8 }).map((_, i) => (
            <div key={i} className="h-12 animate-pulse border-b border-border bg-muted/10" />
          ))}
        </div>
      </div>
    );
  }

  /* ─── Empty state ─── */
  if (launches.length === 0) {
    return (
      <div className="rounded-xl border border-border bg-card px-6 py-8 text-center space-y-3">
        <p className="font-medium text-foreground">No launchpad tokens found</p>
        <p className="text-xs text-muted-foreground">
          Scanning NOXA Fun launches on Robinhood. Check{" "}
          <a href="https://fun.noxa.fi/rh" target="_blank" rel="noopener noreferrer" className="underline hover:text-foreground">
            fun.noxa.fi/rh
          </a>
          {" "}or set <code className="bg-muted px-1 rounded">LAUNCH_FACTORY_ADDRESS</code>.
        </p>
        {meta && meta.error && (
          <p className="text-xs text-muted-foreground">Error: {meta.error.slice(0, 200)}</p>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* ─── Launchpad Overview Stats ─── */}
      <section>
        <div className="flex items-center gap-2 mb-1.5">
          <h2 className="text-xs font-bold text-foreground uppercase tracking-wider">Launchpad Overview</h2>
          <a
            href="https://fun.noxa.fi/rh"
            target="_blank"
            rel="noopener noreferrer"
            className="text-[10px] text-muted-foreground/50 hover:text-foreground transition-colors"
          >
            NOXA Fun →
          </a>
        </div>
        <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-6 gap-2">
          <StatCard label="Total Shown" value={stats.total.toString()} />
          <StatCard label="Active" value={stats.active.toString()} accent="emerald" />
          <StatCard label="Graduated" value={stats.graduated.toString()} accent="amber" sub={`${stats.gradRate.toFixed(0)}% grad rate`} />
          <StatCard
            label="ETH in Pools"
            value={formatEth(stats.totalEthLocked)}
            sub="vs 4.2 ETH target"
          />
          <StatCard label="Total Mkt Cap" value={formatUsd(stats.totalMcap > 0 ? stats.totalMcap : null)} />
          <StatCard label="Avg Progress" value={`${stats.avgProgress.toFixed(1)}%`} sub={`${stats.creators} creators`} />
        </div>
      </section>

      {/* ─── New Launches — single row, horizontal scroll ─── */}
      <section>
        <div className="flex items-center justify-between mb-2">
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-bold text-foreground uppercase tracking-wider">New Pairs</h2>
            <span className="text-[9px] text-muted-foreground/40">Recently created</span>
          </div>
        </div>
        <div className="flex gap-2 overflow-x-auto pb-2 scrollbar-none">
          {recentLaunches.slice(0, 16).map((launch, i) => (
            <div key={(launch as { token_address?: string }).token_address ?? i} className="flex-shrink-0 w-[120px] sm:w-[130px]">
              <LaunchCard launch={launch} images={images} rank={i + 1} />
            </div>
          ))}
        </div>
      </section>

      {/* ─── Top Launches — 2 rows of cards ─── */}
      {hotLaunches.length > 0 && (
        <section>
          <div className="flex items-center justify-between mb-2">
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-bold text-foreground uppercase tracking-wider">Top Launches</h2>
              <span className="text-[9px] text-muted-foreground/40">Closest to graduating (4.2 ETH)</span>
            </div>
          </div>
          <div className="grid grid-cols-4 sm:grid-cols-5 md:grid-cols-6 lg:grid-cols-7 xl:grid-cols-8 gap-2">
            {hotLaunches.slice(0, 16).map((launch, i) => (
              <LaunchCard key={(launch as { token_address?: string }).token_address ?? i} launch={launch} images={images} rank={i + 1} />
            ))}
          </div>
        </section>
      )}

      {/* ─── Full data table ─── */}
      <section>
        <div className="flex items-center justify-between mb-2">
          <div className="flex items-center gap-3">
            <h2 className="text-sm font-bold text-foreground uppercase tracking-wider">All Launches</h2>
            <button
              onClick={() => { setHideGraduated((v) => !v); setCurrentPage(1); }}
              className="flex items-center gap-1.5 cursor-pointer select-none group/cb"
            >
              <span className={`inline-flex items-center justify-center w-3.5 h-3.5 rounded border transition-colors ${
                hideGraduated
                  ? "bg-primary/80 border-primary/60"
                  : "bg-white/[0.04] border-white/[0.12] group-hover/cb:border-white/[0.25]"
              }`}>
                {hideGraduated && (
                  <svg viewBox="0 0 12 12" className="w-2.5 h-2.5 text-white" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M2.5 6l2.5 2.5 4.5-5" />
                  </svg>
                )}
              </span>
              <span className="text-[10px] text-muted-foreground/60 group-hover/cb:text-muted-foreground/80 transition-colors">Hide graduated</span>
            </button>
          </div>
          <span className="text-[10px] text-muted-foreground/40 tabular-nums">{allSorted.length} tokens</span>
        </div>
        <div className="overflow-x-auto rounded-lg border border-border bg-card/50">
          <table className="screener-table w-full text-[11px]">
            <thead>
              <tr className="border-b border-border bg-white/[0.02]">
                <th className="w-8 px-3 py-2.5 text-left text-[9px] font-semibold text-muted-foreground uppercase tracking-widest">#</th>
                <th className="px-3 py-2.5 text-left text-[9px] font-semibold text-muted-foreground uppercase tracking-widest">Token</th>
                <th className="px-3 py-2.5 text-left text-[9px] font-semibold text-muted-foreground uppercase tracking-widest" style={{ minWidth: 140 }}>Progress</th>
                <th className="px-3 py-2.5 text-center text-[9px] font-semibold text-muted-foreground uppercase tracking-widest">Status</th>
                <th className="px-3 py-2.5 text-right text-[9px] font-semibold text-muted-foreground uppercase tracking-widest">Price</th>
                <th className="px-3 py-2.5 text-right text-[9px] font-semibold text-muted-foreground uppercase tracking-widest">Mkt Cap</th>
                <th className="px-3 py-2.5 text-right text-[9px] font-semibold text-muted-foreground uppercase tracking-widest">ETH Pool</th>
                <th className="px-3 py-2.5 text-right text-[9px] font-semibold text-muted-foreground uppercase tracking-widest">Liquidity</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.04]">
              {pagedLaunches.map((launch, idx) => {
                const globalIdx = (currentPage - 1) * PAGE_SIZE + idx;
                const name = launchDisplayName(launch);
                const assetId = launchAssetId(launch);
                const img = launchImageUrl(launch) ?? (assetId ? images[assetId]?.image ?? null : null);
                const progress = graduationProgress(launch);
                const nativePool = toNum(launch.native_token_quantity);
                const href = launchHref(launch);
                const external = href.startsWith("http");
                const sLabel = statusLabel(launch.sale_status);
                const isLive = launch.sale_status?.toLowerCase() === "ongoing";
                const owner = launch.sale_owner;
                const shortOwner = owner
                  ? owner.length > 16 ? owner.slice(0, 6) + ".." + owner.slice(-4) : owner
                  : "—";

                let priceUsd = launchPriceUsd(launch);
                if (priceUsd == null || priceUsd === 0) {
                  priceUsd = assetId ? images[assetId]?.price_usd ?? null : null;
                }
                if (priceUsd != null && !Number.isFinite(priceUsd)) priceUsd = null;
                const mcap = launchMcapUsd(launch);
                const liq = toNum((launch as { liquidity_usd?: number }).liquidity_usd);

                return (
                  <tr key={(launch as { token_address?: string }).token_address ?? globalIdx} className="group hover:bg-white/[0.02] transition-colors">
                    <td className="px-3 py-3 text-muted-foreground/40 tabular-nums">{globalIdx + 1}</td>
                    <td className="px-3 py-3">
                      <a
                        href={href}
                        {...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})}
                        className="flex items-center gap-2.5 group/token"
                      >
                        <TokenImg name={name} url={img} size={36} />
                        <span className="font-semibold text-foreground group-hover/token:text-primary transition-colors">
                          ${name}
                          {isTokenNameTrending(name) && (
                            <span className="text-[10px] ml-0.5" title="Trending">🔥</span>
                          )}
                        </span>
                      </a>
                      <div className="text-[8px] text-muted-foreground/35 mt-0.5 pl-[46px]">{shortOwner}</div>
                    </td>
                    <td className="px-3 py-3">
                      {progress !== null ? (
                        <div className="flex items-center gap-2">
                          <div className="w-[80px]">
                            <GradientBar percent={progress} height={5} />
                          </div>
                          <span className={`text-[10px] tabular-nums font-medium shrink-0 ${
                            progress >= 100 ? "text-green-400" : progress >= 60 ? "text-amber-400" : progress >= 30 ? "text-foreground/80" : "text-foreground/60"
                          }`}>
                            {progress.toFixed(1)}%
                          </span>
                        </div>
                      ) : (
                        <span className="text-muted-foreground/30">—</span>
                      )}
                    </td>
                    <td className="px-3 py-3 text-center">
                      <span className={`text-[9px] font-semibold px-2 py-0.5 rounded-full ${
                        isLive ? "bg-emerald-500/10 text-emerald-400" :
                        launch.sale_status?.toLowerCase() === "finished" ? "bg-green-500/10 text-green-400" :
                        "bg-amber-500/10 text-amber-400"
                      }`}>
                        {sLabel}
                      </span>
                    </td>
                    <td className="px-3 py-3 text-right tabular-nums">
                      <span className={priceUsd != null ? "text-foreground" : "text-muted-foreground/30"}>
                        {formatUsd(priceUsd)}
                      </span>
                    </td>
                    <td className="px-3 py-3 text-right tabular-nums">
                      <span className={mcap != null && Number.isFinite(mcap) ? "text-foreground" : "text-muted-foreground/30"}>
                        {formatUsd(mcap)}
                      </span>
                    </td>
                    <td className="px-3 py-3 text-right tabular-nums text-foreground/60">
                      {launch.sale_status?.toLowerCase() === "finished"
                        ? "Graduated"
                        : nativePool != null
                          ? formatEth(nativePool)
                          : "—"}
                    </td>
                    <td className="px-3 py-3 text-right tabular-nums text-foreground/60">
                      {formatUsd(liq)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {/* ─── Pagination controls ─── */}
        {totalPages > 1 && (
          <div className="flex items-center justify-between mt-3 px-1">
            <span className="text-[10px] text-muted-foreground/50 tabular-nums">
              Showing {((currentPage - 1) * PAGE_SIZE) + 1}–{Math.min(currentPage * PAGE_SIZE, allSorted.length)} of {allSorted.length}
            </span>
            <div className="flex items-center gap-1.5">
              <button
                onClick={handlePrevPage}
                disabled={currentPage <= 1}
                className="px-2.5 py-1 text-[10px] font-medium rounded-md border border-white/[0.08] bg-white/[0.03] hover:bg-white/[0.07] disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
              >
                ← Prev
              </button>
              {/* Page number buttons */}
              {(() => {
                const pages: (number | "…")[] = [];
                if (totalPages <= 7) {
                  for (let i = 1; i <= totalPages; i++) pages.push(i);
                } else {
                  pages.push(1);
                  if (currentPage > 3) pages.push("…");
                  const start = Math.max(2, currentPage - 1);
                  const end = Math.min(totalPages - 1, currentPage + 1);
                  for (let i = start; i <= end; i++) pages.push(i);
                  if (currentPage < totalPages - 2) pages.push("…");
                  pages.push(totalPages);
                }
                return pages.map((p, i) =>
                  p === "…" ? (
                    <span key={`ellipsis-${i}`} className="px-1 text-[10px] text-muted-foreground/30">…</span>
                  ) : (
                    <button
                      key={p}
                      onClick={() => setCurrentPage(p)}
                      className={`w-7 h-7 text-[10px] font-medium rounded-md border transition-colors ${
                        p === currentPage
                          ? "border-primary/60 bg-primary/10 text-primary"
                          : "border-white/[0.08] bg-white/[0.03] hover:bg-white/[0.07] text-muted-foreground/60"
                      }`}
                    >
                      {p}
                    </button>
                  )
                );
              })()}
              <button
                onClick={handleNextPage}
                disabled={currentPage >= totalPages}
                className="px-2.5 py-1 text-[10px] font-medium rounded-md border border-white/[0.08] bg-white/[0.03] hover:bg-white/[0.07] disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
              >
                Next →
              </button>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
