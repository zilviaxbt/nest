"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { Info, Pause, Play } from "lucide-react";
import { useLiveTrades } from "@/lib/hooks/useLiveTrades";
import { dedupeTrades, traderWallet, tradeRowKey, tradeSizeTier } from "@/lib/trade-display";
import { formatTimeAgo, formatUsdCompactCents, toFiniteNumber } from "@/lib/format";
import { encodePoolNameForUrl, tokenDisplayName } from "@/lib/utils";
import { shortenAddress, shortenHash } from "@/lib/explorer/format";
import { explorerAddressUrl, explorerTxUrl } from "@/lib/explorer/links";
import { useTraderProfiles } from "@/lib/profile/use-trader-profiles";
import { useWidgetSpark } from "./WidgetFrame";
import type { Trade } from "@/lib/types";
import type { LiveFeedRows } from "@/app/swap/MyNestClient";

/** Rows at or above this USD size get the WHALE tag instead of BUY/SELL. */
const WHALE_USD = 10_000;
/** Cap on remembered row keys — resets to the visible set when exceeded. */
const SEEN_CAP = 500;

/** View prefs owned by the widget (rows live in MyNestClient — they size the grid). */
const VIEW_PREFS_KEY = "mynest-livefeed-v1";

const ROW_OPTIONS: readonly LiveFeedRows[] = [10, 20, 30];

const MIN_USD_OPTIONS = [
  { value: 0, label: "All" },
  { value: 100, label: "$100+" },
  { value: 1_000, label: "$1K+" },
  { value: 10_000, label: "$10K+" },
] as const;

type SortMode = "new" | "top";

type FeedTag = { label: string; className: string };

function tagFor(t: Trade): FeedTag {
  const usd = toFiniteNumber(t.usd_volume);
  if (usd != null && usd >= WHALE_USD) {
    return { label: "WHALE", className: "text-primary" };
  }
  if (t.tx_subtype === "sell") {
    return { label: "SELL", className: "text-[hsl(var(--destructive))]" };
  }
  return { label: "BUY", className: "text-[hsl(var(--success))]" };
}

function pairLabel(t: Trade): string {
  const a = tokenDisplayName(t.swap_token_0_name);
  const b = tokenDisplayName(t.swap_token_1_name);
  if (a && b) return `${a}/${b}`;
  const poolName = (t as Record<string, unknown>)._pool_name;
  return typeof poolName === "string" && poolName ? poolName : "—";
}

/**
 * The wallet behind a trade — lib/trade-display's traderWallet, which already
 * knows the KNOWN_ROUTERS allowlist and falls back through creator. (An
 * earlier version of this widget rolled its own recipient-first version; that
 * duplicated this and knew less.) Returns "" when the row names nobody.
 */
function traderOf(t: Trade): string | null {
  return traderWallet(t) || null;
}

/** The transaction hash for a row, when the payload carries one. */
function txHashOf(t: Trade): string | null {
  const hash = typeof t.tx_number === "string" ? t.tx_number : "";
  return /^0x[0-9a-fA-F]{64}$/.test(hash) ? hash : null;
}

/** A non-human counterparty guess, with the reason it was made. */
type TraderFlag = { label: string; why: string };

/**
 * Classify counterparties from the feed itself — no extra requests, no
 * hardcoded address list that would rot.
 *
 * Two signals, both read off the live window:
 *  - Acts as SENDER on other trades. On this chain the router is the sender of
 *    every routed swap (observed: one address senders essentially all of them),
 *    so a wallet seen sending for others is routing, not trading. High signal.
 *  - Receives across many DISTINCT pairs. A person trades a handful of tokens;
 *    something touching several pairs in one short window is aggregating or
 *    botting. Weaker, hence "Potential" and a threshold above what a busy human
 *    plausibly hits.
 *
 * Deliberately hedged: these are inferences from a minutes-long window, not
 * facts, and the copy says so. Nothing is hidden or filtered on this basis —
 * the row still shows, it is only annotated.
 */
const AGGREGATOR_MIN_PAIRS = 3;

function classifyTraders(source: readonly Trade[]): Map<string, TraderFlag> {
  const senders = new Set<string>();
  const pairsByTrader = new Map<string, Set<string>>();

  for (const t of source) {
    const ext = t as Record<string, unknown>;
    const sender = typeof ext.sender === "string" ? ext.sender.toLowerCase() : "";
    if (sender) senders.add(sender);

    const trader = traderOf(t)?.toLowerCase();
    if (!trader) continue;
    const pair = pairLabel(t);
    const set = pairsByTrader.get(trader) ?? new Set<string>();
    set.add(pair);
    pairsByTrader.set(trader, set);
  }

  const out = new Map<string, TraderFlag>();
  for (const [trader, pairs] of pairsByTrader) {
    if (senders.has(trader)) {
      out.set(trader, {
        label: "Router",
        why: "This address sends swaps on behalf of other wallets in this feed, which is what a router or aggregator contract does — it is probably not the person who placed the trade.",
      });
      continue;
    }
    if (pairs.size >= AGGREGATOR_MIN_PAIRS) {
      out.set(trader, {
        label: "Potential aggregator",
        why: `Received swap output across ${pairs.size} different pairs in this short window — more like an aggregator or bot than one person trading. A guess from the visible feed, not a verified label.`,
      });
    }
  }
  return out;
}

/**
 * The trade's chart, or null when the row carries no pool to point at — the
 * same resolution order the Live Feed page uses (pool_name first, then the
 * pool address). Null means the label renders as plain text rather than a
 * link that would 404: a dead link is worse than no link.
 */
function pairHref(t: Trade): string | null {
  const ext = t as Record<string, unknown>;
  const poolName = typeof ext._pool_name === "string" ? ext._pool_name : "";
  if (poolName) return `/pair/${encodePoolNameForUrl(poolName)}`;
  const poolAddr = typeof ext._pool_address === "string" ? ext._pool_address : "";
  return poolAddr ? `/pair/${encodeURIComponent(poolAddr)}` : null;
}

/** Fixed row height in viewport mode — the scroller shows viewport.rows of these. */
const VIEWPORT_ROW_PX = 28;

/**
 * My Nest live-feed widget on the real trade stream. Row count is a lifted
 * pref (it drives the widget's grid height); min-size filter and sort are
 * local. Rows stretch to fill the panel so no height shows dead space.
 *
 * `viewport` mode (the /screener seat, owner request 2026-08-26): no row
 * picker — the card holds a fixed window of `viewport.rows` rows and keeps
 * `viewport.buffer` trades loaded behind it, scrollable with the wheel.
 * Rows take a fixed height there so exactly `viewport.rows` fit the window.
 */
export function LiveFeedWidget({
  rows = 10,
  onRowsChange,
  viewport,
}: {
  rows?: LiveFeedRows;
  onRowsChange?: (rows: LiveFeedRows) => void;
  viewport?: { rows: number; buffer: number };
}) {
  const liveTrades = useLiveTrades();
  const [paused, setPaused] = useState(false);
  const [minUsd, setMinUsd] = useState<number>(0);
  // Largest by default (owner call): the point of a glanceable feed is the
  // trades worth noticing, and newest-first buries a whale under dust seconds
  // later. A stored preference still wins — this is only the first-run default.
  const [sort, setSort] = useState<SortMode>("top");
  // Community filter: only trades whose wallet has claimed a /social profile.
  const [claimedOnly, setClaimedOnly] = useState(false);
  const frozenRef = useRef<Trade[]>([]);
  if (!paused) frozenRef.current = liveTrades;
  const source = paused ? frozenRef.current : liveTrades;

  // Resolved over the WHOLE window (not the visible slice) so the claimed
  // filter can look past what happens to be on screen. Must sit above the
  // row build below, which calls claimedTrades().
  const {
    profileFor,
    claimedOnly: claimedTrades,
    resolving: profilesResolving,
    claimedWallets,
  } = useTraderProfiles(source);

  useEffect(() => {
    try {
      const raw = window.localStorage.getItem(VIEW_PREFS_KEY);
      if (!raw) return;
      const p = JSON.parse(raw) as { minUsd?: unknown; sort?: unknown; claimedOnly?: unknown };
      if (MIN_USD_OPTIONS.some((o) => o.value === p.minUsd)) {
        setMinUsd(p.minUsd as number);
      }
      if (p.sort === "new" || p.sort === "top") setSort(p.sort);
      if (typeof p.claimedOnly === "boolean") setClaimedOnly(p.claimedOnly);
    } catch {
      /* ignore */
    }
  }, []);

  useEffect(() => {
    try {
      window.localStorage.setItem(VIEW_PREFS_KEY, JSON.stringify({ minUsd, sort, claimedOnly }));
    } catch {
      /* ignore */
    }
  }, [minUsd, sort, claimedOnly]);

  const trades = (() => {
    let out = dedupeTrades(source);
    if (minUsd > 0) {
      out = out.filter((t) => {
        const usd = toFiniteNumber(t.usd_volume);
        return usd != null && usd >= minUsd;
      });
    }
    // Community filter runs BEFORE the row slice, so "top 10 claimed" means
    // the ten largest claimed trades — not "claimed ones among the top ten".
    // Not memoized: it reads the profile cache, which mutates under a
    // subscription rather than changing identity, so a memo would go stale.
    if (claimedOnly) out = claimedTrades(out);
    if (sort === "top") {
      out = [...out].sort(
        (a, b) =>
          (toFiniteNumber(b.usd_volume) ?? 0) - (toFiniteNumber(a.usd_volume) ?? 0),
      );
    }
    return out.slice(0, viewport ? viewport.buffer : rows);
  })();

  // Classified over the WHOLE window: a 10-row view sorted by size would never
  // see the repetition that gives an aggregator away.
  const traderFlags = useMemo(() => classifyTraders(source), [source]);

  const seenRef = useRef<Set<string>>(new Set());
  const [, forceTick] = useState(0);
  const spark = useWidgetSpark();
  // View-settings signature: rows revealed by a filter/sort/rows change are
  // not market ticks — they must never fire the frame spark.
  const settingsKey = `${minUsd}|${sort}|${rows}|${paused}|${claimedOnly}`;
  const lastSettingsKey = useRef(settingsKey);

  // Re-render every 10s so the age column stays honest between polls.
  // Skips hidden tabs — no wasted renders while the dashboard is backgrounded.
  useEffect(() => {
    if (paused) return;
    const id = window.setInterval(() => {
      if (document.hidden) return;
      forceTick((n) => n + 1);
    }, 10_000);
    return () => window.clearInterval(id);
  }, [paused]);

  // Track which rows have been seen so only genuinely new rows flash.
  const isNew = (key: string) => {
    if (seenRef.current.has(key)) return false;
    return seenRef.current.size > 0; // first batch renders without flashing
  };
  useEffect(() => {
    const firstBatch = seenRef.current.size === 0;
    const settingsChanged = lastSettingsKey.current !== settingsKey;
    lastSettingsKey.current = settingsKey;
    let newPrints = false;
    for (const t of trades) {
      const key = tradeRowKey(t);
      if (!seenRef.current.has(key)) newPrints = true;
      seenRef.current.add(key);
    }
    if (seenRef.current.size > SEEN_CAP) {
      seenRef.current = new Set(trades.map(tradeRowKey));
    }
    // Live emphasis (Widget chrome): a genuine trade print fires the frame's
    // one-shot spark — never the first paint, a settings change, or a pause.
    if (newPrints && !firstBatch && !settingsChanged && !paused) spark();
  });

  const cycleMinUsd = () => {
    const i = MIN_USD_OPTIONS.findIndex((o) => o.value === minUsd);
    setMinUsd(MIN_USD_OPTIONS[(i + 1) % MIN_USD_OPTIONS.length]!.value);
  };
  const minLabel =
    MIN_USD_OPTIONS.find((o) => o.value === minUsd)?.label ?? "All";

  return (
    <div className="flex h-full flex-col">
      {/* Controls: rows / min-size / sort. Buttons speak sans, never uppercase
          (component grammar); the numerics stay mono. */}
      <div className="flex h-6 shrink-0 items-center gap-2 border-b border-border px-2 text-[10px] font-medium text-muted-foreground">
        {onRowsChange && !viewport ? (
          <>
            <span className="flex items-center gap-1" role="group" aria-label="Visible rows">
              {ROW_OPTIONS.map((n) => (
                <button
                  key={n}
                  type="button"
                  onClick={() => onRowsChange(n)}
                  aria-pressed={rows === n}
                  className={`rgl-no-drag num rounded-sm px-1 py-px transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
                    rows === n
                      ? "bg-primary/10 text-primary"
                      : "hover:text-foreground"
                  }`}
                >
                  {n}
                </button>
              ))}
            </span>
            <span aria-hidden className="text-border">|</span>
          </>
        ) : null}
        <button
          type="button"
          onClick={cycleMinUsd}
          className={`rgl-no-drag rounded-sm px-1 py-px transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
            minUsd > 0 ? "bg-primary/10 text-primary" : "hover:text-foreground"
          }`}
          title="Only show trades at or above this size"
        >
          Min <span className="num">{minLabel}</span>
        </button>
        <span aria-hidden className="text-border">|</span>
        <button
          type="button"
          onClick={() => setSort((s) => (s === "new" ? "top" : "new"))}
          className="rgl-no-drag rounded-sm px-1 py-px transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 hover:text-foreground"
          title="Sort by newest or largest"
        >
          Sort <span className="text-foreground">{sort === "new" ? "Newest" : "Largest"}</span>
        </button>
        <span aria-hidden className="text-border">|</span>
        <button
          type="button"
          onClick={() => setClaimedOnly((v) => !v)}
          aria-pressed={claimedOnly}
          className={`rgl-no-drag rounded-sm px-1 py-px transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
            claimedOnly ? "bg-primary/10 text-primary" : "hover:text-foreground"
          }`}
          title="Only show trades by wallets that have claimed a profile on Social"
        >
          Claimed
        </button>
      </div>

      <div
        className={`flex flex-col px-1.5 py-1 ${
          viewport
            ? // Fixed window: exactly viewport.rows rows tall, the buffer
              // behind it reachable with the wheel. overscroll-contain keeps
              // an end-of-list wheel tick from yanking the page.
              "overflow-y-auto overscroll-contain"
            : "min-h-0 flex-1 overflow-hidden"
        }`}
        style={viewport ? { height: viewport.rows * VIEWPORT_ROW_PX + 8 } : undefined}
      >
        {trades.length === 0 ? (
          <div className="flex flex-1 items-center justify-center px-3 text-center font-mono text-[11px] uppercase tracking-widest text-muted-foreground">
            {/* Order matters: "still asking" must never be reported as "none
                found", and the claimed filter's own empty state names itself
                so it never looks like the feed died. */}
            {claimedOnly && profilesResolving
              ? "Checking claimed wallets…"
              : claimedOnly
                ? `No trades from claimed wallets in this window${
                    claimedWallets > 0 ? "" : " — none of these traders have claimed a profile yet"
                  }`
                : minUsd > 0
                  ? `No trades ≥ ${minLabel}`
                  : "Syncing — live index"}
          </div>
        ) : (
          trades.map((t) => {
            const key = tradeRowKey(t);
            const tag = tagFor(t);
            const usd = toFiniteNumber(t.usd_volume);
            const tier = tradeSizeTier(usd);
            const pair = pairLabel(t);
            const href = pairHref(t);
            const trader = traderOf(t);
            // A claimed profile names the wallet; otherwise the truncated
            // address stands. Never a fabricated handle, and never blank when
            // the address is known — undefined (still loading) and null
            // (confirmed unclaimed) both fall through to the address, so no
            // "loading" state ever flashes in a row that updates every 10s.
            const traderProfile = trader ? profileFor(trader) : undefined;
            const traderLabel = trader
              ? (traderProfile?.displayName ?? shortenAddress(trader, 4))
              : null;
            const flag = trader ? traderFlags.get(trader.toLowerCase()) : undefined;
            const txHash = txHashOf(t);
            return (
              <div
                key={key}
                className={`flex items-center gap-2 border-b border-border/50 px-1 font-mono text-[11px] last:border-0 ${
                  viewport ? "shrink-0" : "min-h-0 flex-1"
                } ${
                  isNew(key)
                    ? "motion-safe:animate-[landing-fade-up_0.4s_ease-out]"
                    : ""
                }`}
                style={viewport ? { height: VIEWPORT_ROW_PX } : undefined}
              >
                <span className={`w-11 shrink-0 uppercase ${tag.className}`}>
                  {tag.label}
                </span>
                <span className="min-w-0 flex-1 truncate text-foreground/75">
                  {usd != null ? formatUsdCompactCents(usd) : "—"} ·{" "}
                  {href ? (
                    // rgl-no-drag: the widget grid owns pointer-drag, and without
                    // it a click on the link is swallowed as a drag start.
                    <Link
                      href={href}
                      className="rgl-no-drag rounded-sm text-foreground transition-colors hover:text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                      title={`Open ${pair} chart`}
                    >
                      {pair}
                    </Link>
                  ) : (
                    pair
                  )}
                  {tier && usd != null && usd >= WHALE_USD ? ` ${tier.emoji}` : ""}
                </span>
                {traderLabel && trader ? (
                  <span className="hidden shrink-0 items-center gap-1 sm:flex">
                    <Link
                      href={explorerAddressUrl(trader)}
                      title={
                        traderProfile
                          ? `${traderProfile.displayName} — ${trader}`
                          : trader
                      }
                      className={`rgl-no-drag max-w-[9rem] truncate rounded-sm transition-colors hover:text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
                        traderProfile
                          ? "font-sans font-semibold text-foreground/80"
                          : "text-muted-foreground/70"
                      }`}
                    >
                      {traderLabel}
                    </Link>
                    {flag ? (
                      // The label is an inference, so it ships with its reason
                      // attached rather than as a bare verdict. aria-label
                      // carries the same text the pointer gets.
                      <span
                        role="img"
                        tabIndex={0}
                        aria-label={`${flag.label}. ${flag.why}`}
                        title={`${flag.label} — ${flag.why}`}
                        className="rgl-no-drag inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full text-muted-foreground/60 transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                      >
                        <Info className="h-3 w-3" aria-hidden />
                      </span>
                    ) : null}
                  </span>
                ) : null}
                {txHash ? (
                  <Link
                    href={explorerTxUrl(txHash)}
                    title={`Transaction ${txHash}`}
                    className="rgl-no-drag hidden shrink-0 rounded-sm text-muted-foreground/50 transition-colors hover:text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 md:block"
                  >
                    {shortenHash(txHash, 4)}
                  </Link>
                ) : null}
                <span className="shrink-0 text-muted-foreground">
                  {formatTimeAgo(t.created_at, { suffix: false })}
                </span>
              </div>
            );
          })
        )}
      </div>

      <div className="flex h-7 shrink-0 items-stretch border-t border-border">
        <button
          type="button"
          onClick={() => setPaused((p) => !p)}
          aria-pressed={paused}
          className={`rgl-no-drag flex items-center gap-1.5 border-r border-border px-2.5 text-[11px] font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50 ${
            paused
              ? "text-primary"
              : "text-muted-foreground hover:text-foreground"
          }`}
          title={paused ? "Resume the live feed" : "Pause the live feed"}
        >
          {paused ? <Play className="h-3 w-3" /> : <Pause className="h-3 w-3" />}
          {paused ? "Resume" : "Pause"}
        </button>
        <Link
          href="/live-feed"
          className="rgl-no-drag flex flex-1 items-center justify-between px-2.5 text-[11px] font-medium text-muted-foreground transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50 hover:text-foreground"
        >
          <span>Open full feed</span>
          <span aria-hidden>→</span>
        </Link>
      </div>
    </div>
  );
}
