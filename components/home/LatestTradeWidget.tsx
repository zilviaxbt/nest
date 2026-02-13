"use client";

import { useEffect, useState, useRef, useCallback, useMemo } from "react";
import Image from "next/image";
import Link from "next/link";
import type { Trade } from "@/lib/types";
import { tokenDisplayName, encodePoolNameForUrl } from "@/lib/utils";
import { useTokenImages, type TokenImgInfo } from "@/lib/token-image-cache";
type ExtTrade = Trade & Record<string, unknown>;

function toNum(v: string | number | null | undefined): number | null {
  if (v == null) return null;
  const n = typeof v === "string" ? parseFloat(v) : v;
  return Number.isNaN(n) ? null : n;
}

function formatUsd(n: number | null): string {
  if (n == null || n === 0) return "";
  if (n >= 1e6) return "$" + (n / 1e6).toFixed(2) + "M";
  if (n >= 1e3) return "$" + (n / 1e3).toFixed(1) + "K";
  if (n >= 0.01) return "$" + n.toFixed(2);
  return "<$0.01";
}

function timeAgo(dateStr: string): string {
  const diff = Date.now() - new Date(dateStr).getTime();
  if (diff < 0) return "just now";
  const s = Math.floor(diff / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  return `${h}h ago`;
}

function tradeId(t: Trade): string {
  return (t.tx_number ?? "") + "|" + (t.created_at ?? "");
}

function TokenImg({ image, name }: { image?: string | null; name: string }) {
  const [err, setErr] = useState(false);
  const letter = (name.replace("$", "").slice(0, 1) || "?").toUpperCase();
  const hue = (name.charCodeAt(0) * 17) % 360;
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
  const [trades, setTrades] = useState<ExtTrade[]>([]);
  const [flashIds, setFlashIds] = useState<Set<string>>(new Set());
  const knownIdsRef = useRef<Set<string>>(new Set());
  const isFirstLoad = useRef(true);

  const fetchLatest = useCallback(async () => {
    try {
      const res = await fetch("/api/live-trades?limit=5");
      if (!res.ok) return;
      const data = await res.json();
      if (Array.isArray(data) && data.length > 0) {
        const items = data.slice(0, 5) as ExtTrade[];

        // Flash only genuinely new trades
        if (!isFirstLoad.current) {
          const newFlash = new Set<string>();
          for (const t of items) {
            const id = tradeId(t);
            if (!knownIdsRef.current.has(id)) newFlash.add(id);
          }
          if (newFlash.size > 0) {
            setFlashIds(newFlash);
            setTimeout(() => setFlashIds(new Set()), 1200);
          }
        }

        // Update known set
        const next = new Set<string>();
        for (const t of items) next.add(tradeId(t));
        knownIdsRef.current = next;
        isFirstLoad.current = false;

        setTrades(items);
      }
    } catch { /* ignore */ }
  }, []);

  useEffect(() => {
    fetchLatest();
    const id = setInterval(fetchLatest, 10_000);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Collect asset IDs for image fetching
  const assetIds = useMemo(() => {
    const ids = new Set<string>();
    for (const t of trades) {
      if (t.swap_token_0_asset_id) ids.add(t.swap_token_0_asset_id);
      if (t.swap_token_1_asset_id) ids.add(t.swap_token_1_asset_id);
    }
    return Array.from(ids);
  }, [trades]);

  // Shared global token image cache
  const tokenImages = useTokenImages(assetIds);

  if (trades.length === 0) return null;

  return (
    <div className="flex flex-1 min-w-0 items-center gap-0 rounded-lg border border-border/60 bg-card/40 overflow-hidden">
      {/* Label */}
      <div className="flex items-center gap-1.5 px-2.5 shrink-0">
        <span className="relative flex h-2 w-2 shrink-0">
          <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-green-400 opacity-75" />
          <span className="relative inline-flex rounded-full h-2 w-2 bg-green-500" />
        </span>
        <span className="text-[10px] text-muted-foreground font-semibold uppercase tracking-wider whitespace-nowrap">Latest Swaps</span>
      </div>

      <span className="h-6 w-px bg-border/50 shrink-0" />

      {/* 3 trades side-by-side */}
      {trades.map((trade, idx) => {
        const amt0 = toNum(trade.swap_token_0_amt);
        const isBuy = amt0 != null && amt0 < 0;
        const usd = toNum(trade.usd_volume);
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
        const age = trade.created_at ? timeAgo(trade.created_at) : "";
        const id = tradeId(trade);
        const isNew = flashIds.has(id);

        const cell = (
          <div
            className={`flex items-center gap-1.5 px-2.5 py-1.5 text-xs transition-all whitespace-nowrap ${
              isNew ? "animate-trade-flash" : ""
            }`}
          >
            {/* Buy / Sell */}
            <span className={`font-semibold shrink-0 ${isBuy ? "text-green-400" : "text-red-400"}`}>
              {isBuy ? "Buy" : "Sell"}
            </span>

            {/* Pair */}
            <TokenImg image={img0 as string | null} name={sym0} />
            <span className="text-foreground font-medium">{sym0}</span>
            <span className="text-muted-foreground/40">/</span>
            <TokenImg image={img1 as string | null} name={sym1} />
            <span className="text-foreground font-medium">{sym1}</span>

            {/* USD */}
            {usd != null && usd > 0 && (
              <span className="text-primary font-bold tabular-nums ml-0.5">{formatUsd(usd)}</span>
            )}

            {/* Age */}
            {age && (
              <span className="text-muted-foreground/50 text-[10px] tabular-nums">{age}</span>
            )}
          </div>
        );

        return (
          <div key={id + idx} className="flex items-center shrink-0">
            {poolName ? (
              <Link
                href={`/pair/${encodePoolNameForUrl(poolName)}`}
                className="hover:bg-primary/[0.06] rounded transition-colors"
              >
                {cell}
              </Link>
            ) : (
              cell
            )}
            {idx < trades.length - 1 && (
              <span className="h-6 w-px bg-border/40 shrink-0" />
            )}
          </div>
        );
      })}
    </div>
  );
}
