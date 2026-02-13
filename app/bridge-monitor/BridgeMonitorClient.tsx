"use client";

import { useEffect, useState, useCallback, useRef, useMemo } from "react";
import Image from "next/image";
import { useTokenImages } from "@/lib/token-image-cache";

// ── Types ──────────────────────────────────────────────────────────────
interface BridgeTx {
  block_number: number;
  tx_number: string;
  tx_in_block: number;
  op_index: number;
  created_at: string;
  creator: string;
  sender: string;
  recipient: string;
  tx_type: string;
  tx_subtype: string;
  quantity: number;
  asset_collection: string;
  asset_category: string;
  asset_type: string;
  asset_rarity: string;
  asset_id: string;
  asset_address: string;
  usd_volume: number;
  tx_validation_enum: string;
}

// ── Helpers ────────────────────────────────────────────────────────────

function timeAgo(dateStr: string): string {
  const diff = Date.now() - new Date(dateStr).getTime();
  if (diff < 0) return "just now";
  const s = Math.floor(diff / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  return `${d}d ago`;
}

function formatUsd(n: number | null): string {
  if (n == null || n === 0) return "—";
  const abs = Math.abs(n);
  if (abs >= 1e9) return "$" + (abs / 1e9).toFixed(2) + "B";
  if (abs >= 1e6) return "$" + (abs / 1e6).toFixed(2) + "M";
  if (abs >= 1e3) return "$" + (abs / 1e3).toFixed(1) + "K";
  if (abs >= 0.01) return "$" + abs.toFixed(2);
  return "<$0.01";
}

function formatQty(n: number): string {
  if (n >= 1e9) return (n / 1e9).toFixed(2) + "B";
  if (n >= 1e6) return (n / 1e6).toFixed(2) + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(1) + "K";
  if (n >= 1) return n.toFixed(2);
  return n.toFixed(6);
}

function shortAddr(addr: string): string {
  if (!addr) return "—";
  // Clean common prefixes for display
  const cleaned = addr
    .replace(/^client\|/, "")
    .replace(/^eth\|/, "0x");
  if (cleaned.length <= 16) return cleaned;
  return cleaned.slice(0, 8) + "…" + cleaned.slice(-6);
}

function tokenSymbol(assetId: string): string {
  if (!assetId) return "?";
  // e.g. "GALA/Unit/none/none" → "GALA" or "Token/Unit/BENE/..." → "BENE"
  const parts = assetId.split("/");
  if (parts.length >= 3 && parts[0] === "Token" && parts[2] !== "none") return parts[2];
  return parts[0] || "?";
}

/** Classify bridge direction */
function bridgeDirection(tx: BridgeTx): "in" | "out" {
  if (tx.tx_type.includes("BridgeTokenIn") || tx.tx_type.includes("BatchBridgeTokenIn")) return "in";
  return "out";
}

/** Friendly method label */
function methodLabel(txType: string): string {
  if (txType.includes("BridgeTokenOut")) return "Bridge Out";
  if (txType.includes("BatchBridgeTokenIn")) return "Bridge In";
  return txType.split(":").pop() || txType;
}

// ── Token image component ──────────────────────────────────────────────

function TokenImg({ image, name }: { image?: string | null; name: string }) {
  const [err, setErr] = useState(false);
  const letter = (name.slice(0, 1) || "?").toUpperCase();
  const hue = (name.charCodeAt(0) * 17) % 360;
  if (image && !err) {
    return (
      <Image
        src={image}
        alt={name}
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
      className="inline-flex h-5 w-5 items-center justify-center rounded-full text-[8px] font-bold shrink-0"
      style={{ backgroundColor: `hsl(${hue} 35% 22%)`, color: `hsl(${hue} 50% 75%)` }}
    >
      {letter}
    </span>
  );
}

// ── Whale size indicator ───────────────────────────────────────────────

function BridgeSizeIcon({ usd }: { usd: number }) {
  const abs = Math.abs(usd);
  if (abs === 0) return null;
  // Shrimp < $10
  if (abs < 10)
    return <span className="text-[10px] ml-1" title={`$${abs.toFixed(2)}`}>🦐</span>;
  // Small fish < $100
  if (abs < 100)
    return <span className="text-[10px] ml-1" title={`$${abs.toFixed(2)}`}>🐟</span>;
  // Medium fish < $1K
  if (abs < 1000)
    return <span className="text-[10px] ml-1" title={`$${abs.toFixed(0)}`}>🐠</span>;
  // Dolphin < $10K
  if (abs < 10_000)
    return <span className="text-[10px] ml-1" title={`$${abs.toFixed(0)}`}>🐬</span>;
  // Whale < $100K
  if (abs < 100_000)
    return <span className="text-[10px] ml-1" title={`$${abs.toFixed(0)}`}>🐋</span>;
  // Mega whale >= $100K
  return <span className="text-[10px] ml-1" title={`$${abs.toFixed(0)}`}>🐋🔥</span>;
}

// ── Main component ─────────────────────────────────────────────────────

export function BridgeMonitorClient() {
  const [txs, setTxs] = useState<BridgeTx[]>([]);
  const [loading, setLoading] = useState(true);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [flashKeys, setFlashKeys] = useState<Set<string>>(new Set());
  const knownKeysRef = useRef<Set<string>>(new Set());
  const isFirstLoad = useRef(true);
  const [filter, setFilter] = useState<"all" | "in" | "out">("all");

  const fetchBridgeTxs = useCallback(async () => {
    try {
      const res = await fetch("/api/bridge-transactions?limit=100");
      if (!res.ok) return;
      const data: BridgeTx[] = await res.json();
      if (!Array.isArray(data)) return;

      // Flash new entries
      if (!isFirstLoad.current) {
        const newFlash = new Set<string>();
        for (const tx of data) {
          const k = tx.tx_number + "|" + tx.op_index;
          if (!knownKeysRef.current.has(k)) newFlash.add(k);
        }
        if (newFlash.size > 0) {
          setFlashKeys(newFlash);
          setTimeout(() => setFlashKeys(new Set()), 1200);
        }
      }

      const nextKeys = new Set<string>();
      for (const tx of data) nextKeys.add(tx.tx_number + "|" + tx.op_index);
      knownKeysRef.current = nextKeys;
      isFirstLoad.current = false;

      setTxs(data);
    } catch {
      /* ignore */
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    fetchBridgeTxs();
  }, [fetchBridgeTxs]);

  useEffect(() => {
    if (!autoRefresh) return;
    const id = setInterval(fetchBridgeTxs, 15_000);
    return () => clearInterval(id);
  }, [autoRefresh, fetchBridgeTxs]);

  // Collect asset IDs for token images
  const assetIds = useMemo(() => {
    const ids = new Set<string>();
    for (const tx of txs) {
      if (tx.asset_id) ids.add(tx.asset_id);
    }
    return Array.from(ids);
  }, [txs]);

  const tokenImages = useTokenImages(assetIds);

  // Compute stats
  const stats = useMemo(() => {
    let inCount = 0, outCount = 0, inUsd = 0, outUsd = 0;
    for (const tx of txs) {
      const dir = bridgeDirection(tx);
      if (dir === "in") { inCount++; inUsd += tx.usd_volume || 0; }
      if (dir === "out") { outCount++; outUsd += tx.usd_volume || 0; }
    }
    return { inCount, outCount, inUsd, outUsd };
  }, [txs]);

  // Filter txs
  const filtered = useMemo(() => {
    if (filter === "all") return txs;
    return txs.filter((tx) => bridgeDirection(tx) === filter);
  }, [txs, filter]);

  return (
    <div>
      {/* Header */}
      <div className="flex items-center justify-between mb-4">
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-2">
            <svg className="h-5 w-5 text-violet-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M4 20V10" /><path d="M20 20V10" /><path d="M2 20h20" />
              <path d="M4 10c0-4 3.5-7 8-7s8 3 8 7" />
              <path d="M9 20v-5" /><path d="M15 20v-5" /><path d="M4 15h16" />
            </svg>
            <h1 className="text-lg font-bold text-foreground">Bridge Monitor</h1>
          </div>
          <div className="flex items-center gap-1.5">
            <span className="relative flex h-2 w-2">
              <span className={`animate-ping absolute inline-flex h-full w-full rounded-full opacity-75 ${autoRefresh ? "bg-green-400" : "bg-muted-foreground"}`} />
              <span className={`relative inline-flex rounded-full h-2 w-2 ${autoRefresh ? "bg-green-500" : "bg-muted-foreground"}`} />
            </span>
            <span className="text-[10px] text-muted-foreground">{autoRefresh ? "Online" : "Paused"}</span>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={() => setAutoRefresh(!autoRefresh)}
            className={`text-[10px] px-2 py-1 rounded border transition-colors ${
              autoRefresh
                ? "border-green-500/40 text-green-400 bg-green-500/10 hover:bg-green-500/20"
                : "border-border text-muted-foreground hover:text-foreground hover:border-border"
            }`}
          >
            {autoRefresh ? "Pause" : "Resume"}
          </button>
          <button
            onClick={fetchBridgeTxs}
            className="text-[10px] px-2 py-1 rounded border border-border text-muted-foreground hover:text-foreground hover:border-primary/40 transition-colors"
          >
            Refresh
          </button>
        </div>
      </div>

      <p className="text-xs text-muted-foreground mb-4">
        Real-time cross-chain bridge transactions on GalaChain. Tracking Bridge In, Bridge Out, and Request transactions. Auto-refreshes every 15 seconds.
      </p>

      {/* Stats bar */}
      <div className="flex items-center gap-3 mb-4">
        <div className="flex items-center gap-2 rounded-md border border-border/40 bg-card/40 px-3 py-1.5">
          <div className="flex h-5 w-5 items-center justify-center rounded bg-green-500/10">
            <svg className="h-3 w-3 text-green-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 19V5" /><path d="M5 12l7-7 7 7" />
            </svg>
          </div>
          <span className="text-[10px] text-muted-foreground/60 uppercase tracking-wider font-medium">In</span>
          <span className="text-xs font-bold text-green-400 tabular-nums">{stats.inCount}</span>
          <span className="text-[10px] text-green-400/60 tabular-nums">{formatUsd(stats.inUsd)}</span>
        </div>
        <div className="flex items-center gap-2 rounded-md border border-border/40 bg-card/40 px-3 py-1.5">
          <div className="flex h-5 w-5 items-center justify-center rounded bg-red-500/10">
            <svg className="h-3 w-3 text-red-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 5v14" /><path d="M19 12l-7 7-7-7" />
            </svg>
          </div>
          <span className="text-[10px] text-muted-foreground/60 uppercase tracking-wider font-medium">Out</span>
          <span className="text-xs font-bold text-red-400 tabular-nums">{stats.outCount}</span>
          <span className="text-[10px] text-red-400/60 tabular-nums">{formatUsd(stats.outUsd)}</span>
        </div>
        <div className="flex items-center gap-2 rounded-md border border-border/40 bg-card/40 px-3 py-1.5">
          <span className="text-[10px] text-muted-foreground/60 uppercase tracking-wider font-medium">Net Flow</span>
          <span className={`text-xs font-bold tabular-nums ${stats.inUsd - stats.outUsd >= 0 ? "text-green-400" : "text-red-400"}`}>
            {stats.inUsd - stats.outUsd >= 0 ? "+" : ""}{formatUsd(stats.inUsd - stats.outUsd)}
          </span>
        </div>

        {/* Filter tabs */}
        <div className="flex items-center gap-1 ml-auto">
          {(["all", "in", "out"] as const).map((f) => (
            <button
              key={f}
              onClick={() => setFilter(f)}
              className={`text-[10px] px-2 py-1 rounded border transition-colors ${
                filter === f
                  ? "border-violet-500/40 text-violet-300 bg-violet-500/10"
                  : "border-border text-muted-foreground hover:text-foreground"
              }`}
            >
              {f === "all" ? "All" : f === "in" ? "Bridge In" : "Bridge Out"}
            </button>
          ))}
        </div>
      </div>

      {/* Table */}
      <div className="rounded-lg border border-border bg-card">
        <div className="overflow-x-auto">
          {loading ? (
            <div className="h-64 animate-pulse bg-muted/30 rounded" />
          ) : filtered.length === 0 ? (
            <p className="text-muted-foreground text-sm p-8 text-center">No bridge transactions found.</p>
          ) : (
            <table className="screener-table w-full text-xs">
              <thead>
                <tr className="border-b border-border text-muted-foreground text-[10px] uppercase tracking-wider">
                  <th className="px-4 py-2.5 text-left font-medium">Age</th>
                  <th className="px-4 py-2.5 text-left font-medium">Direction</th>
                  <th className="px-4 py-2.5 text-left font-medium">Method</th>
                  <th className="px-4 py-2.5 text-left font-medium">Token</th>
                  <th className="px-4 py-2.5 text-right font-medium">Amount</th>
                  <th className="px-4 py-2.5 text-right font-medium">USD Value</th>
                  <th className="px-4 py-2.5 text-left font-medium">From</th>
                  <th className="px-4 py-2.5 text-left font-medium">To</th>
                  <th className="px-4 py-2.5 text-right font-medium">Tx</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/40">
                {filtered.map((tx) => {
                  const dir = bridgeDirection(tx);
                  const sym = tokenSymbol(tx.asset_id);
                  const img = tx.asset_id ? tokenImages[tx.asset_id]?.image : null;
                  const key = tx.tx_number + "|" + tx.op_index;
                  const isNew = flashKeys.has(key);
                  const txShort = tx.tx_number.length > 12
                    ? `${tx.tx_number.slice(0, 6)}…${tx.tx_number.slice(-4)}`
                    : tx.tx_number;
                  const txUrl = `https://chainmeter.net/tx/index.html?tx=${encodeURIComponent(tx.tx_number)}`;

                  return (
                    <tr key={key} className={isNew ? "animate-trade-flash" : ""}>
                      <td className="px-4 py-2.5 text-muted-foreground whitespace-nowrap">
                        {timeAgo(tx.created_at)}
                      </td>
                      <td className="px-4 py-2.5 whitespace-nowrap">
                        {dir === "in" ? (
                          <span className="inline-flex items-center gap-1 font-medium text-green-400">
                            <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                              <path d="M12 19V5" /><path d="M5 12l7-7 7 7" />
                            </svg>
                            IN
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 font-medium text-red-400">
                            <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                              <path d="M12 5v14" /><path d="M19 12l-7 7-7-7" />
                            </svg>
                            OUT
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-2.5 whitespace-nowrap">
                        <span className="text-muted-foreground text-[10px]">{methodLabel(tx.tx_type)}</span>
                      </td>
                      <td className="px-4 py-2.5 whitespace-nowrap">
                        <div className="flex items-center gap-1.5">
                          <TokenImg image={img} name={sym} />
                          <span className="text-foreground font-medium">{sym}</span>
                        </div>
                      </td>
                      <td className="px-4 py-2.5 text-right tabular-nums text-foreground whitespace-nowrap">
                        {tx.quantity ? formatQty(tx.quantity) : "—"}
                        <span className="text-muted-foreground text-[10px] ml-1">{sym}</span>
                      </td>
                      <td className="px-4 py-2.5 text-right tabular-nums font-medium text-foreground whitespace-nowrap">
                        {tx.usd_volume ? formatUsd(tx.usd_volume) : "—"}
                        <BridgeSizeIcon usd={tx.usd_volume || 0} />
                      </td>
                      <td className="px-4 py-2.5 whitespace-nowrap">
                        <span className="text-muted-foreground text-[10px] font-mono" title={tx.sender}>
                          {shortAddr(tx.sender)}
                        </span>
                      </td>
                      <td className="px-4 py-2.5 whitespace-nowrap">
                        <span className="text-muted-foreground text-[10px] font-mono" title={tx.recipient}>
                          {shortAddr(tx.recipient)}
                        </span>
                      </td>
                      <td className="px-4 py-2.5 text-right">
                        <div className="inline-flex items-center gap-1.5 justify-end">
                          <a
                            href={txUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="font-mono text-violet-400/80 hover:text-violet-400 hover:underline transition-colors text-[10px]"
                            title={tx.tx_number}
                          >
                            {txShort}
                          </a>
                          <button
                            onClick={() => navigator.clipboard.writeText(tx.tx_number)}
                            className="text-muted-foreground/40 hover:text-violet-400 transition-colors shrink-0"
                            title="Copy transaction hash"
                          >
                            <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                              <rect x="9" y="9" width="13" height="13" rx="2" />
                              <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                            </svg>
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  );
}
