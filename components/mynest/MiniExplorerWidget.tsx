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
import { useState, type FormEvent } from "react";
import { ArrowLeft, ExternalLink, Search } from "lucide-react";
import { usePoll } from "@/lib/hooks/usePoll";
import {
  formatNative,
  formatNumber,
  formatUsd,
  shortenAddress,
  shortenHash,
  timeAgo,
} from "@/lib/explorer/format";
import type { AddressDetail, OverviewResponse, Paginated, TxSummary } from "@/lib/explorer/types";

const POLL_MS = 15_000;
const BLOCK_ROWS = 4;
const TX_ROWS = 5;
const LOOKUP_TX_ROWS = 4;

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;

/** A settled address lookup: the overview panel's data, or why there is none. */
type Lookup =
  | { state: "loading"; address: string }
  | { state: "not-found"; address: string }
  | { state: "error"; address: string }
  | { state: "ok"; address: string; detail: AddressDetail; txs: TxSummary[] };

/** Epoch ms of the last good overview payload — the frame tick's getter
 * (the LiveActivity / RoostClient fetch-site pattern). */
let miniExplorerLastFetchMs: number | null = null;
export function getMiniExplorerLastFetch(): number | null {
  return miniExplorerLastFetchMs;
}

/** Poll is 15s against a 3s-TTL BFF cache; two missed rounds reads stale. */
export const MINI_EXPLORER_BUDGET_MS = 45_000;

function Stat({ label, value, tone }: { label: string; value: string; tone?: string }) {
  return (
    <div className="min-w-0">
      <p className="truncate font-mono text-[8px] uppercase tracking-wider text-muted-foreground">
        {label}
      </p>
      <p className={`num truncate text-[12px] font-semibold ${tone ?? "text-foreground"}`}>
        {value}
      </p>
    </div>
  );
}

/** Deterministic identity tint for a method/category name — the sanctioned
 * chart ramp (NewsWidget's category-chip precedent), so every theme re-tints
 * it and the same method always wears the same color. */
const METHOD_TINTS = [
  "text-chart-1",
  "text-chart-2",
  "text-chart-3",
  "text-chart-4",
  "text-chart-5",
] as const;
function methodTint(label: string): string {
  let h = 0;
  for (let i = 0; i < label.length; i++) h = (h * 31 + label.charCodeAt(i)) | 0;
  return METHOD_TINTS[Math.abs(h) % METHOD_TINTS.length]!;
}

export function MiniExplorerWidget() {
  const [overview, setOverview] = useState<OverviewResponse | null>(null);
  const [failed, setFailed] = useState(false);
  const [query, setQuery] = useState("");
  /** Non-null while the widget shows an address overview instead of the feed. */
  const [lookup, setLookup] = useState<Lookup | null>(null);
  const [queryHint, setQueryHint] = useState<string | null>(null);

  const runLookup = async (address: string) => {
    setLookup({ state: "loading", address });
    try {
      const [detailRes, txRes] = await Promise.all([
        fetch(`/api/explorer/addresses/${address}`, { cache: "no-store" }),
        fetch(`/api/explorer/addresses/${address}/transactions?limit=${LOOKUP_TX_ROWS}`, {
          cache: "no-store",
        }),
      ]);
      if (detailRes.status === 404) {
        setLookup({ state: "not-found", address });
        return;
      }
      if (!detailRes.ok) throw new Error(String(detailRes.status));
      const detail = (await detailRes.json()) as AddressDetail;
      const txs = txRes.ok ? ((await txRes.json()) as Paginated<TxSummary>).items ?? [] : [];
      setLookup({ state: "ok", address, detail, txs });
    } catch {
      setLookup({ state: "error", address });
    }
  };

  const onSearch = (e: FormEvent) => {
    e.preventDefault();
    const q = query.trim();
    setQueryHint(null);
    if (ADDRESS_RE.test(q)) {
      void runLookup(q);
    } else if (TX_HASH_RE.test(q)) {
      // A tx hash has no mini view — the detail page IS the overview.
      window.open(`/explorer/tx/${q}`, "_blank", "noopener");
    } else if (/^\d+$/.test(q) && q.length <= 12) {
      window.open(`/explorer/block/${q}`, "_blank", "noopener");
    } else if (q) {
      setQueryHint("Enter a 0x… address (or a tx hash / block number).");
    }
  };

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
        {/* Accent voices mirror the full page's StatCards: block in primary,
            lag speaking health — success calm, heat when it runs behind. */}
        <Stat
          label="Block"
          tone="text-primary"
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
          tone={
            network.indexerLag != null && network.indexerLag > 5 ? "text-heat" : "text-success"
          }
          value={network.indexerLag != null ? `${network.indexerLag} blk` : "—"}
        />
      </div>

      {/* Search — the full page's search shrunk to one input: an address
          opens the mini overview below; tx hashes and block numbers go
          straight to their detail pages (owner ruling 2026-08-26). */}
      <form onSubmit={onSearch} className="flex shrink-0 items-center gap-1.5 border-b border-border px-2 py-1.5">
        <Search className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search address / tx / block…"
          autoComplete="off"
          spellCheck={false}
          className="rgl-no-drag num h-6 w-full min-w-0 flex-1 rounded border-0 bg-transparent text-[11px] text-foreground placeholder:text-muted-foreground/60 focus:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
          aria-label="Search the explorer"
        />
        {lookup ? (
          <button
            type="button"
            onClick={() => {
              setLookup(null);
              setQuery("");
              setQueryHint(null);
            }}
            className="rgl-no-drag flex shrink-0 items-center gap-1 rounded px-1 text-[10px] font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            <ArrowLeft className="h-3 w-3" aria-hidden />
            Back
          </button>
        ) : null}
      </form>
      {queryHint ? (
        <p className="shrink-0 border-b border-border px-2.5 py-1 font-mono text-[10px] text-muted-foreground">
          {queryHint}
        </p>
      ) : null}

      {lookup ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-1.5 py-1">
          {lookup.state === "loading" ? (
            <div className="flex flex-1 items-center justify-center font-mono text-[11px] uppercase tracking-widest text-muted-foreground">
              Looking up {shortenAddress(lookup.address, 4)}…
            </div>
          ) : lookup.state === "not-found" ? (
            <div className="flex flex-1 items-center justify-center px-3 text-center font-mono text-[11px] uppercase tracking-widest text-muted-foreground">
              Address not seen on this chain yet
            </div>
          ) : lookup.state === "error" ? (
            <div className="flex flex-1 items-center justify-center px-3 text-center font-mono text-[11px] uppercase tracking-widest text-muted-foreground">
              Lookup failed — try again
            </div>
          ) : (
            <>
              <div className="flex items-center gap-2 px-1 pb-1">
                <span className="num min-w-0 truncate text-[12px] font-semibold text-foreground">
                  {lookup.detail.displayName ?? shortenAddress(lookup.address, 8)}
                </span>
                {lookup.detail.isContract ? (
                  <span className="shrink-0 rounded-full border border-border px-1.5 py-px font-mono text-[8px] uppercase tracking-wider text-muted-foreground">
                    Contract
                  </span>
                ) : null}
              </div>
              <div className="grid shrink-0 grid-cols-2 gap-x-3 gap-y-1 px-1 pb-1.5">
                <Stat
                  label="Balance"
                  tone="text-primary"
                  value={`${formatNative(lookup.detail.nativeBalance, lookup.detail.nativeSymbol, 4)}${
                    lookup.detail.nativeUsd != null ? ` · ${formatUsd(lookup.detail.nativeUsd)}` : ""
                  }`}
                />
                <Stat label="Transactions" value={formatNumber(lookup.detail.transactionCount, 0)} />
                <Stat
                  label="Counterparties"
                  value={formatNumber(lookup.detail.uniqueCounterparties, 0)}
                />
                <Stat
                  label="Last seen"
                  value={lookup.detail.lastSeenTs != null ? timeAgo(lookup.detail.lastSeenTs) : "—"}
                />
              </div>
              {lookup.txs.length > 0 ? (
                <>
                  <p className="terminal-title shrink-0 px-1 pb-0.5">Recent transactions</p>
                  {lookup.txs.map((t) => (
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
                      {(() => {
                        const method = t.methodName ?? t.category ?? "transfer";
                        return (
                          <span className={`min-w-0 flex-1 truncate ${methodTint(method)}`}>
                            {method}
                            {t.status === 0 ? (
                              <span className="text-destructive"> · failed</span>
                            ) : null}
                          </span>
                        );
                      })()}
                      <span className="shrink-0 text-muted-foreground">{timeAgo(t.ts)}</span>
                    </div>
                  ))}
                </>
              ) : null}
              <a
                href={`/explorer/address/${lookup.address}`}
                target="_blank"
                rel="noopener noreferrer"
                className="rgl-no-drag mx-1 mt-2 inline-flex h-7 shrink-0 items-center justify-center gap-1.5 rounded border border-btn/50 bg-transparent px-3 text-[11px] font-semibold text-btn-ink transition-colors duration-150 hover:border-primary hover:bg-primary/10 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
              >
                Open in Explorer
                <ExternalLink className="h-3 w-3" />
              </a>
            </>
          )}
        </div>
      ) : (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden px-1.5 py-1">
        <p className="terminal-title shrink-0 px-1 pb-0.5">Latest blocks</p>
        {latestBlocks.slice(0, BLOCK_ROWS).map((b) => (
          <div
            key={b.hash}
            className="flex shrink-0 items-center gap-2 border-b border-border/50 px-1 py-[3px] font-mono text-[11px]"
          >
            <Link
              href={`/explorer/block/${b.number}`}
              className="rgl-no-drag num shrink-0 rounded font-semibold text-primary transition-colors hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
            >
              #{b.number.toLocaleString()}
            </Link>
            <span className="min-w-0 flex-1 truncate text-muted-foreground">
              {b.txCount} txs
              {b.failedTxCount > 0 ? (
                <span className="text-destructive"> · {b.failedTxCount} failed</span>
              ) : null}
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
            {(() => {
              const method = t.methodName ?? t.category ?? (t.createdContract ? "deploy" : "transfer");
              return (
                <span className={`min-w-0 flex-1 truncate ${methodTint(method)}`}>
                  {method}
                  {t.status === 0 ? <span className="text-destructive"> · failed</span> : null}
                </span>
              );
            })()}
            {/* Zero-value prints are dust — they whisper; real value speaks. */}
            <span
              className={`num shrink-0 ${
                t.value === "0" ? "text-muted-foreground/60" : "font-semibold text-foreground"
              }`}
            >
              {formatNative(t.value, sym, 3)}
            </span>
            <span className="shrink-0 text-muted-foreground">{timeAgo(t.ts)}</span>
          </div>
        ))}
      </div>
      )}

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
