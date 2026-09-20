"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { formatUsdCompactMicro, tokenAccentTriple } from "@/lib/format";
import { formatDelta } from "@/lib/market-format";
import { foldSmall, squarify } from "@/lib/portfolio/treemap";
import type { DashboardPosition, NftHoldingInput } from "@/lib/portfolio/dashboard";

export interface TreemapTileSource {
  key: string;
  label: string;
  value: number;
  image: string | null;
  /** 24h change as a FRACTION; null renders no delta. */
  change24h: number | null;
  href: string | null;
  kind: "token" | "nft" | "other";
  count?: number;
}

/**
 * Tokens + NFT collections (floor × held, at the live native/USD rate) as
 * one tile list. NFTs without a USD-valuable floor simply don't tile —
 * the treemap only ever draws known value.
 */
export function buildTreemapTiles(
  positions: DashboardPosition[],
  nfts: NftHoldingInput[],
  ethUsd: number | null,
): TreemapTileSource[] {
  const tiles: TreemapTileSource[] = [];
  for (const p of positions) {
    if (p.valueUsd === null || p.valueUsd <= 0) continue;
    tiles.push({
      key: `t:${p.token}`,
      label: p.symbol,
      value: p.valueUsd,
      image: p.image,
      change24h: p.change24h,
      href: /^0x[a-f0-9]{40}$/.test(p.token) ? `/token/${p.token}` : null,
      kind: "token",
    });
  }
  if (ethUsd !== null) {
    for (const n of nfts) {
      if (n.estValueNative === null || n.estValueNative <= 0) continue;
      tiles.push({
        key: `n:${n.contract}`,
        label: n.name ?? `${n.contract.slice(0, 6)}…`,
        value: n.estValueNative * ethUsd,
        image: n.coverImage,
        change24h: null,
        href: `/nft/${n.contract}`,
        kind: "nft",
      });
    }
  }
  return tiles;
}

/**
 * Every tile gets a VISIBLE fill from its own token accent — the owner's
 * 2026-08-29 screenshot showed near-invisible tiles because a muted/0.25
 * wash disappears into the page ground. The 24h direction rides on top as a
 * deepening market-register tint, so movement still reads at a glance.
 */
function tileBackground(t: TreemapTileSource): string {
  if (t.kind === "other") return "hsl(var(--muted) / 0.5)";
  if (t.change24h == null || t.change24h === 0) {
    return `hsl(${tokenAccentTriple(t.label)} / 0.2)`;
  }
  const depth = Math.min(0.32, 0.12 + Math.abs(t.change24h) * 0.6);
  const register = t.change24h > 0 ? "--positive" : "--negative";
  // Accent base + direction tint layered in one background.
  return `linear-gradient(hsl(var(${register}) / ${depth.toFixed(3)}), hsl(var(${register}) / ${depth.toFixed(3)})), hsl(${tokenAccentTriple(t.label)} / 0.14)`;
}

/**
 * The dashboard hero: one tile per position, area ∝ USD value (in-house
 * squarified layout — lib/portfolio/treemap). Measured off the element's own
 * clientWidth (never 100vw — the mobile zoom trap). Tiles under 1% fold into
 * an Other tile.
 */
export function PortfolioTreemap({
  tiles,
  height = 280,
}: {
  tiles: TreemapTileSource[];
  height?: number;
}) {
  const router = useRouter();
  const wrapRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const measure = () => setWidth(el.clientWidth);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const rects = useMemo(() => {
    if (width <= 0) return [];
    const { kept, other } = foldSmall(tiles, 0.01);
    const items: TreemapTileSource[] = [...kept];
    if (other) {
      items.push({
        key: "other",
        label: "Other",
        value: other.value,
        image: null,
        change24h: null,
        href: null,
        kind: "other",
        count: other.count,
      });
    }
    const byKey = new Map(items.map((t) => [t.key, t]));
    return squarify(items, width, height).map((r) => ({ rect: r, tile: byKey.get(r.key)! }));
  }, [tiles, width, height]);

  if (tiles.length === 0) {
    return (
      <div className="rounded-lg border border-border bg-card/72 flex items-center justify-center" style={{ height }}>
        <p className="text-[11px] text-muted-foreground/50">Nothing valued to map yet.</p>
      </div>
    );
  }

  return (
    <div ref={wrapRef} className="relative rounded-lg border border-border bg-card/72 overflow-hidden" style={{ height }}>
      {rects.map(({ rect, tile }) => {
        const showLabel = rect.w >= 52 && rect.h >= 30;
        const showValue = rect.w >= 68 && rect.h >= 44;
        const showImg = rect.w >= 88 && rect.h >= 64 && tile.image;
        const clickable = tile.href !== null;
        return (
          <div
            key={rect.key}
            role={clickable ? "link" : undefined}
            tabIndex={clickable ? 0 : undefined}
            title={`${tile.label} · ${formatUsdCompactMicro(tile.value)}${
              tile.kind === "nft" ? " (est. from floor)" : ""
            }${tile.kind === "other" ? ` · ${tile.count} positions` : ""}`}
            onClick={() => {
              if (tile.href) router.push(tile.href);
            }}
            onKeyDown={(e) => {
              if (tile.href && (e.key === "Enter" || e.key === " ")) {
                e.preventDefault();
                router.push(tile.href);
              }
            }}
            className={`absolute overflow-hidden border border-border/70 p-1.5 transition-colors duration-150 ${
              clickable
                ? "cursor-pointer hover:brightness-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
                : ""
            }`}
            style={{
              left: rect.x,
              top: rect.y,
              width: rect.w,
              height: rect.h,
              background: tileBackground(tile),
            }}
          >
            {showImg ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={tile.image!}
                alt=""
                width={20}
                height={20}
                className={tile.kind === "nft" ? "rounded" : "rounded-full"}
                loading="lazy"
                onError={(e) => {
                  // A dead logo URL must not render the torn-image glyph —
                  // the tile's accent fill + label already identify it.
                  e.currentTarget.hidden = true;
                }}
              />
            ) : null}
            {showLabel ? (
              <div className="mt-0.5 text-[10px] font-semibold leading-tight text-foreground/90 truncate">
                {tile.label}
              </div>
            ) : null}
            {showValue ? (
              <div className="num text-[9px] text-muted-foreground/80 leading-tight truncate">
                {formatUsdCompactMicro(tile.value)}
                {tile.change24h != null ? (
                  <span className={tile.change24h >= 0 ? " text-positive" : " text-negative"}>
                    {" "}
                    {formatDelta(tile.change24h * 100)}
                  </span>
                ) : null}
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
