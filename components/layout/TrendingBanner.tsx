"use client";

import { useEffect, useState, useMemo } from "react";
import Image from "next/image";
import Link from "next/link";
import { encodePoolNameForUrl } from "@/lib/utils";
import { useTokenImages } from "@/lib/token-image-cache";
import type { Pool } from "@/lib/types";
import { TRENDING_TOKENS, type TrendingDef } from "@/lib/trending";

const TRENDING: (TrendingDef | null)[] = [
  ...TRENDING_TOKENS,
  null, null, null, null, null, null, null, // 7 placeholder spots
];

interface ResolvedToken {
  symbol: string;
  name: string;
  imageUrl: string | null;
  href: string;
  rank: number;
  placeholder: boolean;
}

function TokenIcon({ symbol, imageUrl }: { symbol: string; imageUrl?: string | null }) {
  const [err, setErr] = useState(false);
  const letter = (symbol.replace("$", "").slice(0, 1) || "?").toUpperCase();
  const hue = (symbol.charCodeAt(1) * 17) % 360;

  if (imageUrl && !err) {
    return (
      <Image
        src={imageUrl}
        alt={symbol}
        width={20}
        height={20}
        className="h-5 w-5 rounded-full object-cover shrink-0"
        onError={() => setErr(true)}
        unoptimized
      />
    );
  }

  return (
    <span
      className="inline-flex h-5 w-5 items-center justify-center rounded-full text-[9px] font-bold shrink-0"
      style={{ backgroundColor: `hsl(${hue} 35% 22%)`, color: `hsl(${hue} 50% 75%)` }}
    >
      {letter}
    </span>
  );
}

/** Extract asset_id from pool_name segment: "Benefactor$Unit$none$none" → "Benefactor/Unit/none/none" */
function segmentToAssetId(segment: string): string {
  return segment.replace(/\$/g, "/");
}

export function TrendingBanner() {
  const [pools, setPools] = useState<Pool[]>([]);

  // Step 1: Fetch pools once
  useEffect(() => {
    fetch("/api/pools?limit=100")
      .then((r) => (r.ok ? r.json() : []))
      .then((data) => { if (Array.isArray(data)) setPools(data); })
      .catch(() => {});
  }, []);

  // Step 2: Match trending tokens to pools and extract asset IDs
  const matchMap = useMemo(() => {
    const map = new Map<string, { assetId: string; href: string }>();
    for (const t of TRENDING) {
      if (!t) continue;
      const match = pools.find((p) => p.pool_name.includes(t.collection));
      if (match) {
        const href = `/pair/${encodePoolNameForUrl(match.pool_name)}`;
        const parts = match.pool_name.split("/");
        for (const part of parts) {
          if (part.includes(t.collection)) {
            const assetId = segmentToAssetId(part);
            map.set(t.collection, { assetId, href });
            break;
          }
        }
      }
    }
    return map;
  }, [pools]);

  // Step 3: Use shared cache for images
  const assetIds = useMemo(() => {
    return Array.from(matchMap.values()).map((m) => m.assetId);
  }, [matchMap]);
  const images = useTokenImages(assetIds);

  // Step 4: Build resolved list
  const resolved = useMemo<ResolvedToken[]>(() => {
    return TRENDING.map((t, idx) => {
      if (!t) {
        return { symbol: "????", name: "", imageUrl: null, href: "", rank: idx + 1, placeholder: true };
      }
      const m = matchMap.get(t.collection);
      return {
        symbol: t.symbol,
        name: t.name,
        imageUrl: m ? (images[m.assetId]?.image ?? null) : null,
        href: m ? m.href : `/search?q=${encodeURIComponent(t.name)}`,
        rank: idx + 1,
        placeholder: false,
      };
    });
  }, [matchMap, images]);

  // Triple for seamless marquee loop
  const looped = resolved.length > 0
    ? [...resolved, ...resolved, ...resolved]
    : TRENDING.map((t, i) => ({
        symbol: t ? t.symbol : "????",
        name: t ? t.name : "",
        imageUrl: null,
        href: "#",
        rank: i + 1,
        placeholder: !t,
      }));

  return (
    <div className="relative overflow-hidden border-b border-border bg-gradient-to-r from-[hsl(45,96%,50%)]/[0.06] via-[hsl(225,28%,6%)] to-[hsl(45,96%,50%)]/[0.06]">
      {/* Shimmer */}
      <div className="absolute inset-0 bg-[linear-gradient(110deg,transparent_25%,hsl(45_96%_50%/0.04)_50%,transparent_75%)] bg-[length:200%_100%] animate-[shimmer_3s_ease-in-out_infinite]" />

      <div className="relative flex items-center gap-3 px-4 py-2">
        {/* Trending label */}
        <div className="flex items-center gap-1.5 shrink-0 z-10">
          <svg
            className="h-3.5 w-3.5 text-primary"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <polyline points="22 7 13.5 15.5 8.5 10.5 2 17" />
            <polyline points="16 7 22 7 22 13" />
          </svg>
          <span className="text-[10px] font-bold uppercase tracking-widest text-primary">
            Trending
          </span>
        </div>

        <div className="h-4 w-px bg-border shrink-0" />

        {/* Scrolling marquee */}
        <div className="overflow-hidden flex-1 mask-marquee">
          <div className="flex items-center gap-2 animate-marquee">
            {looped.map((token, i) => {
              const rank = ((i % 10) + 1); // 1-10 repeating in the loop
              if (token.placeholder) {
                return (
                  <div
                    key={`placeholder-${i}`}
                    className="flex items-center gap-2 rounded-md border border-border/40 bg-muted/20 px-3 py-1 shrink-0 opacity-40"
                  >
                    <span className="text-[10px] font-bold text-muted-foreground tabular-nums">{rank}</span>
                    <span className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-muted text-[9px] font-bold text-muted-foreground shrink-0">?</span>
                    <span className="text-xs font-bold text-muted-foreground whitespace-nowrap">????</span>
                  </div>
                );
              }
              return (
                <Link
                  key={`${token.symbol}-${i}`}
                  href={token.href}
                  className="group flex items-center gap-2 rounded-md border border-primary/20 bg-primary/[0.06] px-3 py-1 transition-all hover:border-primary/40 hover:bg-primary/[0.1] hover:shadow-[0_0_12px_hsl(45_96%_50%/0.1)] shrink-0"
                >
                  <span className="text-[10px] font-bold text-primary/60 tabular-nums">{rank}</span>
                  <TokenIcon symbol={token.symbol} imageUrl={token.imageUrl} />
                  <span className="text-xs font-bold text-primary whitespace-nowrap">
                    {token.symbol}
                  </span>
                  <span className="text-[10px] text-muted-foreground whitespace-nowrap">
                    {token.name}
                  </span>
                  <svg
                    className="h-3 w-3 text-muted-foreground opacity-0 transition-all group-hover:opacity-100 group-hover:translate-x-0.5"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M5 12h14" />
                    <path d="m12 5 7 7-7 7" />
                  </svg>
                </Link>
              );
            })}
          </div>
        </div>

        {/* DEX BOOST button */}
        <Link
          href="/dex-boost"
          className="ml-auto shrink-0 z-10 group relative flex items-center gap-1.5 rounded-md px-3 py-1.5 text-[11px] font-extrabold uppercase tracking-wider transition-all
            bg-gradient-to-r from-red-600 via-orange-500 to-yellow-500
            text-white shadow-[0_0_14px_rgba(239,68,68,0.4)]
            hover:shadow-[0_0_22px_rgba(239,68,68,0.6)] hover:scale-[1.04]
            active:scale-[0.98]"
        >
          {/* Animated glow layer */}
          <span className="absolute inset-0 rounded-md bg-gradient-to-r from-red-500/40 via-orange-400/30 to-yellow-400/20 blur-sm animate-pulse pointer-events-none" />
          {/* Fire icon */}
          <svg
            className="relative h-3.5 w-3.5 shrink-0 drop-shadow-[0_0_4px_rgba(251,146,60,0.7)]"
            viewBox="0 0 24 24"
            fill="currentColor"
          >
            <path d="M12 23c-4.97 0-9-3.58-9-8 0-3.07 2.1-6.13 4.5-8.25.34-.3.87-.05.87.41 0 1.58.89 3.07 2.13 3.84.2.12.45-.05.4-.28-.27-1.12-.2-2.36.3-3.72C12.07 4.63 14.2 2.44 16 1c.3-.24.74-.02.72.36-.1 1.88.42 3.72 1.53 5.14C19.88 8.56 21 10.86 21 13.5c0 5.28-4.03 9.5-9 9.5z" />
          </svg>
          <span className="relative">DEX Boost</span>
        </Link>
      </div>
    </div>
  );
}
