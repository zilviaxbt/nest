"use client";

import { useEffect, useState, useRef, useMemo } from "react";
import Image from "next/image";
import Link from "next/link";
import type { Trade } from "@/lib/types";
import { tokenDisplayName, encodePoolNameForUrl } from "@/lib/utils";
import {
  formatTimeAgo,
  formatUsdCompactCents,
  toFiniteNumber,
  tokenAvatarHue,
  tokenAvatarLetter,
} from "@/lib/format";
import { useTokenImages } from "@/lib/token-image-cache";
import { useLiveTrades, liveTradeKey, type LiveTrade } from "@/lib/hooks/useLiveTrades";

function tradeId(t: Trade): string {
  return (t.tx_number ?? "") + "|" + (t.created_at ?? "");
}

function TokenImg({ image, name }: { image?: string | null; name: string }) {
  const [err, setErr] = useState(false);
  const letter = tokenAvatarLetter(name);
  const hue = tokenAvatarHue(name);
  if (image && !err) {
    return (
      <Image
        src={image}
        alt={name}
        width={16}
        height={16}
        className="h-4 w-4 rounded-full object-cover shrink-0"
        onError={() => setErr(true)}
        unoptimized
      />
    );
  }
  return (
    <span
      className="inline-flex h-4 w-4 items-center justify-center rounded-full text-[7px] font-bold shrink-0"
      style={{ backgroundColor: `hsl(${hue} 35% 22%)`, color: `hsl(${hue} 50% 75%)` }}
    >
      {letter}
    </span>
  );
}

export function LatestTradeWidget() {
  const allTrades = useLiveTrades();
  const trades = useMemo(() => allTrades.slice(0, 5) as LiveTrade[], [allTrades]);
  const [flashIds, setFlashIds] = useState<Set<string>>(new Set());
  const knownIdsRef = useRef<Set<string>>(new Set());
  const isFirstLoad = useRef(true);

  useEffect(() => {
    if (trades.length === 0) return;

    if (!isFirstLoad.current) {
      const newFlash = new Set<string>();
      for (const t of trades) {
        const id = tradeId(t);
        if (!knownIdsRef.current.has(id)) newFlash.add(id);
      }
      if (newFlash.size > 0) {
        setFlashIds(newFlash);
        const timeout = setTimeout(() => setFlashIds(new Set()), 1200);
        const next = new Set<string>();
        for (const t of trades) next.add(tradeId(t));
        knownIdsRef.current = next;
        return () => clearTimeout(timeout);
      }
    }

    const next = new Set<string>();
    for (const t of trades) next.add(tradeId(t));
    knownIdsRef.current = next;
    isFirstLoad.current = false;
  }, [trades]);

  // Prefer trade-embedded images; only gap-fill missing logos.
  const assetIds = useMemo(() => {
    const ids = new Set<string>();
    for (const t of trades) {
      if (t.swap_token_0_asset_id && !t.swap_token_0_image) {
        ids.add(t.swap_token_0_asset_id as string);
      }
      if (t.swap_token_1_asset_id && !t.swap_token_1_image) {
        ids.add(t.swap_token_1_asset_id as string);
      }
    }
    return Array.from(ids);
  }, [trades]);

  const tokenImages = useTokenImages(assetIds);

  if (trades.length === 0) return null;

  return (
    <div className="flex flex-1 min-w-0 items-center gap-1.5 overflow-hidden">
      {trades.map((trade, idx) => {
        const amt0 = toFiniteNumber(trade.swap_token_0_amt);
        const isBuy = amt0 != null && amt0 < 0;
        const usd = toFiniteNumber(trade.usd_volume);
        const sym0 =
          (typeof trade._pool_token0_display === "string" ? trade._pool_token0_display : null) ||
          tokenDisplayName(trade.swap_token_0_name ?? null);
        const sym1 =
          (typeof trade._pool_token1_display === "string" ? trade._pool_token1_display : null) ||
          tokenDisplayName(trade.swap_token_1_name ?? null);
        const img0 =
          trade.swap_token_0_image ||
          (trade.swap_token_0_asset_id ? tokenImages[trade.swap_token_0_asset_id]?.image : null) ||
          null;
        const img1 =
          trade.swap_token_1_image ||
          (trade.swap_token_1_asset_id ? tokenImages[trade.swap_token_1_asset_id]?.image : null) ||
          null;
        const poolName = typeof trade._pool_name === "string" ? trade._pool_name : null;
        const age = trade.created_at ? formatTimeAgo(trade.created_at, { maxUnit: "h" }) : "";
        const id = tradeId(trade);
        const isNew = flashIds.has(id);

        const chipContent = (
          <div
            className={`flex items-center gap-1 text-[11px] whitespace-nowrap ${
              isNew ? "animate-trade-flash" : ""
            }`}
          >
            <span className={`text-[10px] font-bold shrink-0 ${isBuy ? "text-positive-text" : "text-negative-text"}`}>
              {isBuy ? "Buy" : "Sell"}
            </span>
            <TokenImg image={img0 as string | null} name={sym0} />
            <span className="text-foreground/80 font-medium">{sym0}</span>
            <span className="text-muted-foreground/30">/</span>
            <TokenImg image={img1 as string | null} name={sym1} />
            <span className="text-foreground/80 font-medium">{sym1}</span>
            {usd != null && usd > 0 && (
              <span className="text-primary font-bold tabular-nums">
                {formatUsdCompactCents(usd, { empty: "" })}
              </span>
            )}
            {age && (
              // Full muted token, not /30: at 30% the age blended almost into
              // the card on dark themes. Matches every other timestamp in the
              // app (LiveFeedWidget, ChartInsightsPanel, ActivityPanel).
              <span className="text-muted-foreground text-[9px] tabular-nums">{age}</span>
            )}
          </div>
        );

        const chip = poolName ? (
          <Link
            href={`/pair/${encodePoolNameForUrl(poolName)}`}
            className="flex items-center px-2 py-1 rounded-md shrink-0 transition-colors duration-150
              bg-card/60 border border-border/60
              hover:bg-primary/[0.1] hover:border-foreground/25"
          >
            {chipContent}
          </Link>
        ) : (
          <div className="flex items-center px-2 py-1 rounded-md shrink-0 bg-card/60 border border-border/60">
            {chipContent}
          </div>
        );

        return <div key={liveTradeKey(trade) + idx}>{chip}</div>;
      })}
    </div>
  );
}
