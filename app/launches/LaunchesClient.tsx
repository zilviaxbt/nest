"use client";

/**
 * Launches — Wave 1 MARKETS CORE surface (docs/AURORA.md).
 * Structure unchanged (stats, card strips, full table); skin/organs adopt the
 * grammar: tokens only (positive/heat/gold vocabulary matching PairTable's
 * launchpad badges), mono numerics via .num, --row-h rows inheriting the
 * reference organism's .pair-table/.screener-table CSS, em-dash placeholders,
 * no hover transforms or glows, static (non-pulsing) layout skeletons.
 */

import { useEffect, useState, useMemo, useCallback } from "react";
import type { CSSProperties } from "react";
import Image from "next/image";
import type { Launch } from "@/lib/types";
import { useTokenImages, type TokenImgInfo } from "@/lib/token-image-cache";
import { isTokenNameTrending } from "@/lib/trending";
import {
  EM_DASH,
  formatTimeAgo,
  formatUsdCompact,
  toFiniteNumber,
  tokenAccentTriple,
  tokenAvatarLetter,
} from "@/lib/format";

/* ─── Types ─── */
type LaunchMeta = {
  source: string;
  count: number;
  launchFactoryConfigured: boolean;
  note: string;
};
type TokenInfo = TokenImgInfo;

/* ─── Helpers ─── */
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
  const t = toFiniteNumber((launch as { graduation_target?: number }).graduation_target);
  return t != null && t > 0 ? t : 4.2;
}

function graduationProgress(launch: Launch): number | null {
  const cached = toFiniteNumber((launch as { graduation_progress?: number }).graduation_progress);
  if (cached != null) return cached;
  if (launch.sale_status?.toLowerCase() === "finished") return 100;
  const currentPool = toFiniteNumber(launch.native_token_quantity);
  if (currentPool == null) return null;
  return Math.max(0, Math.min(100, (currentPool / graduationTarget(launch)) * 100));
}

function launchPriceUsd(launch: Launch): number | null {
  return toFiniteNumber((launch as { price_usd?: number }).price_usd);
}

function launchMcapUsd(launch: Launch): number | null {
  return toFiniteNumber((launch as { market_cap_usd?: number }).market_cap_usd);
}

function launchImageUrl(launch: Launch): string | null {
  return (launch as { image_url?: string | null }).image_url ?? null;
}

function statusLabel(s: string | null | undefined): string {
  if (!s) return EM_DASH;
  const l = s.toLowerCase();
  if (l === "ongoing") return "In Progress";
  if (l === "finished") return "Graduated";
  if (l === "upcoming") return "Upcoming";
  return s;
}

/** Launchpad state → market voice: live bonding speaks heat, graduated speaks
 *  positive (same vocabulary as PairTable's LaunchpadBadge). */
function statusTone(s: string | null | undefined): string {
  const l = s?.toLowerCase();
  if (l === "ongoing") return "bg-heat/[0.12] text-heat";
  if (l === "finished") return "bg-positive/[0.12] text-positive-text";
  return "bg-muted/40 text-muted-foreground";
}

function formatEth(n: number | null): string {
  if (n == null || !Number.isFinite(n)) return EM_DASH;
  if (n >= 1e3) return (n / 1e3).toFixed(1) + "K";
  if (n >= 1) return n.toFixed(3);
  if (n >= 0.0001) return n.toFixed(4);
  return n.toFixed(6);
}

/* ─── Token Image Component ─── */
function TokenImg({ name, url, size = 40 }: { name: string; url?: string | null; size?: number }) {
  const [err, setErr] = useState(false);
  const letter = tokenAvatarLetter(name);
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
  // Market object: round, tinted by the clamped per-token identity var.
  return (
    <span
      className="inline-flex items-center justify-center rounded-full bg-token-accent/20 font-bold text-token-accent shrink-0"
      style={{ width: size, height: size, fontSize: size * 0.35, "--token-accent": tokenAccentTriple(name) } as CSSProperties}
    >
      {letter}
    </span>
  );
}

/* ─── Graduation progress bar — gold is the moonshot register ─── */
function GradientBar({ percent, height = 6 }: { percent: number; height?: number }) {
  const c = Math.max(0, Math.min(100, percent));
  return (
    <div className="w-full overflow-hidden rounded-full bg-muted/60" style={{ height }}>
      <div
        className="h-full rounded-full transition-all duration-700"
        style={{
          width: `${c}%`,
          background: c >= 80
            ? "linear-gradient(90deg, hsl(var(--gold)), hsl(var(--heat)))"
            : c >= 40
              ? "linear-gradient(90deg, hsl(var(--gold) / 0.7), hsl(var(--gold)))"
              : "linear-gradient(90deg, hsl(var(--gold) / 0.3), hsl(var(--gold) / 0.6))",
        }}
      />
    </div>
  );
}

/* ─── Stat card for the overview widget ─── */
function StatCard({ label, value, sub, accent }: { label: string; value: string; sub?: string; accent?: "positive" | "gold" }) {
  const valueColor = accent === "positive" ? "text-positive-text" : accent === "gold" ? "text-gold" : "text-foreground";
  return (
    <div className="flex items-center gap-2 rounded border border-border bg-card px-2.5 py-1.5">
      <div className="min-w-0">
        <div className="font-mono text-[7px] font-medium uppercase leading-none tracking-[0.1em] text-muted-foreground/60">{label}</div>
        <div className={`num mt-0.5 text-sm font-bold leading-tight ${valueColor}`}>{value}</div>
      </div>
      {sub && <div className="num whitespace-nowrap text-[8px] text-muted-foreground/50">{sub}</div>}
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
  const nativePool = toFiniteNumber(launch.native_token_quantity);
  const href = launchHref(launch);
  const external = href.startsWith("http");
  const age = formatTimeAgo(launch.created_at ?? launch.updated_at, { minUnit: "m", maxUnit: "mo", invalid: "" });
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
      className="group relative flex flex-col overflow-hidden rounded-lg border border-border bg-card transition-colors duration-150 hover:border-foreground/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
    >
      {/* Rank badge */}
      <div className="num absolute left-1.5 top-1.5 z-10 flex h-4 w-4 items-center justify-center rounded-full bg-background/70 text-[8px] font-bold text-foreground/70">
        {rank}
      </div>
      {/* Token image hero — image fills the card */}
      <div className="relative aspect-[1/1] w-full overflow-hidden bg-background/40">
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
        <div className="absolute inset-0 bg-gradient-to-t from-background/80 via-background/10 to-transparent" />
        {/* Status pill */}
        <div className="absolute right-1.5 top-1.5">
          <span className={`rounded-full px-1 py-[1px] text-[7px] font-semibold ${statusTone(launch.sale_status)}`}>
            {statusLabel(launch.sale_status)}
          </span>
        </div>
        {/* Bottom overlay info */}
        <div className="absolute bottom-0 left-0 right-0 px-2 pb-1.5 pt-5">
          <div className="truncate text-[11px] font-bold text-foreground transition-colors group-hover:text-primary">${name}</div>
          {shortOwner && (
            <div className="num truncate text-[7px] text-muted-foreground/70">by {shortOwner}</div>
          )}
        </div>
      </div>
      {/* Bottom data section */}
      <div className="space-y-0.5 px-1.5 py-1">
        {/* Progress */}
        {progress !== null && (
          <div>
            <div className="flex items-center justify-between">
              <span className="font-mono text-[7px] uppercase tracking-[0.1em] text-muted-foreground/50">Progress</span>
              <span className={`num text-[9px] font-semibold ${progress >= 80 ? "text-gold" : "text-foreground/80"}`}>
                {progress.toFixed(1)}%
              </span>
            </div>
            <GradientBar percent={progress} height={3} />
          </div>
        )}
        {/* Stats row */}
        <div className="grid grid-cols-2 gap-x-1.5">
          <div>
            <div className="font-mono text-[6px] uppercase tracking-[0.1em] text-muted-foreground/40">Price</div>
            <div className="num text-[9px] font-medium text-foreground/90">{formatUsdCompact(priceUsd)}</div>
          </div>
          <div className="text-right">
            <div className="font-mono text-[6px] uppercase tracking-[0.1em] text-muted-foreground/40">Mkt Cap</div>
            <div className="num text-[9px] font-medium text-foreground/90">{formatUsdCompact(mcap)}</div>
          </div>
        </div>
        {(nativePool != null || age) && (
          <div className="num flex justify-between text-[7px] text-muted-foreground/50">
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
        if (!r.ok) return { launches: [] as Launch[] };
        const data = await r.json();
        if (Array.isArray(data)) return { launches: data };
        return { launches: data.launches ?? [] };
      })
      .then(({ launches: list }) => {
        setLaunches(list);
        if (list.length === 0) {
          fetch("/api/launches?diagnostic=1")
            .then((r) => (r.ok ? r.json() : { meta: null }))
            .then((d: { meta?: LaunchMeta | null }) => setMeta(d.meta ?? null))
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
      const pool = toFiniteNumber(l.native_token_quantity);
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

  /* ─── Loading — geometry-matched skeletons (two-step breathe, no pulse);
     numbers never skeleton, they land as em dashes ─── */
  if (loading) {
    return (
      <div className="space-y-6">
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6">
          {Array.from({ length: 6 }).map((_, i) => (
            <div key={i} className="skeleton aspect-square rounded-lg" />
          ))}
        </div>
        <div className="space-y-1">
          {Array.from({ length: 8 }).map((_, i) => (
            <div key={i} className="skeleton h-[var(--row-h)] rounded" />
          ))}
        </div>
      </div>
    );
  }

  /* ─── Empty state ─── */
  if (launches.length === 0) {
    return (
      <div className="space-y-3 rounded border border-border bg-card px-6 py-8 text-center">
        <p className="font-medium text-foreground">No launchpad tokens found</p>
        <p className="text-xs text-muted-foreground">
          Scanning NOXA Fun launches on Robinhood. Check{" "}
          <a href="https://fun.noxa.fi/rh" target="_blank" rel="noopener noreferrer" className="underline hover:text-foreground">
            fun.noxa.fi/rh
          </a>
          {" "}or set <code className="rounded bg-muted px-1">LAUNCH_FACTORY_ADDRESS</code>.
        </p>
        {meta && (
          <p className="text-xs text-muted-foreground">{meta.note}</p>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* ─── Launchpad Overview Stats ─── */}
      <section>
        <div className="mb-1.5 flex items-center gap-2">
          <h2 className="terminal-title text-foreground">Launchpad Overview</h2>
          <a
            href="https://fun.noxa.fi/rh"
            target="_blank"
            rel="noopener noreferrer"
            className="text-[10px] text-muted-foreground/60 transition-colors hover:text-foreground"
          >
            NOXA Fun →
          </a>
        </div>
        <div className="grid grid-cols-3 gap-2 sm:grid-cols-4 md:grid-cols-6">
          <StatCard label="Total Shown" value={stats.total.toString()} />
          <StatCard label="Active" value={stats.active.toString()} accent="positive" />
          <StatCard label="Graduated" value={stats.graduated.toString()} accent="gold" sub={`${stats.gradRate.toFixed(0)}% grad rate`} />
          <StatCard
            label="ETH in Pools"
            value={formatEth(stats.totalEthLocked)}
            sub="vs 4.2 ETH target"
          />
          <StatCard label="Total Mkt Cap" value={formatUsdCompact(stats.totalMcap > 0 ? stats.totalMcap : null)} />
          <StatCard label="Avg Progress" value={`${stats.avgProgress.toFixed(1)}%`} sub={`${stats.creators} creators`} />
        </div>
      </section>

      {/* ─── New Launches — single row, horizontal scroll ─── */}
      <section>
        <div className="mb-2 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <h2 className="terminal-title text-foreground">New Pairs</h2>
            <span className="text-[9px] text-muted-foreground/40">Recently created</span>
          </div>
        </div>
        <div className="scrollbar-none flex gap-2 overflow-x-auto pb-2">
          {recentLaunches.slice(0, 16).map((launch, i) => (
            <div key={(launch as { token_address?: string }).token_address ?? i} className="w-[120px] flex-shrink-0 sm:w-[130px]">
              <LaunchCard launch={launch} images={images} rank={i + 1} />
            </div>
          ))}
        </div>
      </section>

      {/* ─── Top Launches — 2 rows of cards ─── */}
      {hotLaunches.length > 0 && (
        <section>
          <div className="mb-2 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <h2 className="terminal-title text-foreground">Top Launches</h2>
              <span className="text-[9px] text-muted-foreground/40">Closest to graduating (4.2 ETH)</span>
            </div>
          </div>
          <div className="grid grid-cols-4 gap-2 sm:grid-cols-5 md:grid-cols-6 lg:grid-cols-7 xl:grid-cols-8">
            {hotLaunches.slice(0, 16).map((launch, i) => (
              <LaunchCard key={(launch as { token_address?: string }).token_address ?? i} launch={launch} images={images} rank={i + 1} />
            ))}
          </div>
        </section>
      )}

      {/* ─── Full data table — inherits the reference organism grammar ─── */}
      <section>
        <div className="mb-2 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <h2 className="terminal-title text-foreground">All Launches</h2>
            <button
              onClick={() => { setHideGraduated((v) => !v); setCurrentPage(1); }}
              className="group/cb flex cursor-pointer select-none items-center gap-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
            >
              <span className={`inline-flex h-3.5 w-3.5 items-center justify-center rounded border transition-colors ${
                hideGraduated
                  ? "border-primary/60 bg-primary"
                  : "border-border bg-muted/30 group-hover/cb:border-foreground/25"
              }`}>
                {hideGraduated && (
                  <svg viewBox="0 0 12 12" className="h-2.5 w-2.5 text-primary-foreground" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M2.5 6l2.5 2.5 4.5-5" />
                  </svg>
                )}
              </span>
              <span className="text-[10px] text-muted-foreground/60 transition-colors group-hover/cb:text-muted-foreground">Hide graduated</span>
            </button>
          </div>
          <span className="num text-[10px] text-muted-foreground/40">{allSorted.length} tokens</span>
        </div>
        <div className="overflow-x-auto rounded border border-border bg-card">
          <table className="launch-table screener-table w-full text-[length:var(--table-fs)]">
            <thead>
              <tr className="border-b border-border">
                <th className="terminal-title h-8 w-8 px-2 text-left align-middle font-medium whitespace-nowrap">#</th>
                <th className="terminal-title h-8 px-2 text-left align-middle font-medium whitespace-nowrap">Token</th>
                <th className="terminal-title h-8 px-2 text-left align-middle font-medium whitespace-nowrap" style={{ minWidth: 140 }}>Progress</th>
                <th className="terminal-title h-8 px-2 text-center align-middle font-medium whitespace-nowrap">Status</th>
                <th className="terminal-title h-8 px-2 text-right align-middle font-medium whitespace-nowrap">Price</th>
                <th className="terminal-title h-8 px-2 text-right align-middle font-medium whitespace-nowrap">Mkt Cap</th>
                <th className="terminal-title h-8 px-2 text-right align-middle font-medium whitespace-nowrap">ETH Pool</th>
                <th className="terminal-title h-8 px-2 text-right align-middle font-medium whitespace-nowrap">Liquidity</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {pagedLaunches.map((launch, idx) => {
                const globalIdx = (currentPage - 1) * PAGE_SIZE + idx;
                const name = launchDisplayName(launch);
                const assetId = launchAssetId(launch);
                const img = launchImageUrl(launch) ?? (assetId ? images[assetId]?.image ?? null : null);
                const progress = graduationProgress(launch);
                const nativePool = toFiniteNumber(launch.native_token_quantity);
                const href = launchHref(launch);
                const external = href.startsWith("http");
                const sLabel = statusLabel(launch.sale_status);
                const owner = launch.sale_owner;
                const shortOwner = owner
                  ? owner.length > 16 ? owner.slice(0, 6) + ".." + owner.slice(-4) : owner
                  : null;

                let priceUsd = launchPriceUsd(launch);
                if (priceUsd == null || priceUsd === 0) {
                  priceUsd = assetId ? images[assetId]?.price_usd ?? null : null;
                }
                if (priceUsd != null && !Number.isFinite(priceUsd)) priceUsd = null;
                const mcap = launchMcapUsd(launch);
                const liq = toFiniteNumber((launch as { liquidity_usd?: number }).liquidity_usd);

                return (
                  <tr key={(launch as { token_address?: string }).token_address ?? globalIdx} className="group h-[var(--row-h)]">
                    <td className="num px-2 py-0 whitespace-nowrap text-muted-foreground/50">{globalIdx + 1}</td>
                    <td className="px-2 py-0 whitespace-nowrap">
                      <a
                        href={href}
                        {...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})}
                        className="group/token flex items-center gap-1.5"
                      >
                        <TokenImg name={name} url={img} size={20} />
                        <span className="pair-label font-semibold text-foreground transition-colors">
                          ${name}
                          {isTokenNameTrending(name) && (
                            <span className="ml-0.5 text-[10px]" title="Trending">🔥</span>
                          )}
                        </span>
                        {shortOwner && (
                          <span className="num text-[9px] text-muted-foreground/60">{shortOwner}</span>
                        )}
                      </a>
                    </td>
                    <td className="px-2 py-0 whitespace-nowrap">
                      {progress !== null ? (
                        <div className="flex items-center gap-2">
                          <div className="w-[80px]">
                            <GradientBar percent={progress} height={4} />
                          </div>
                          <span className={`num shrink-0 text-[10px] font-medium ${
                            progress >= 100 ? "text-positive-text" : progress >= 60 ? "text-gold" : progress >= 30 ? "text-foreground/80" : "text-foreground/60"
                          }`}>
                            {progress.toFixed(1)}%
                          </span>
                        </div>
                      ) : (
                        <span className="text-muted-foreground/50">{EM_DASH}</span>
                      )}
                    </td>
                    <td className="px-2 py-0 text-center whitespace-nowrap">
                      <span className={`rounded-full px-2 py-0.5 text-[9px] font-semibold ${statusTone(launch.sale_status)}`}>
                        {sLabel}
                      </span>
                    </td>
                    <td className="num px-2 py-0 text-right whitespace-nowrap">
                      {priceUsd != null ? (
                        <span className="text-foreground">{formatUsdCompact(priceUsd)}</span>
                      ) : (
                        <span className="text-muted-foreground/50">{EM_DASH}</span>
                      )}
                    </td>
                    <td className="num px-2 py-0 text-right whitespace-nowrap">
                      {mcap != null && Number.isFinite(mcap) ? (
                        <span className="text-foreground">{formatUsdCompact(mcap)}</span>
                      ) : (
                        <span className="text-muted-foreground/50">{EM_DASH}</span>
                      )}
                    </td>
                    <td className="num px-2 py-0 text-right whitespace-nowrap text-foreground/60">
                      {launch.sale_status?.toLowerCase() === "finished"
                        ? "Graduated"
                        : nativePool != null
                          ? formatEth(nativePool)
                          : EM_DASH}
                    </td>
                    <td className="num px-2 py-0 text-right whitespace-nowrap text-foreground/60">
                      {formatUsdCompact(liq)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {/* ─── Pagination controls ─── */}
        {totalPages > 1 && (
          <div className="mt-3 flex items-center justify-between px-1">
            <span className="num text-[10px] text-muted-foreground/50">
              Showing {((currentPage - 1) * PAGE_SIZE) + 1}–{Math.min(currentPage * PAGE_SIZE, allSorted.length)} of {allSorted.length}
            </span>
            <div className="flex items-center gap-1.5">
              <button
                onClick={handlePrevPage}
                disabled={currentPage <= 1}
                className="rounded border border-border bg-secondary/50 px-2.5 py-1 text-[10px] font-medium text-foreground transition-colors hover:bg-secondary disabled:pointer-events-none disabled:opacity-40"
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
                      className={`num h-7 w-7 rounded border text-[10px] font-medium transition-colors ${
                        p === currentPage
                          ? "border-primary/60 bg-primary/[0.10] text-foreground"
                          : "border-border bg-secondary/50 text-muted-foreground hover:bg-secondary"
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
                className="rounded border border-border bg-secondary/50 px-2.5 py-1 text-[10px] font-medium text-foreground transition-colors hover:bg-secondary disabled:pointer-events-none disabled:opacity-40"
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
