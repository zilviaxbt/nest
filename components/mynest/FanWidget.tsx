"use client";

/**
 * MyNest fan widget — one widget, many decks (owner request 2026-08-23).
 *
 * The header select toggles the fan between Hottest Pairs and every
 * /trending category: Graduating Soon, Fresh Launches, Deep Liquidity,
 * Big Movers. Selection persists per browser. Data sources mirror the
 * /trending page exactly (same hooks and mappers); launch/mover fetches
 * only fire once their deck is first selected, so the default deck costs
 * nothing extra.
 */

import { useEffect, useMemo, useState } from "react";
import { WidgetFrame } from "@/components/mynest/WidgetFrame";
import { HotPairsFan, type FanPair } from "@/components/home/HotPairsFan";
import { useHottestFanPairs } from "@/components/home/HotPairsSection";
import { pickDisplaySide, poolToFanPair } from "@/components/home/pool-fan";
import { launchToFanPair } from "@/components/launches/launch-fan";
import { padChipForLaunch } from "@/components/launches/launchpad-registry";
import {
  graduationProgress,
  isLaunchLive,
  launchAssetId,
  launchCreatedMs,
} from "@/components/launches/launch-helpers";
import { usePoolsData, getPoolsLastUpdated } from "@/lib/hooks/usePoolsData";
import { useTokenImages } from "@/lib/token-image-cache";
import { usePriceChanges } from "@/lib/price-change-cache";
import { EM_DASH, formatUsdCompact, toFiniteNumber } from "@/lib/format";
import type { Launch } from "@/lib/types";

const SOURCE_KEY = "mynest-fan-source-v1";
/** Same freshness budget the old Hottest Pairs frame used. */
const FEED_BUDGET_MS = 90_000;
const FAN_SIZE = 12;

const SOURCES = [
  { id: "hottest", label: "Hottest Pairs" },
  { id: "graduating", label: "Graduating Soon" },
  { id: "fresh", label: "Fresh Launches" },
  { id: "liquidity", label: "Deep Liquidity" },
  { id: "movers", label: "Big Movers" },
] as const;
type FanSource = (typeof SOURCES)[number]["id"];

type MoverEntry = {
  assetId: string;
  symbol: string;
  img: string | null;
  change24h: number;
  priceUsd: number | null;
  marketCap: number | null;
  poolAddress: string;
};

export function FanWidget() {
  const [source, setSource] = useState<FanSource>("hottest");

  useEffect(() => {
    try {
      const stored = localStorage.getItem(SOURCE_KEY);
      if (stored && SOURCES.some((s) => s.id === stored)) {
        setSource(stored as FanSource);
      }
    } catch {
      /* storage unavailable — default stands */
    }
  }, []);

  const pick = (next: FanSource) => {
    setSource(next);
    try {
      localStorage.setItem(SOURCE_KEY, next);
    } catch {
      /* storage unavailable — session-only */
    }
  };

  /* ── Hottest (default deck — shared cache, always warm) ── */
  const { pairs: hottest, loading: hottestLoading } = useHottestFanPairs();

  /* ── Deep Liquidity (rides the same pools cache) ── */
  const { pools } = usePoolsData(100);
  const liquidityPools = useMemo(() => {
    if (source !== "liquidity") return [];
    return [...pools]
      .filter((p) => (toFiniteNumber(p.tvl_usd) ?? 0) > 0)
      .sort(
        (a, b) => (toFiniteNumber(b.tvl_usd) ?? 0) - (toFiniteNumber(a.tvl_usd) ?? 0)
      )
      .slice(0, FAN_SIZE);
  }, [pools, source]);
  const liquidityIds = useMemo(
    () =>
      liquidityPools
        .map((p) => pickDisplaySide(p).assetId)
        .filter((id): id is string => id !== null),
    [liquidityPools]
  );
  const liqImages = useTokenImages(liquidityIds);
  const liqChanges = usePriceChanges(liquidityIds);
  const liquidityFan = useMemo(
    () => liquidityPools.map((p) => poolToFanPair(p, liqImages, liqChanges, "tvl")),
    [liquidityPools, liqImages, liqChanges]
  );

  /* ── Launch decks — fetched once when first selected ── */
  const wantLaunches = source === "graduating" || source === "fresh";
  const [launches, setLaunches] = useState<Launch[] | null>(null);
  useEffect(() => {
    if (!wantLaunches || launches !== null) return;
    let cancelled = false;
    fetch("/api/launches")
      .then(async (r) => {
        if (!r.ok) return [];
        const data = await r.json();
        if (Array.isArray(data)) return data as Launch[];
        return (data.launches ?? []) as Launch[];
      })
      .then((list) => {
        if (!cancelled) setLaunches(list);
      })
      .catch(() => {
        if (!cancelled) setLaunches([]);
      });
    return () => {
      cancelled = true;
    };
  }, [wantLaunches, launches]);

  const launchIds = useMemo(
    () =>
      (wantLaunches ? (launches ?? []) : [])
        .map((l) => launchAssetId(l))
        .filter((id): id is string => id !== null),
    [launches, wantLaunches]
  );
  const launchImages = useTokenImages(launchIds);

  const graduatingFan = useMemo<FanPair[]>(() => {
    if (source !== "graduating" || !launches) return [];
    return [...launches]
      .filter(isLaunchLive)
      .sort((a, b) => (graduationProgress(b) ?? 0) - (graduationProgress(a) ?? 0))
      .slice(0, FAN_SIZE)
      .map((l, i) =>
        launchToFanPair(l, i, launchImages, "graduation", { pad: padChipForLaunch(l) })
      );
  }, [launches, launchImages, source]);

  const freshFan = useMemo<FanPair[]>(() => {
    if (source !== "fresh" || !launches) return [];
    return [...launches]
      .filter((l) => launchCreatedMs(l) > 0)
      .sort((a, b) => launchCreatedMs(b) - launchCreatedMs(a))
      .slice(0, FAN_SIZE)
      .map((l, i) =>
        launchToFanPair(l, i, launchImages, "age", {
          pad: padChipForLaunch(l),
          withStatus: true,
        })
      );
  }, [launches, launchImages, source]);

  /* ── Big Movers — fetched once when first selected ── */
  const [movers, setMovers] = useState<MoverEntry[] | null>(null);
  useEffect(() => {
    if (source !== "movers" || movers !== null) return;
    let cancelled = false;
    fetch("/api/movers?limit=60")
      .then((r) => (r.ok ? r.json() : { gainers: [], losers: [] }))
      .then((data: { gainers?: MoverEntry[]; losers?: MoverEntry[] }) => {
        if (cancelled) return;
        const merged = [...(data.gainers ?? []), ...(data.losers ?? [])];
        const seen = new Set<string>();
        setMovers(
          merged.filter((m) => {
            if (seen.has(m.assetId)) return false;
            seen.add(m.assetId);
            return true;
          })
        );
      })
      .catch(() => {
        if (!cancelled) setMovers([]);
      });
    return () => {
      cancelled = true;
    };
  }, [source, movers]);

  const moversFan = useMemo<FanPair[]>(() => {
    if (source !== "movers" || !movers) return [];
    return [...movers]
      .sort((a, b) => Math.abs(b.change24h) - Math.abs(a.change24h))
      .slice(0, FAN_SIZE)
      .map((m) => ({
        key: m.assetId,
        href: `/pair/${m.poolAddress}`,
        symbol: m.symbol.replace(/^\$/, ""),
        quote: "",
        image: m.img,
        volume24h: 0,
        change24h: m.change24h,
        priceUsd: m.priceUsd,
        stat: {
          label: "Mkt Cap",
          text: m.marketCap != null ? formatUsdCompact(m.marketCap) : EM_DASH,
        },
      }));
  }, [movers, source]);

  const deck: { pairs: FanPair[]; ready: boolean } =
    source === "hottest"
      ? { pairs: hottest, ready: !hottestLoading }
      : source === "liquidity"
        ? { pairs: liquidityFan, ready: pools.length > 0 }
        : source === "graduating"
          ? { pairs: graduatingFan, ready: launches !== null }
          : source === "fresh"
            ? { pairs: freshFan, ready: launches !== null }
            : { pairs: moversFan, ready: movers !== null };

  const title = SOURCES.find((s) => s.id === source)?.label ?? "Hottest Pairs";

  return (
    <WidgetFrame
      title={title}
      feed={{
        getLastUpdated: getPoolsLastUpdated,
        budgetMs: FEED_BUDGET_MS,
        label: "pools feed",
      }}
      actions={
        <select
          value={source}
          onChange={(e) => pick(e.target.value as FanSource)}
          aria-label="Fan deck"
          className="rgl-no-drag h-5 rounded border border-border bg-secondary/50 px-1 font-mono text-[9px] uppercase tracking-[0.08em] text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          {SOURCES.map((s) => (
            <option key={s.id} value={s.id}>
              {s.label}
            </option>
          ))}
        </select>
      }
    >
      {!deck.ready ? (
        <div className="skeleton h-full w-full rounded-lg" />
      ) : deck.pairs.length === 0 ? (
        <div className="flex h-full items-center justify-center text-[12px] text-muted-foreground">
          Nothing in this deck right now.
        </div>
      ) : (
        <div className="h-full w-full">
          <HotPairsFan
            pairs={deck.pairs}
            fitHeight
            ariaLabel={`${title} fan — arrow keys browse, Enter opens the focused card`}
          />
        </div>
      )}
    </WidgetFrame>
  );
}
