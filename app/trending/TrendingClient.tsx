"use client";

/**
 * Trending — Wave 1 MARKETS CORE surface (docs/AURORA.md), rebuilt 2026-08-21
 * (owner): every category now speaks the fan organism (HotPairsFan) instead
 * of static card strips. Trending is the hero — a full-width fan inside a
 * heat-washed frame so it outranks the four half-width category fans below
 * it (Graduating Soon, Fresh Launches, Deep Liquidity, Big Movers). The
 * sponsor banner and the burn-to-boost info panel stay: DEX Boost will
 * eventually feed the curated slots (lib/trending's TRENDING_TOKENS), which
 * rank ahead of the volume fillers in the hero fan.
 */

import { useState, useMemo } from "react";
import { usePoll } from "@/lib/hooks/usePoll";
import Link from "next/link";
import { encodePoolNameForUrl } from "@/lib/utils";
import { toFiniteNumber } from "@/lib/format";
import {
  pickDisplaySide,
  poolToFanPair,
  segmentToAssetId,
} from "@/components/home/pool-fan";
import { useTokenImages } from "@/lib/token-image-cache";
import { usePriceChanges } from "@/lib/price-change-cache";
import { usePoolsData } from "@/lib/hooks/usePoolsData";
import { useTokenChanges } from "@/lib/hooks/useTokenChanges";
import type { Pool, Launch } from "@/lib/types";
import { TRENDING_TOKENS } from "@/lib/trending";
import { FAN_CARD_COUNT, HotPairsFan, type FanPair } from "@/components/home/HotPairsFan";
import {
  graduationProgress,
  isLaunchLive,
  launchAssetId,
  launchCreatedMs,
} from "@/components/launches/launch-helpers";
import { launchToFanPair } from "@/components/launches/launch-fan";
import { padChipForLaunch } from "@/components/launches/launchpad-registry";
import { MiniCardGrid } from "@/components/cards/MiniCardGrid";
import { LazySwapClient } from "@/components/home/LazySwapClient";
import { WhenVisible } from "@/components/home/WhenVisible";
import { SwapPanelFallback } from "@/components/home/ScreenerSectionFallbacks";

const premiumSymbol =
  process.env.NEXT_PUBLIC_PREMIUM_TOKEN_SYMBOL || "NEST";

/** How many cards the hero fan is fed — sideCount caps what's shown per width. */
const FAN_SIZE = FAN_CARD_COUNT;

/** Cards per category mini-grid (owner ruling 2026-08-26: sixteen — two
 * guaranteed rows of eight). */
const GRID_SIZE = 16;

/* ─── Helpers now live in components/home/pool-fan (shared with the MyNest
   fan widget) — this file keeps only its page chrome. ─── */

/* ─── Section header — shared chrome for every fan category ─── */

function SectionHeader({
  icon,
  title,
  note,
  viewAllHref,
}: {
  icon: React.ReactNode;
  title: string;
  note?: string;
  viewAllHref?: string;
}) {
  return (
    <div className="mb-2 flex items-center gap-2">
      <h2 className="terminal-title flex items-center gap-1.5 text-foreground">
        {icon}
        {title}
      </h2>
      {note && (
        <span className="num text-[10px] text-muted-foreground/40">{note}</span>
      )}
      {viewAllHref && (
        <Link
          href={viewAllHref}
          className="ml-auto text-[10px] text-muted-foreground transition-colors hover:text-foreground"
        >
          View all →
        </Link>
      )}
    </div>
  );
}

const FlameIcon = (
  <svg className="h-3.5 w-3.5 text-heat" viewBox="0 0 24 24" fill="currentColor">
    <path d="M12 23c-4.97 0-9-3.58-9-8 0-3.07 2.1-6.13 4.5-8.25.34-.3.87-.05.87.41 0 1.58.89 3.07 2.13 3.84.2.12.45-.05.4-.28-.27-1.12-.2-2.36.3-3.72C12.07 4.63 14.2 2.44 16 1c.3-.24.74-.02.72.36-.1 1.88.42 3.72 1.53 5.14C19.88 8.56 21 10.86 21 13.5c0 5.28-4.03 9.5-9 9.5z" />
  </svg>
);

const GraduationIcon = (
  <svg
    className="h-3.5 w-3.5 text-gold"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M22 12h-4l-3 9L9 3l-3 9H2" />
  </svg>
);

const SparkIcon = (
  <svg
    className="h-3.5 w-3.5 text-primary/70"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M12 3l1.5 4.5H18l-3.5 2.7 1.3 4.3L12 12l-3.8 2.5 1.3-4.3L6 7.5h4.5z" />
  </svg>
);

const DropletIcon = (
  <svg
    className="h-3.5 w-3.5 text-primary/70"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M12 2.69l5.66 5.66a8 8 0 1 1-11.31 0z" />
  </svg>
);

const MoversIcon = (
  // text-primary/70 like its Spark/Droplet neighbors (owner 2026-08-26) — it
  // was the one grey icon in the row.
  <svg
    className="h-3.5 w-3.5 text-primary/70"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M23 6l-9.5 9.5-5-5L1 18" />
    <path d="M17 6h6v6" />
  </svg>
);

/* ─── Geometry-matched fan skeleton (two-step breathe, no pulse) ─── */
function FanSkeleton() {
  return <div className="skeleton h-[400px] w-full rounded-lg" />;
}

/* ─── Two rows of mini-card-shaped blocks for the category grids ─── */
function MiniGridSkeleton() {
  return (
    <div className="grid grid-flow-col grid-rows-2 gap-2 overflow-hidden">
      {Array.from({ length: 8 }).map((_, i) => (
        <div key={i} className="skeleton h-[170px] w-[100px] rounded-lg sm:w-[110px]" />
      ))}
    </div>
  );
}

/* ─── One category section — header + skeleton/grid/quiet-empty. Always
   mounted: sections used to unmount when their feed came back empty, which
   read as a missing feature rather than a data blip. ─── */
function CategoryGrid({
  icon,
  title,
  note,
  viewAllHref,
  loading,
  pairs,
  ariaLabel,
}: {
  icon: React.ReactNode;
  title: string;
  note?: string;
  viewAllHref?: string;
  loading: boolean;
  pairs: FanPair[];
  ariaLabel: string;
}) {
  return (
    <section className="min-w-0">
      <SectionHeader icon={icon} title={title} note={note} viewAllHref={viewAllHref} />
      {loading ? (
        <MiniGridSkeleton />
      ) : (
        <MiniCardGrid
          pairs={pairs}
          rows={2}
          ariaLabel={ariaLabel}
          emptyState={
            <div className="rounded-lg border border-border bg-card px-4 py-6 text-center">
              <p className="text-[11px] text-muted-foreground">
                Feed is quiet — it retries automatically.
              </p>
            </div>
          }
        />
      )}
    </section>
  );
}

/* ─── Main Client Component ─── */
export default function TrendingClient() {
  const { pools, loading } = usePoolsData(100);
  const [launches, setLaunches] = useState<Launch[]>([]);
  const [launchesLoading, setLaunchesLoading] = useState(true);
  // Polls with keep-last-good: a one-shot fetch here is how Big Movers
  // silently vanished (owner report 2026-08-26) — one 429 blanked the
  // section for the life of the page.
  const { allTokens: movers, loading: moversLoading } = useTokenChanges({
    limit: 60,
    pollMs: 45_000,
  });

  // Same failure rule as /launchpads' poller: errors and transient empties
  // keep the last good list — a blip must never blank a populated section.
  usePoll(
    async () => {
      try {
        const r = await fetch("/api/launches");
        if (!r.ok) return;
        const data = await r.json();
        const list = (Array.isArray(data) ? data : (data.launches ?? [])) as Launch[];
        setLaunches((prev) => (list.length === 0 && prev.length > 0 ? prev : list));
      } catch {
        /* keep the last good list */
      } finally {
        setLaunchesLoading(false);
      }
    },
    { intervalMs: 45_000 },
  );

  /* Map curated trending tokens → pool/asset data */
  const matchMap = useMemo(() => {
    const map = new Map<string, { assetId: string; href: string; pool: Pool }>();
    for (const t of TRENDING_TOKENS) {
      const candidates = pools.filter((p) => p.pool_name.includes(t.collection));
      const match = candidates[0];
      if (match) {
        const href = `/pair/${encodePoolNameForUrl(match.pool_name)}`;
        const parts = match.pool_name.split("/");
        for (const part of parts) {
          if (part.includes(t.collection)) {
            map.set(t.collection, {
              assetId: segmentToAssetId(part),
              href,
              pool: match,
            });
            break;
          }
        }
      }
    }
    return map;
  }, [pools]);

  const trendingCollections = useMemo(
    () => new Set(TRENDING_TOKENS.map((t) => t.collection)),
    []
  );

  /* Top pools by 24h volume — fill the hero fan behind the curated slots */
  const fillerPools = useMemo(() => {
    return [...pools]
      .filter((p) => {
        for (const col of trendingCollections) {
          if (p.pool_name.includes(col)) return false;
        }
        return true;
      })
      .sort(
        (a, b) =>
          (toFiniteNumber(b.volume_24h_usd) ?? 0) -
          (toFiniteNumber(a.volume_24h_usd) ?? 0)
      )
      .slice(0, Math.max(0, FAN_SIZE - TRENDING_TOKENS.length));
  }, [pools, trendingCollections]);

  /* Top pools by TVL — the Deep Liquidity fan */
  const liquidityPools = useMemo(() => {
    return [...pools]
      .filter((p) => (toFiniteNumber(p.tvl_usd) ?? 0) > 0)
      .sort(
        (a, b) => (toFiniteNumber(b.tvl_usd) ?? 0) - (toFiniteNumber(a.tvl_usd) ?? 0)
      )
      .slice(0, GRID_SIZE);
  }, [pools]);

  /* Collect asset IDs needing images/changes (curated + filler + liquidity) */
  const allAssetIds = useMemo(() => {
    const ids: string[] = [];
    for (const m of matchMap.values()) ids.push(m.assetId);
    for (const p of [...fillerPools, ...liquidityPools]) {
      const side = pickDisplaySide(p);
      if (side.assetId) ids.push(side.assetId);
    }
    return [...new Set(ids)];
  }, [matchMap, fillerPools, liquidityPools]);

  const images = useTokenImages(allAssetIds);

  /* 24h price changes — shared module cache (deduped with banner/tables). */
  const priceChanges = usePriceChanges(allAssetIds);

  /* Launch asset IDs for image fetching */
  const launchAssetIds = useMemo(() => {
    return launches
      .map((l) => launchAssetId(l))
      .filter((id): id is string => id !== null);
  }, [launches]);
  const launchImages = useTokenImages(launchAssetIds);

  /* Active launches sorted by closest to graduation */
  const hotLaunches = useMemo(
    () =>
      [...launches]
        .filter(isLaunchLive)
        .sort(
          (a, b) => (graduationProgress(b) ?? 0) - (graduationProgress(a) ?? 0)
        ),
    [launches]
  );

  /* Newest launches, any status — the Fresh Launches fan */
  const freshLaunches = useMemo(
    () =>
      [...launches]
        .filter((l) => launchCreatedMs(l) > 0)
        .sort((a, b) => launchCreatedMs(b) - launchCreatedMs(a))
        .slice(0, GRID_SIZE),
    [launches]
  );

  /* ─── FanPair mappers ─── */

  const poolToFan = useMemo(() => {
    return (p: Pool): FanPair => poolToFanPair(p, images, priceChanges);
  }, [images, priceChanges]);

  /* ─── The five fans ─── */

  const trendingFan = useMemo<FanPair[]>(() => {
    const curated: FanPair[] = [];
    for (const t of TRENDING_TOKENS) {
      const m = matchMap.get(t.collection);
      if (!m) continue;
      const fan = poolToFan(m.pool);
      curated.push({
        ...fan,
        key: `curated-${t.collection}`,
        href: m.href,
        symbol: t.symbol.replace(/^\$/, ""),
        image: images[m.assetId]?.image ?? fan.image,
        change24h: priceChanges[m.assetId] ?? fan.change24h,
        priceUsd: images[m.assetId]?.price_usd ?? fan.priceUsd,
      });
    }
    return [...curated, ...fillerPools.map((p) => poolToFan(p))].slice(0, FAN_SIZE);
  }, [matchMap, fillerPools, poolToFan, images, priceChanges]);

  const graduatingFan = useMemo<FanPair[]>(
    () =>
      hotLaunches
        .slice(0, GRID_SIZE)
        .map((l, i) =>
          launchToFanPair(l, i, launchImages, "graduation", {
            pad: padChipForLaunch(l),
          }),
        ),
    [hotLaunches, launchImages]
  );

  const freshFan = useMemo<FanPair[]>(
    () =>
      freshLaunches.map((l, i) =>
        launchToFanPair(l, i, launchImages, "age", {
          pad: padChipForLaunch(l),
          withStatus: true,
        }),
      ),
    [freshLaunches, launchImages]
  );

  const liquidityFan = useMemo<FanPair[]>(
    () => liquidityPools.map((p) => poolToFan(p)),
    [liquidityPools, poolToFan]
  );

  const moversFan = useMemo<FanPair[]>(
    () =>
      [...movers]
        .sort((a, b) => Math.abs(b.change24h) - Math.abs(a.change24h))
        .slice(0, GRID_SIZE)
        .map((m) => ({
          key: m.assetId,
          href: `/pair/${m.poolAddress}`,
          symbol: m.symbol.replace(/^\$/, ""),
          quote: "",
          image: m.img,
          volume24h: 0,
          change24h: m.change24h,
          priceUsd: m.priceUsd,
          marketCap: m.marketCap,
          assetId: m.assetId,
          sparkPoolId: m.poolAddress,
        })),
    [movers]
  );

  return (
    <div className="space-y-6">
      {/* Sponsor banner */}
      <div className="relative overflow-hidden rounded-lg border border-dashed border-primary/30 bg-gradient-to-r from-primary/[0.06] via-transparent to-primary/[0.06]">
        <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_center,hsl(var(--primary)/0.08),transparent_70%)]" />
        <div className="relative flex items-center justify-center gap-3 px-4 py-3">
          <svg className="h-4 w-4 shrink-0 text-primary/60" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
            <rect x="3" y="3" width="18" height="18" rx="2" />
            <path d="M12 8v8" />
            <path d="M8 12h8" />
          </svg>
          <span className="text-xs italic text-muted-foreground/60">
            Sponsor your token here
          </span>
          <Link
            href="/dex-boost"
            className="text-[10px] font-semibold text-primary/70 transition-colors hover:text-primary"
          >
            Learn more →
          </Link>
        </div>
      </div>

      {/* ─── Hero + swap: the rail sits beside the hero fan ONLY (owner
          correction 2026-08-26 — the category grids below must keep the full
          page width). Stacks below on <xl. ─── */}
      <div className="flex flex-col gap-4 xl:flex-row xl:items-start">
        <div className="min-w-0 flex-1 overflow-hidden">

      {/* ─── Trending — the hero fan, framed so it outranks the rest ─── */}
      <section className="relative overflow-hidden rounded-lg border border-heat/25 bg-card/60">
        <div
          aria-hidden
          className="absolute inset-0 bg-[radial-gradient(ellipse_at_top,hsl(var(--heat)/0.07),transparent_65%)]"
        />
        <div className="relative p-3 sm:p-4">
          <SectionHeader
            icon={FlameIcon}
            title="Trending on DEX"
            note={
              trendingFan.length > 0
                ? `${trendingFan.length} tokens tracked`
                : undefined
            }
          />
          {loading ? (
            <FanSkeleton />
          ) : trendingFan.length === 0 ? (
            <div className="rounded-lg border border-border bg-card p-8 text-center">
              <p className="text-sm text-muted-foreground">
                No trending tokens resolved yet. Pools may still be loading.
              </p>
            </div>
          ) : (
            <HotPairsFan
              pairs={trendingFan}
              ariaLabel="Trending tokens fan — arrow keys browse, Enter opens the focused pair"
            />
          )}
        </div>
      </section>

        </div>

        {/* Swap rail — beside the hero fan only, /screener-gated. */}
        <div className="w-full space-y-4 xl:w-[420px] xl:shrink-0">
          <WhenVisible fallback={<SwapPanelFallback />} rootMargin="320px 0px">
            <LazySwapClient />
          </WhenVisible>
        </div>
      </div>

      {/* ─── Category sections — mini-card grids, two rows of eight (owner
          rulings 2026-08-26): Deep Liquidity + Big Movers lead, Graduating
          Soon + Fresh Launches follow. Every section ALWAYS renders — the
          old `loading || length > 0` gate is how Big Movers silently
          vanished after one failed fetch; now the feeds retry and an empty
          section says so instead of disappearing. ─── */}
      <div className="grid gap-4 xl:grid-cols-2">
        <CategoryGrid
          icon={DropletIcon}
          title="Deep Liquidity"
          viewAllHref="/pairs"
          loading={loading}
          pairs={liquidityFan}
          ariaLabel="Deep liquidity — mini cards"
        />
        <CategoryGrid
          icon={MoversIcon}
          title="Big Movers"
          viewAllHref="/gainers-losers"
          loading={moversLoading}
          pairs={moversFan}
          ariaLabel="Big movers — mini cards"
        />
        <CategoryGrid
          icon={GraduationIcon}
          title="Graduating Soon"
          note={hotLaunches.length > 0 ? `${hotLaunches.length} active` : undefined}
          viewAllHref="/launchpads"
          loading={launchesLoading}
          pairs={graduatingFan}
          ariaLabel="Graduating soon — mini cards"
        />
        <CategoryGrid
          icon={SparkIcon}
          title="Fresh Launches"
          viewAllHref="/launchpads"
          loading={launchesLoading}
          pairs={freshFan}
          ariaLabel="Fresh launches — mini cards"
        />
      </div>

      {/* How to get listed info */}
      <section className="rounded-lg border border-heat/10 bg-gradient-to-br from-heat/[0.04] to-transparent p-6">
        <div className="flex items-start gap-4">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded bg-heat/10 text-heat">
            <svg
              className="h-5 w-5"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5z" />
            </svg>
          </div>
          <div className="space-y-2">
            <h3 className="text-sm font-bold text-foreground">
              Want your token trending?
            </h3>
            <p className="max-w-lg text-xs leading-relaxed text-muted-foreground/70">
              Trending slots are curated by the Nest team. Tokens are
              selected based on trading volume, unique wallets, community
              interest, and overall momentum on Robinhood Chain DEX. High-activity
              tokens get featured automatically.
            </p>
            <div className="mt-1 inline-flex items-center gap-2.5 rounded border border-gold/20 bg-gold/[0.05] px-3 py-2">
              <svg
                className="h-3.5 w-3.5 shrink-0 text-gold"
                viewBox="0 0 24 24"
                fill="currentColor"
              >
                <path d="M12 23c-4.97 0-9-3.58-9-8 0-3.07 2.1-6.13 4.5-8.25.34-.3.87-.05.87.41 0 1.58.89 3.07 2.13 3.84.2.12.45-.05.4-.28-.27-1.12-.2-2.36.3-3.72C12.07 4.63 14.2 2.44 16 1c.3-.24.74-.02.72.36-.1 1.88.42 3.72 1.53 5.14C19.88 8.56 21 10.86 21 13.5c0 5.28-4.03 9.5-9 9.5z" />
              </svg>
              <span className="text-[11px] leading-snug text-muted-foreground">
                Burn{" "}
                <span className="font-bold text-gold">${premiumSymbol}</span> tokens
                to boost your token into the trending section via{" "}
                <Link
                  href="/dex-boost"
                  className="underline underline-offset-2 transition-colors hover:text-foreground"
                >
                  DEX Boost
                </Link>
                .
              </span>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
