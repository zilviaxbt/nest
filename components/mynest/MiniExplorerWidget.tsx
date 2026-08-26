"use client";

/**
 * Mini Explorer — the /explorer front page shrunk to a dashboard cell (owner
 * request 2026-08-26: "a mini version explorer about the same size as the
 * Hottest Pairs widget"). One poll of the same BFF overview the full page
 * renders from: a four-stat band, the freshest blocks and transactions as
 * compact mono rows, and a footer that opens the real thing. Failure rule
 * (NewLaunchesSection precedent): an HTTP error keeps the last good payload —
 * a blip must never blank a populated widget.
 */

import Link from "next/link";
import { useState } from "react";
import { usePoll } from "@/lib/hooks/usePoll";
import {
  formatNative,
  formatNumber,
  shortenHash,
  timeAgo,
} from "@/lib/explorer/format";
import type { OverviewResponse } from "@/lib/explorer/types";

const POLL_MS = 15_000;
const BLOCK_ROWS = 4;
const TX_ROWS = 5;

/** Epoch ms of the last good overview payload — the frame tick's getter
 * (the LiveActivity / RoostClient fetch-site pattern). */
let miniExplorerLastFetchMs: number | null = null;
export function getMiniExplorerLastFetch(): number | null {
  return miniExplorerLastFetchMs;
}

/** Poll is 15s against a 3s-TTL BFF cache; two missed rounds reads stale. */
export const MINI_EXPLORER_BUDGET_MS = 45_000;

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <p className="truncate font-mono text-[8px] uppercase tracking-wider text-muted-foreground">
        {label}
      </p>
      <p className="num truncate text-[12px] font-semibold text-foreground">{value}</p>
    </div>
  );
}

export function MiniExplorerWidget() {
  const [overview, setOverview] = useState<OverviewResponse | null>(null);
  const [failed, setFailed] = useState(false);

  usePoll(
    async () => {
      try {
        const res = await fetch("/api/explorer/overview", { cache: "no-store" });
        if (!res.ok) throw new Error(String(res.status));
        const data = (await res.json()) as OverviewResponse;
        if (!data?.network) throw new Error("unexpected payload");
        miniExplorerLastFetchMs = Date.now();
        setOverview(data);
        setFailed(false);
      } catch {
        // keep the last good payload; only an empty widget admits failure
        setFailed(true);
      }
    },
    { intervalMs: POLL_MS },
  );

  if (!overview) {
    return (
      <div className="flex h-full items-center justify-center px-3 text-center font-mono text-[11px] uppercase tracking-widest text-muted-foreground">
        {failed ? "Explorer feed unavailable — retrying" : "Syncing — explorer"}
      </div>
    );
  }

  const { network, latestBlocks, latestTransactions } = overview;
  const sym = network.nativeSymbol || "ETH";

  return (
    <div className="flex h-full flex-col">
      {/* Stat band — the front page's headline numbers, four across. */}
      <div className="grid shrink-0 grid-cols-4 gap-2 border-b border-border px-2.5 py-1.5">
        <Stat
          label="Block"
          value={network.latestBlock != null ? `#${network.latestBlock.toLocaleString()}` : "—"}
        />
        <Stat
          label="Blk time"
          value={network.avgBlockTime != null ? `${network.avgBlockTime.toFixed(1)}s` : "—"}
        />
        <Stat
          label="Txns 24h"
          value={network.transactions24h != null ? formatNumber(network.transactions24h, 0) : "—"}
        />
        <Stat
          label="Lag"
          value={network.indexerLag != null ? `${network.indexerLag} blk` : "—"}
        />
      </div>

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden px-1.5 py-1">
        <p className="terminal-title shrink-0 px-1 pb-0.5">Latest blocks</p>
        {latestBlocks.slice(0, BLOCK_ROWS).map((b) => (
          <div
            key={b.hash}
            className="flex shrink-0 items-center gap-2 border-b border-border/50 px-1 py-[3px] font-mono text-[11px]"
          >
            <Link
              href={`/explorer/block/${b.number}`}
              className="rgl-no-drag num shrink-0 rounded font-semibold text-foreground transition-colors hover:text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
            >
              #{b.number.toLocaleString()}
            </Link>
            <span className="min-w-0 flex-1 truncate text-muted-foreground">
              {b.txCount} txs
              {b.failedTxCount > 0 ? ` · ${b.failedTxCount} failed` : ""}
            </span>
            <span className="shrink-0 text-muted-foreground">{timeAgo(b.ts)}</span>
          </div>
        ))}

        <p className="terminal-title shrink-0 px-1 pb-0.5 pt-1.5">Latest transactions</p>
        {latestTransactions.slice(0, TX_ROWS).map((t) => (
          <div
            key={t.hash}
            className="flex shrink-0 items-center gap-2 border-b border-border/50 px-1 py-[3px] font-mono text-[11px] last:border-0"
          >
            <Link
              href={`/explorer/tx/${t.hash}`}
              className="rgl-no-drag shrink-0 rounded text-foreground transition-colors hover:text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
            >
              {shortenHash(t.hash, 5)}
            </Link>
            <span className="min-w-0 flex-1 truncate text-muted-foreground">
              {t.methodName ?? t.category ?? (t.createdContract ? "deploy" : "transfer")}
              {t.status === 0 ? " · failed" : ""}
            </span>
            <span className="num shrink-0 text-foreground/75">
              {formatNative(t.value, sym, 3)}
            </span>
            <span className="shrink-0 text-muted-foreground">{timeAgo(t.ts)}</span>
          </div>
        ))}
      </div>

      <div className="flex h-7 shrink-0 items-stretch border-t border-border">
        <Link
          href="/explorer"
          className="rgl-no-drag flex flex-1 items-center justify-between px-2.5 text-[11px] font-medium text-muted-foreground transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50 hover:text-foreground"
        >
          <span>Open Explorer</span>
          <span aria-hidden>→</span>
        </Link>
      </div>
    </div>
  );
}
