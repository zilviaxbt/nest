"use client";

/**
 * Launchpads — Wave 1 MARKETS CORE surface (docs/AURORA.md), reorganized for
 * the multi-pad era. Section stack: header row (terminal-title + pad filter
 * chips from /api/launchpad-status), per-pad overview StatCards, "Hottest" +
 * "Newest" fan carousels side by side (the HotPairsFan organism, owner
 * request 2026-08-22 — sort labels stay so the ranking is honest), "All
 * launches" table (screener-table organism + PAD column + pagination).
 *
 * Everything registry-driven degrades gracefully: when /api/launchpad-status
 * returns nothing recognizable the page renders today's single-list shapes —
 * no hardcoded pad names, no hardcoded external links. Table organs live in
 * components/launches (shared with home + trending); the fans read the same
 * pad filter as everything else.
 */

import { useEffect, useState, useMemo, useCallback, useRef } from "react";
import { usePoll } from "@/lib/hooks/usePoll";
import type { Launch } from "@/lib/types";
import { CreateAlertDialog } from "@/components/alerts/CreateAlertDialog";
import { useTokenImages } from "@/lib/token-image-cache";
import { isTokenNameTrending } from "@/lib/trending";
import { EM_DASH, formatUsdCompact, toFiniteNumber } from "@/lib/format";
import {
  DeployerChip,
  ReceiptChip,
  GradientBar,
  LaunchpadChip,
  StatCard,
  TokenImg,
} from "@/components/launches/LaunchCard";
import { FAN_CARD_COUNT, HotPairsFan } from "@/components/home/HotPairsFan";
import { launchToFanPair } from "@/components/launches/launch-fan";
import { LaunchCardStrip } from "@/components/launches/LaunchCardStrip";
import { LazySwapClient } from "@/components/home/LazySwapClient";
import { WhenVisible } from "@/components/home/WhenVisible";
import { SwapPanelFallback } from "@/components/home/ScreenerSectionFallbacks";
import {
  deployerChip,
  formatEth,
  graduationProgress,
  graduationTarget,
  isLaunchLive,
  launchAssetId,
  launchCreatedMs,
  launchDeployerHistory,
  launchDisplayName,
  launchHref,
  launchImageUrl,
  launchLiquidityUsd,
  launchMcapUsd,
  launchPadUrl,
  launchPriceUsd,
  launchReceiptChip,
  launchSource,
  launchVolume24hUsd,
  statusLabel,
  statusTone,
} from "@/components/launches/launch-helpers";
import {
  padChipForLaunch,
  type LaunchpadInfo,
} from "@/components/launches/launchpad-registry";
import { useLaunchpadRegistry } from "@/components/launches/useLaunchpadRegistry";

/* ─── Types ─── */
type LaunchMeta = {
  source: string;
  count: number;
  launchFactoryConfigured: boolean;
  note: string;
};

/* ─── Pad filter chip ─── */
function PadFilterChip({
  label, count, active, dead, onClick,
}: {
  label: string; count: number | null; active: boolean; dead?: boolean; onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      title={dead ? `${label} — this launchpad is no longer active` : undefined}
      className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-mono text-[9px] font-semibold uppercase tracking-[0.08em] transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
        active
          ? "border-primary/60 bg-primary/[0.10] text-foreground"
          : dead
            ? "border-border/50 bg-muted/20 text-muted-foreground/50 hover:text-muted-foreground"
            : "border-border bg-secondary/50 text-muted-foreground hover:bg-secondary hover:text-foreground"
      }`}
    >
      {label}
      {count != null && <span className="num text-[8px] font-medium text-muted-foreground/70">{count}</span>}
    </button>
  );
}

/* ─── Main Component ─── */
export function LaunchpadsClient() {
  const [launches, setLaunches] = useState<Launch[]>([]);
  const [loading, setLoading] = useState(true);
  const [meta, setMeta] = useState<LaunchMeta | null>(null);
  const { pads } = useLaunchpadRegistry();
  const [padFilter, setPadFilter] = useState<string | null>(null);
  /** The header's "Create launch alert" dialog (preselects the launch-name kind). */
  const [launchAlertOpen, setLaunchAlertOpen] = useState(false);

  // Re-poll via the shared usePoll (pauses fully while hidden), 45s cadence —
  // see NewLaunchesSection for the load math. Failure rule (review-pinned):
  // HTTP errors and transient empty payloads while rows are showing keep the
  // last good list; the empty-state diagnostic is fetched ONCE per truly-empty
  // session, not on every poll (its note derives from env vars that cannot
  // change between deploys).
  const alive = useRef(true);
  const diagnosticFetched = useRef(false);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  usePoll(
    async () => {
      try {
        const r = await fetch("/api/launches");
        if (!r.ok) return; // keep last good — 429/5xx is a blip, not a truth
        const data = await r.json();
        const list = (Array.isArray(data) ? data : (data.launches ?? [])) as Launch[];
        if (!alive.current) return;
        setLaunches((prev) => {
          if (list.length === 0 && prev.length > 0) return prev;
          return list;
        });
        if (list.length === 0 && !diagnosticFetched.current) {
          diagnosticFetched.current = true;
          fetch("/api/launches?diagnostic=1")
            .then((r2) => (r2.ok ? r2.json() : { meta: null }))
            .then((d: { meta?: LaunchMeta | null }) => {
              if (alive.current) setMeta(d.meta ?? null);
            })
            .catch(() => {
              if (alive.current) setMeta(null);
            });
        } else if (list.length > 0) {
          setMeta(null);
        }
      } catch {
        /* keep the last good list */
      } finally {
        if (alive.current) setLoading(false);
      }
    },
    { intervalMs: 45_000 },
  );

  /* ─── Pad filter — every section below reads `filtered` ─── */
  const filtered = useMemo(() => {
    if (!padFilter) return launches;
    const slug = padFilter.toLowerCase();
    return launches.filter((l) => launchSource(l)?.toLowerCase() === slug);
  }, [launches, padFilter]);

  const launchAssetIds = useMemo(() => {
    return filtered.map((l) => launchAssetId(l)).filter((id): id is string => id !== null);
  }, [filtered]);
  const images = useTokenImages(launchAssetIds);

  /* Registry-driven external links (pad URL from the registry, else from any
     of its launches) — replaces the old hardcoded header link. */
  const padLinks = useMemo(() => {
    return pads
      .filter((p) => p.status === "active")
      .map((p) => {
        let url = p.url;
        if (!url) {
          const slug = p.slug.toLowerCase();
          for (const l of launches) {
            if (launchSource(l)?.toLowerCase() === slug) {
              url = launchPadUrl(l);
              if (url) break;
            }
          }
        }
        return { slug: p.slug, name: p.name, url };
      })
      .filter((p): p is { slug: string; name: string; url: string } => Boolean(p.url))
      .slice(0, 4);
  }, [pads, launches]);

  /* ─── Hottest — labeled sort so the ranking is honest ─── */
  const hottest = useMemo(() => {
    const active = filtered.filter(isLaunchLive);
    const hasVolume = active.some((l) => (launchVolume24hUsd(l) ?? 0) > 0);
    const list = [...active].sort((a, b) => {
      if (hasVolume) {
        const dv = (launchVolume24hUsd(b) ?? 0) - (launchVolume24hUsd(a) ?? 0);
        if (dv !== 0) return dv;
        return (graduationProgress(b) ?? 0) - (graduationProgress(a) ?? 0);
      }
      const dl = (launchLiquidityUsd(b) ?? 0) - (launchLiquidityUsd(a) ?? 0);
      if (dl !== 0) return dl;
      return launchCreatedMs(b) - launchCreatedMs(a);
    });
    return { list, sortLabel: hasVolume ? "by 24h volume" : "deepest liquidity, newest first" };
  }, [filtered]);

  /* ─── Newest — strictly by creation time ─── */
  const recentLaunches = useMemo(
    () => [...filtered].sort((a, b) => launchCreatedMs(b) - launchCreatedMs(a)),
    [filtered]
  );

  /* ─── Closest to graduating — the home strip's exact list, but over the
     page's filtered set (owner ruling 2026-08-26: the strip respects the pad
     filter). Same predicate as NewLaunchesSection: statusless launches count
     as live — isLaunchLive alone would drop pads that never stamp a status. */
  const graduating = useMemo(
    () =>
      filtered
        .filter((l) => {
          const s = l.sale_status?.toLowerCase();
          return !s || isLaunchLive(l);
        })
        .sort((a, b) => {
          const pa = graduationProgress(a) ?? -1;
          const pb = graduationProgress(b) ?? -1;
          if (pb !== pa) return pb - pa;
          return launchCreatedMs(b) - launchCreatedMs(a);
        }),
    [filtered]
  );

  // ─── Hide graduated toggle ───
  const [hideGraduated, setHideGraduated] = useState(false);

  // All sorted by progress for the table
  const allSorted = useMemo(
    () => {
      const rows = hideGraduated
        ? filtered.filter((l) => l.sale_status?.toLowerCase() !== "finished")
        : filtered;
      return [...rows].sort((a, b) => (graduationProgress(b) ?? -1) - (graduationProgress(a) ?? -1));
    },
    [filtered, hideGraduated]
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
  const selectPad = useCallback((slug: string | null) => {
    setPadFilter((prev) => (prev === slug ? null : slug));
    setCurrentPage(1);
  }, []);

  /* ─── Aggregate stats (fallback overview when the registry is empty) ─── */
  const stats = useMemo(() => {
    const total = filtered.length;
    const active = filtered.filter(isLaunchLive).length;
    const graduated = filtered.filter((l) => l.sale_status?.toLowerCase() === "finished").length;

    let totalEthLocked = 0;
    let totalMcap = 0;
    let progressSum = 0;
    let progressCount = 0;
    const creators = new Set<string>();

    for (const l of filtered) {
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

    return { total, active, graduated, totalEthLocked, avgProgress, totalMcap, creators: creators.size, gradRate };
  }, [filtered]);

  /* Per-pad overview rows (respecting the pad filter) + all-pads roll-up. */
  const padsShown: LaunchpadInfo[] = useMemo(
    () => (padFilter ? pads.filter((p) => p.slug === padFilter) : pads),
    [pads, padFilter]
  );
  const padTotals = useMemo(() => {
    let sum24h: number | null = null;
    let sumTotal: number | null = null;
    for (const p of pads) {
      if (p.count24h != null) sum24h = (sum24h ?? 0) + p.count24h;
      if (p.countTotal != null) sumTotal = (sumTotal ?? 0) + p.countTotal;
    }
    return { sum24h, sumTotal };
  }, [pads]);

  const filterPadName =
    padFilter != null
      ? pads.find((p) => p.slug === padFilter)?.name ?? padFilter
      : null;

  /* ─── Loading — geometry-matched skeletons (two-step breathe, no pulse);
     numbers never skeleton, they land as em dashes ─── */
  if (loading) {
    return (
      <div className="space-y-6">
        <div className="grid grid-cols-3 gap-2 sm:grid-cols-4 md:grid-cols-6">
          {Array.from({ length: 6 }).map((_, i) => (
            <div key={i} className="skeleton h-[41px] rounded-lg" />
          ))}
        </div>
        {/* Both fans stack below xl on the loaded page too — the skeleton
            must occupy both slots or the table jumps a full fan height. */}
        <div className="grid gap-4 xl:grid-cols-2">
          <div className="skeleton h-[400px] rounded-lg" />
          <div className="skeleton h-[400px] rounded-lg" />
        </div>
        <div className="space-y-1">
          {Array.from({ length: 8 }).map((_, i) => (
            <div key={i} className="skeleton h-[var(--row-h)] rounded" />
          ))}
        </div>
      </div>
    );
  }

  /* ─── Empty state — registry-driven, honest about every pad we watch ─── */
  if (launches.length === 0) {
    return (
      <div className="space-y-3 rounded border border-border bg-card px-6 py-8 text-center">
        <p className="font-medium text-foreground">No launchpad launches yet</p>
        {pads.length > 0 ? (
          <p className="text-xs text-muted-foreground">
            Watching {pads.length} launchpad{pads.length === 1 ? "" : "s"} —{" "}
            {pads.map((p) => (p.status === "dead" ? `${p.name} (inactive)` : p.name)).join(", ")}.
            New launches land here as soon as the indexer sees them.
          </p>
        ) : (
          <p className="text-xs text-muted-foreground">
            No launchpads are reporting right now. New launches land here as soon as the
            indexer sees them.
          </p>
        )}
        {padLinks.length > 0 && (
          <div className="flex flex-wrap items-center justify-center gap-3">
            {padLinks.map((p) => (
              <a
                key={p.slug}
                href={p.url}
                target="_blank"
                rel="noopener noreferrer"
                className="text-xs text-muted-foreground underline transition-colors hover:text-foreground"
              >
                {p.name} →
              </a>
            ))}
          </div>
        )}
        {meta && (
          <p className="text-xs text-muted-foreground">{meta.note}</p>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* ─── Header row: title + pad filter + launch-alert entry point ─── */}
      <section>
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="terminal-title text-foreground">Launchpads</h1>
          <span className="num text-[10px] text-muted-foreground/40">
            {launches.length} launches{pads.length > 0 ? ` · ${pads.length} pads` : ""}
          </span>
          <button
            type="button"
            onClick={() => setLaunchAlertOpen(true)}
            className="ml-auto inline-flex items-center gap-1.5 rounded border border-border bg-secondary/50 px-2.5 py-1 text-[10px] font-medium text-foreground transition-colors hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            <svg
              viewBox="0 0 24 24"
              className="h-3 w-3"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden
            >
              <path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" />
              <path d="M13.73 21a2 2 0 0 1-3.46 0" />
            </svg>
            Create launch alert
          </button>
        </div>
        {pads.length > 0 && (
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <PadFilterChip
              label="All"
              count={launches.length}
              active={padFilter === null}
              onClick={() => selectPad(null)}
            />
            {pads.map((p) => (
              <PadFilterChip
                key={p.slug}
                label={p.name}
                count={p.count24h}
                active={padFilter === p.slug}
                dead={p.status === "dead"}
                onClick={() => selectPad(p.slug)}
              />
            ))}
          </div>
        )}
      </section>

      {/* ─── Launchpad Overview ─── */}
      <section>
        <div className="mb-1.5 flex flex-wrap items-center gap-2">
          <h2 className="terminal-title text-foreground">Launchpad Overview</h2>
          {padLinks.map((p) => (
            <a
              key={p.slug}
              href={p.url}
              target="_blank"
              rel="noopener noreferrer"
              className="text-[10px] text-muted-foreground/60 transition-colors hover:text-foreground"
            >
              {p.name} →
            </a>
          ))}
        </div>
        {padsShown.length > 0 ? (
          <div className="grid grid-cols-3 gap-2 sm:grid-cols-4 md:grid-cols-6">
            {!padFilter && pads.length > 1 && (
              <StatCard
                label="All Pads · 24h"
                value={padTotals.sum24h != null ? padTotals.sum24h.toString() : EM_DASH}
                sub={padTotals.sumTotal != null ? `${padTotals.sumTotal} total` : undefined}
              />
            )}
            {padsShown.map((p) => (
              <StatCard
                key={p.slug}
                label={p.status === "dead" ? `${p.name} · inactive` : `${p.name} · 24h`}
                value={p.count24h != null ? p.count24h.toString() : EM_DASH}
                sub={p.countTotal != null ? `${p.countTotal} total` : undefined}
                accent={p.status === "dead" ? "muted" : undefined}
              />
            ))}
            <StatCard label="Shown" value={stats.total.toString()} sub={`${stats.creators} creators`} />
            <StatCard label="Live" value={stats.active.toString()} accent="positive" />
            <StatCard label="Graduated" value={stats.graduated.toString()} accent="gold" sub={`${stats.gradRate.toFixed(0)}% grad rate`} />
          </div>
        ) : (
          <div className="grid grid-cols-3 gap-2 sm:grid-cols-4 md:grid-cols-6">
            <StatCard label="Total Shown" value={stats.total.toString()} />
            <StatCard label="Live" value={stats.active.toString()} accent="positive" />
            <StatCard label="Graduated" value={stats.graduated.toString()} accent="gold" sub={`${stats.gradRate.toFixed(0)}% grad rate`} />
            <StatCard label="ETH in Pools" value={formatEth(stats.totalEthLocked)} sub="across all pools" />
            <StatCard label="Total Mkt Cap" value={formatUsdCompact(stats.totalMcap > 0 ? stats.totalMcap : null)} />
            <StatCard label="Avg Progress" value={`${stats.avgProgress.toFixed(1)}%`} sub={`${stats.creators} creators`} />
          </div>
        )}
      </section>

      {filtered.length === 0 ? (
        /* Filter selected, nothing indexed from that pad yet. */
        <section className="rounded border border-border bg-card px-6 py-8 text-center">
          <p className="text-sm text-muted-foreground">
            No indexed launches from {filterPadName} yet.
          </p>
        </section>
      ) : (
        <>
          {/* ─── Fans + swap: the rail sits beside the fans ONLY (owner
              correction 2026-08-26 — it must not narrow the graduating strip
              or the table, which span the full page below). ─── */}
          <div className="flex flex-col gap-4 xl:flex-row xl:items-start">
            <div className="min-w-0 flex-1 overflow-hidden">
          {/* ─── Hottest + Newest — fan carousels, sorts still labeled ─── */}
          <div className="grid gap-4 xl:grid-cols-2">
            {hottest.list.length > 0 && (
              <section className="min-w-0">
                <div className="mb-2 flex items-center gap-2">
                  <h2 className="terminal-title text-foreground">Hottest</h2>
                  <span className="text-[9px] text-muted-foreground/40">{hottest.sortLabel}</span>
                </div>
                <HotPairsFan
                  pairs={hottest.list
                    .slice(0, FAN_CARD_COUNT)
                    .map((l, i) =>
                      launchToFanPair(
                        l,
                        i,
                        images,
                        hottest.sortLabel.startsWith("by 24h") ? "volume" : "liquidity",
                        { pad: padChipForLaunch(l, pads) },
                      ),
                    )}
                  ariaLabel="Hottest launches fan — arrow keys browse, Enter opens the focused launch"
                />
              </section>
            )}

            {recentLaunches.length > 0 && (
              <section className="min-w-0">
                <div className="mb-2 flex items-center gap-2">
                  <h2 className="terminal-title text-foreground">Newest</h2>
                  <span className="text-[9px] text-muted-foreground/40">Recently created</span>
                </div>
                <HotPairsFan
                  pairs={recentLaunches
                    .slice(0, FAN_CARD_COUNT)
                    .map((l, i) =>
                      launchToFanPair(l, i, images, "age", {
                        pad: padChipForLaunch(l, pads),
                        withStatus: true,
                      }),
                    )}
                  ariaLabel="Newest launches fan — arrow keys browse, Enter opens the focused launch"
                />
              </section>
            )}
          </div>
            </div>

            {/* Swap rail — beside the fans only, /screener-gated. */}
            <div className="w-full space-y-4 xl:w-[420px] xl:shrink-0">
              <WhenVisible fallback={<SwapPanelFallback />} rootMargin="320px 0px">
                <LazySwapClient />
              </WhenVisible>
            </div>
          </div>

          {/* ─── Closest to Graduating — the home mini-card strip, over the
              page's pad-filtered list (owner ruling 2026-08-26); FULL page
              width, below the fans+swap row ─── */}
          {graduating.length > 0 && (
            <section className="min-w-0 overflow-hidden">
              <div className="mb-2 flex items-center gap-2">
                <h2 className="terminal-title text-foreground">Closest to Graduating</h2>
                <span className="text-[9px] text-muted-foreground/40">
                  live sales by progress
                </span>
              </div>
              {/* 24 cards, not the home strip's 12 (owner 2026-08-26: the row
                  must reach under the swap widget on desktop). Twelve ~118px
                  cards die out around 1,430px and left the right side of a
                  1080p+ screen bare; 24 fills any desktop and the overflow
                  keeps its sideways scroll. */}
              <LaunchCardStrip
                launches={graduating}
                images={images}
                pads={pads}
                maxCards={24}
              />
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
                    <th className="terminal-title h-8 px-2 text-left align-middle font-medium whitespace-nowrap">Pad</th>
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
                    const pad = padChipForLaunch(launch, pads);
                    const owner = launch.sale_owner;
                    const shortOwner = owner
                      ? owner.length > 16 ? owner.slice(0, 6) + ".." + owner.slice(-4) : owner
                      : null;
                    const dChip = deployerChip(launchDeployerHistory(launch));
                    const rChip = launchReceiptChip(launch);

                    let priceUsd = launchPriceUsd(launch);
                    if (priceUsd == null || priceUsd === 0) {
                      priceUsd = assetId ? images[assetId]?.price_usd ?? null : null;
                    }
                    if (priceUsd != null && !Number.isFinite(priceUsd)) priceUsd = null;
                    const mcap = launchMcapUsd(launch);
                    const liq = launchLiquidityUsd(launch);

                    return (
                      <tr key={assetId ?? globalIdx} className="group h-[var(--row-h)]">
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
                            {dChip && <DeployerChip chip={dChip} />}
                          </a>
                        </td>
                        <td className="px-2 py-0 whitespace-nowrap">
                          <span className="inline-flex items-center gap-1">
                            {pad ? (
                              <LaunchpadChip name={pad.name} dead={pad.dead} />
                            ) : (
                              <span className="text-muted-foreground/50">{EM_DASH}</span>
                            )}
                            {rChip && <ReceiptChip chip={rChip} />}
                          </span>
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
                          {launch.sale_status?.toLowerCase() === "finished" ? (
                            "Graduated"
                          ) : nativePool != null ? (
                            <>
                              {formatEth(nativePool)}
                              <span className="text-muted-foreground/40"> / {graduationTarget(launch)}</span>
                            </>
                          ) : (
                            EM_DASH
                          )}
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
        </>
      )}

      {/* Launch alerts — the same dialog the pair pages host, with no pair
          context and the launch-name kind preselected. */}
      <CreateAlertDialog
        open={launchAlertOpen}
        onClose={() => setLaunchAlertOpen(false)}
        poolName={null}
        initialKind="launch-name"
      />
    </div>
  );
}
