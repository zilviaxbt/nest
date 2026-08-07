"use client";

import { useMemo, useState } from "react";
import type { CSSProperties } from "react";
import Image from "next/image";
import Link from "next/link";
import { useHydrated } from "@/lib/use-hydrated";
import { usePoolsData } from "@/lib/hooks/usePoolsData";
import { poolTokenHits, type PoolTokenHit } from "@/components/palette/palette-data";
import { deltaCell } from "@/lib/market-format";
import {
  EM_DASH,
  formatUsdPriceShort,
  tokenAccentTriple,
  tokenAvatarLetter,
} from "@/lib/format";

/**
 * The live Roost strip on the ProofRow (docs/AURORA.md → Wave 6: "ProofRow
 * gains the live Roost strip (top 3, Clash ranks)") — the landing's one
 * window into the loud room. REAL DATA ONLY: the shared pools cache
 * (/api/pools rollup — the same feed The Roost's Movers board reads),
 * client-side, ranked by |24h Δ|; before data lands the three slots hold
 * em dashes (numbers never skeleton). The whole strip links /leaderboards.
 *
 * Hydration safety — the landing's useHydrated/deferred pattern: the pools
 * cache is a mutable client store that may already be warm when this island
 * hydrates (the LandingTape shares it), so the cache read is gated on
 * useHydrated — the server and the hydration render both emit the
 * deterministic em-dash branch, then real movers land in one re-render.
 *
 * Rank numerals are Clash Display at 22px — the leash's enumerated
 * leaderboard-rank surface (this file is allowlisted in
 * scripts/aurora-lint.mjs gate 5); the top-3 egg-dots are gold RANK
 * instruments per the brand law. Delta cells ride the shared ladder at the
 * comfortable register (chip step included — this is the Roost's loud voice);
 * the ladder's row-edge step is table-row grammar and does not apply here.
 */

const SLOTS = 3;

/** 20px round market object with the token-accent letter fallback. */
function MoverIcon({ symbol, url }: { symbol: string; url: string | null }) {
  const [err, setErr] = useState(false);
  if (url && !err) {
    return (
      <Image
        src={url}
        alt=""
        width={20}
        height={20}
        unoptimized
        className="h-5 w-5 shrink-0 rounded-full object-cover"
        onError={() => setErr(true)}
      />
    );
  }
  return (
    <span
      className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-token-accent/[0.16] font-mono text-[8px] font-bold text-token-accent"
      style={{ "--token-accent": tokenAccentTriple(symbol) } as CSSProperties}
    >
      {tokenAvatarLetter(symbol)}
    </span>
  );
}

/** Clash rank numeral perched with its gold egg-dot (top-3 instruments). */
function StripRank({ rank }: { rank: number }) {
  return (
    <span className="flex shrink-0 items-center gap-1.5">
      <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-gold" />
      <span className="font-display text-[22px] font-medium leading-none text-foreground">
        {rank}
      </span>
    </span>
  );
}

function MoverCell({ rank, hit }: { rank: number; hit: PoolTokenHit | null }) {
  const cell = deltaCell(hit?.change24h ?? null, { density: "comfortable" });
  return (
    <span className="flex min-w-0 flex-1 items-center gap-2.5">
      <StripRank rank={rank} />
      {hit ? (
        <MoverIcon symbol={hit.symbol} url={hit.image} />
      ) : (
        <span aria-hidden className="h-5 w-5 shrink-0 rounded-full bg-muted/60" />
      )}
      <span className="min-w-0">
        <span className="block truncate text-[13px] font-semibold leading-tight text-foreground">
          {hit ? hit.symbol : <span className="text-muted-foreground/50">{EM_DASH}</span>}
        </span>
        <span className="num block text-[11px] leading-tight text-muted-foreground">
          {hit ? formatUsdPriceShort(hit.priceUsd) : EM_DASH}
        </span>
      </span>
      <span className={`num ml-auto shrink-0 pl-2 text-[12px] ${cell.className}`}>
        {cell.text}
      </span>
    </span>
  );
}

export function RoostStrip() {
  const hydrated = useHydrated();
  const { pools } = usePoolsData(100);

  const movers = useMemo<PoolTokenHit[]>(() => {
    if (!hydrated) return [];
    // One row per base token (deepest-TVL pool wins), then loudest |24h Δ| —
    // the exact ranking The Roost's Movers board ships.
    const hits = poolTokenHits(pools, "", pools.length).filter(
      (h) => h.change24h != null
    );
    hits.sort((a, b) => Math.abs(b.change24h ?? 0) - Math.abs(a.change24h ?? 0));
    return hits.slice(0, SLOTS);
  }, [hydrated, pools]);

  return (
    <Link
      href="/leaderboards"
      aria-label="Open The Roost — live leaderboards"
      className="group mt-4 flex flex-col gap-4 rounded-lg border border-border bg-background p-4 transition-colors duration-150 hover:border-foreground/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-2 focus-visible:ring-offset-background sm:px-5 lg:h-16 lg:flex-row lg:items-center lg:gap-6 lg:py-0"
    >
      <span className="shrink-0 font-mono text-[10px] uppercase tracking-widest text-muted-foreground">
        The Roost · 24h movers
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-3 sm:flex-row sm:items-center sm:gap-6">
        {Array.from({ length: SLOTS }, (_, i) => (
          <MoverCell key={i} rank={i + 1} hit={movers[i] ?? null} />
        ))}
      </span>
      <span className="shrink-0 font-mono text-[11px] text-primary/80 transition-colors group-hover:text-primary">
        OPEN THE ROOST →
      </span>
    </Link>
  );
}
