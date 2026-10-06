"use client";

/**
 * The verified Top Traders board (competitive mandate 2026-08-23): global
 * clamp-PnL rankings straight off the chain — the anti-fake-PnL statement.
 * Every figure traces to receipts: rows expand into the per-pair breakdown
 * and the trader's archived trades, each with its transaction hash.
 *
 * Honesty grammar: the window strip prints the board's real floors and
 * refresh age; the methodology line states the clamp rule in one sentence;
 * numbers land as em dashes when absent, never invented.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { EM_DASH, formatTimeAgo, formatUsdCompact } from "@/lib/format";
import { shortenAddress } from "@/lib/explorer/format";
import { WalletConnectModal } from "@/components/wallet/WalletConnectModal";
import { useWallet } from "@/lib/wallet/context";
import {
  followWallet,
  unfollowWallet,
  useFollowedWallets,
  type FollowRefusal,
  type FollowState,
} from "@/lib/follows/useFollowedWallets";
import { useProfiles } from "@/lib/profile/use-profiles";
import { ProfileAvatarThumb } from "@/components/social/ProfileIdentity";
import type { PublicProfile } from "@/lib/profile/types";

/* ── Data ────────────────────────────────────────────────────────────── */

interface BoardRow {
  trader: string;
  realizedPnl: number;
  volumeUsd: number;
  tradeCount: number;
  /** Of tradeCount, those the indexer could value — see CoverageCell. */
  pricedTradeCount?: number;
  tokenCount: number;
  winTokens: number;
  lossTokens: number;
  lastTs: number;
  /** Non-null when the wallet reads as automated — see the notice below. */
  automatedReason?: string | null;
  /** Placeholder row injected by TRADER_BOARD_DEMO_PIN — never real trading. */
  demo?: boolean;
}

interface BoardPayload {
  rows?: BoardRow[];
  computedTs?: number | null;
  minTrades?: number;
  minVolumeUsd?: number;
  automatedHidden?: number;
  includeAutomated?: boolean;
  automatedCriteria?: {
    minTrades: number;
    minTokens: number;
    minTradesPerToken: number;
    grinderMinTrades: number;
    maxTradesPerDay?: number;
  };
}

interface DetailPayload {
  breakdown?: {
    totals?: {
      realizedPnl: number;
      volumeUsd: number;
      tradeCount: number;
      pricedTradeCount?: number;
      tokenCount: number;
    };
    tokens?: Array<{
      token: string;
      symbol: string;
      logoUrl: string | null;
      realizedPnl: number;
      boughtUsd: number;
      soldUsd: number;
      tradeCount: number;
      pricedTradeCount?: number;
      stale?: boolean;
      lastTs: number;
    }>;
  };
  trades?: Array<{
    txHash: string;
    pair: string;
    side: string;
    amountUsd: number | null;
    ts: number;
  }>;
}

/** Token rows shown in a drill-down before the "and N more" line. */
const TOKEN_ROWS = 8;

/** Data-age stamp at THIS fetch site (the house data-age tick pattern). */
let lastFetchMs = 0;
export function getTopTradersLastFetch(): number {
  return lastFetchMs;
}

/* ── Formatting ──────────────────────────────────────────────────────── */

function signedUsd(n: number): { text: string; cls: string } {
  // A number we do not have is an em dash, never a zero we made up.
  if (!Number.isFinite(n)) return { text: EM_DASH, cls: "text-muted-foreground" };
  if (n === 0) return { text: formatUsdCompact(0), cls: "text-muted-foreground" };
  const text = `${n > 0 ? "+" : "−"}${formatUsdCompact(Math.abs(n))}`;
  return { text, cls: n > 0 ? "text-positive-text" : "text-negative-text" };
}

function winRateText(win: number, loss: number): string {
  const total = win + loss;
  if (!Number.isFinite(total) || total === 0) return EM_DASH;
  return `${Math.round((win / total) * 100)}%`;
}

/**
 * The label on a suspected market maker / MEV bot. Says "suspected" on the
 * face of it, never just "bot": this is a read of public behaviour, and being
 * wrong about a person is the expensive direction.
 */
function AutoChip({ reason, bare = false }: { reason: string; bare?: boolean }) {
  return (
    <span
      className="num rounded border border-border bg-muted/40 px-1 py-px text-[9px] uppercase tracking-[0.06em] text-muted-foreground"
      title={
        bare
          ? "Suspected automated wallet"
          : `Suspected automated wallet (${reason}). Flagged on trading behaviour alone — not an identity claim.`
      }
    >
      auto
    </span>
  );
}

/**
 * "42/51" — trades that scored over trades made. A swap the indexer could not
 * value moves no PnL, so a bare trade count next to a PnL figure overstates
 * what was actually measured. Collapses to a single number at full coverage.
 */
function CoverageCell({ total, priced }: { total: number; priced?: number }) {
  if (!Number.isFinite(total)) return <>{EM_DASH}</>;
  if (priced == null || !Number.isFinite(priced) || priced >= total) return <>{total}</>;
  return (
    <span
      title={`${priced} of ${total} trades carried a verifiable USD price and scored. The rest are counted but move no PnL — which can only understate this trader's result, never inflate it.`}
    >
      {priced}
      <span className="text-muted-foreground/40">/{total}</span>
    </span>
  );
}

/**
 * The row's follow control — one button, three real states plus unknown.
 *
 *   none/unknown → "Follow"   (click: authorize → reconcile → create)
 *   followed     → "Following"; first click ARMS ("Unfollow?", 3s revert),
 *                  second click deletes — the two-stage destructive pattern
 *                  (owner ruling #2), because DELETE cascades fire history.
 *   muted        → "Muted"    (click re-ENABLES the existing rule — a PATCH,
 *                  never a second POST; the server has no unique constraint
 *                  and a duplicate would double-fire forever)
 *
 * "unknown" (no session yet) still reads "Follow": the click path reconciles
 * against the server before creating, so it can never mint a duplicate.
 */
function FollowCell({
  state,
  busy,
  onFollow,
  onUnfollow,
}: {
  state: FollowState;
  busy: boolean;
  onFollow: () => void;
  onUnfollow: () => void;
}) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const t = setTimeout(() => setArmed(false), 3000);
    return () => clearTimeout(t);
  }, [armed]);

  if (busy) {
    return (
      <span className="num inline-block rounded border border-border px-2 py-0.5 text-[10px] text-muted-foreground">
        …
      </span>
    );
  }
  if (state === "followed") {
    return (
      <button
        type="button"
        onClick={() => {
          if (!armed) {
            setArmed(true);
            return;
          }
          setArmed(false);
          onUnfollow();
        }}
        onBlur={() => setArmed(false)}
        className={`num rounded border px-2 py-0.5 text-[10px] font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
          armed
            ? "border-destructive bg-destructive/15 text-destructive"
            : "border-border bg-muted/40 text-muted-foreground hover:border-destructive/60 hover:text-destructive"
        }`}
        title={
          armed
            ? "Click again to unfollow — this deletes the alert rule and its fire history"
            : "Following — every trade fires an alert"
        }
      >
        {armed ? "Unfollow?" : "Following"}
      </button>
    );
  }
  if (state === "muted") {
    return (
      <button
        type="button"
        onClick={onFollow}
        className="num rounded border border-warning/50 bg-warning/10 px-2 py-0.5 text-[10px] font-semibold text-warning transition-colors hover:border-warning focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        title="Muted — the rule exists but fires nothing, and missed trades are NOT replayed on unmute. Click to re-enable."
      >
        Muted
      </button>
    );
  }
  return (
    <button
      type="button"
      onClick={onFollow}
      className="num rounded border border-primary/40 bg-primary/[0.08] px-2 py-0.5 text-[10px] font-semibold text-primary transition-colors hover:border-primary hover:bg-primary/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
      title="Alert me on every trade this wallet makes"
    >
      Follow
    </button>
  );
}

/* ── The board ───────────────────────────────────────────────────────── */

export function TopTradersBoard() {
  const [payload, setPayload] = useState<BoardPayload | null>(null);
  const [error, setError] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [details, setDetails] = useState<Record<string, DetailPayload | "loading" | "error">>({});
  // Machines out-earn people by orders of magnitude, so an unfiltered board is
  // a bot ranking. Off by default; one click to inspect them.
  const [showAutomated, setShowAutomated] = useState(false);
  // One-click follow (owner ruling 2026-08-24): the WALLET_TRADE rule IS the
  // follow state, and the singleton hook is its one reader.
  const { address, signMessage } = useWallet();
  const follows = useFollowedWallets(address);
  const [connectOpen, setConnectOpen] = useState(false);
  const [followBusy, setFollowBusy] = useState<string | null>(null);
  const [followErrors, setFollowErrors] = useState<Record<string, FollowRefusal>>({});

  /**
   * Publishes the board's VISIBLE width as --board-visible-w so an expanded
   * breakdown can size itself to the screen rather than to the sideways-scrolling
   * table it lives inside. Measured rather than computed from 100vw because
   * phones render under `html { zoom: 1.15 }` and vw units resolve against the
   * unzoomed viewport — an element's own clientWidth is in its own coordinate
   * space, so it stays correct whatever the zoom is doing.
   */
  const boardScrollRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = boardScrollRef.current;
    if (!el) return;
    const sync = () => el.style.setProperty("--board-visible-w", `${el.clientWidth}px`);
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, [payload]);

  const onFollowClick = useCallback(
    async (trader: string) => {
      if (!address) {
        setConnectOpen(true);
        return;
      }
      setFollowBusy(trader);
      setFollowErrors((e) => {
        const { [trader]: _, ...rest } = e;
        return rest;
      });
      try {
        await followWallet(address, signMessage, trader);
      } catch (refusal) {
        setFollowErrors((e) => ({ ...e, [trader]: refusal as FollowRefusal }));
      } finally {
        setFollowBusy((b) => (b === trader ? null : b));
      }
    },
    [address, signMessage],
  );

  const onUnfollowConfirm = useCallback(
    async (trader: string) => {
      if (!address) return;
      setFollowBusy(trader);
      try {
        await unfollowWallet(address, trader);
      } catch (refusal) {
        setFollowErrors((e) => ({ ...e, [trader]: refusal as FollowRefusal }));
      } finally {
        setFollowBusy((b) => (b === trader ? null : b));
      }
    },
    [address],
  );

  useEffect(() => {
    let cancelled = false;
    // One read at a time: a tick that lands while the last one is still out
    // is skipped rather than stacked on a slow backend. Per effect run, so the
    // automated toggle still fetches at once.
    let inFlight = false;
    const load = () => {
      if (inFlight) return;
      inFlight = true;
      void fetch(`/api/traders/leaderboard?limit=50${showAutomated ? "&includeAutomated=1" : ""}`)
        .then((r) => {
          if (!r.ok) throw new Error(String(r.status));
          return r.json();
        })
        .then((data: BoardPayload) => {
          if (cancelled) return;
          lastFetchMs = Date.now();
          setPayload(data);
          setError(false);
        })
        .catch(() => {
          if (!cancelled) setError(true);
        })
        .finally(() => {
          inFlight = false;
        });
    };
    load();
    const iv = setInterval(load, 120_000);
    return () => {
      cancelled = true;
      clearInterval(iv);
    };
  }, [showAutomated]);

  const toggle = useCallback(
    (trader: string) => {
      setExpanded((cur) => (cur === trader ? null : trader));
      setDetails((cur) => {
        // A cached "error" must NOT short-circuit: the panel tells the reader
        // to reopen to retry, so reopening has to actually re-fetch. Only a
        // successful payload or an in-flight request is worth reusing.
        const held = cur[trader];
        if (held && held !== "error") return cur;
        fetch(`/api/traders/${trader}`)
          .then((r) => {
            if (!r.ok) throw new Error(String(r.status));
            return r.json();
          })
          .then((data: DetailPayload) =>
            setDetails((d) => ({ ...d, [trader]: data })),
          )
          .catch(() => setDetails((d) => ({ ...d, [trader]: "error" })));
        return { ...cur, [trader]: "loading" };
      });
    },
    [],
  );

  const rows = useMemo(() => payload?.rows ?? [], [payload]);

  /**
   * The board opens with its top REAL trader already expanded (owner ruling
   * 2026-08-26), so the first thing a visitor meets is the evidence rather than
   * a row they have to know to click.
   *
   * Deliberately "first non-demo" rather than "row 2": today the demo pin holds
   * #1 so this lands on #2, and when TRADER_BOARD_DEMO_PIN goes before launch it
   * follows the real top trader up to #1 with no code change. Fires once — a
   * reader who collapses it has made a decision worth respecting.
   */
  const autoExpandedRef = useRef(false);
  useEffect(() => {
    if (autoExpandedRef.current) return;
    const first = rows.find((r) => !r.demo);
    if (!first) return;
    autoExpandedRef.current = true;
    toggle(first.trader);
  }, [rows, toggle]);

  // Claimed identities for everyone on screen — one batched call, cached a
  // minute (the board itself only moves every ten).
  const traderAddresses = useMemo(() => rows.map((r) => r.trader), [rows]);
  const { profileFor } = useProfiles(traderAddresses);
  const automatedHidden = payload?.automatedHidden ?? 0;
  const crit = payload?.automatedCriteria;
  const computedAgo =
    payload?.computedTs != null
      ? formatTimeAgo(payload.computedTs * 1000, { suffix: true })
      : null;

  return (
    <section className="space-y-2">
      {/* The honesty strip: real floors, real freshness, the proof claim. */}
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <span className="font-mono text-[10px] uppercase tracking-[0.08em] text-muted-foreground">
          verified on-chain · all-time realized PnL
          {payload ? ` · min ${payload.minTrades ?? 5} trades · ${formatUsdCompact(payload.minVolumeUsd ?? 500)} volume` : ""}
          {computedAgo ? ` · refreshed ${computedAgo}` : ""}
        </span>
        <button
          type="button"
          onClick={() => setShowAutomated((v) => !v)}
          aria-pressed={showAutomated}
          className="num shrink-0 rounded border border-border px-2 py-0.5 text-[10px] text-muted-foreground transition-colors hover:border-foreground/30 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
          title="Market makers and MEV bots trade orders of magnitude more than people and dominate any PnL ranking. This shows or hides them."
        >
          {showAutomated ? "Hide automated wallets" : "Show automated wallets"}
          {!showAutomated && automatedHidden > 0 ? (
            <span className="text-muted-foreground/50"> ({automatedHidden})</span>
          ) : null}
        </button>
      </div>

      {/* Why the ranking is not simply "highest PnL wins". */}
      {automatedHidden > 0 || showAutomated ? (
        <p className="text-[11px] leading-relaxed text-muted-foreground/70">
          {showAutomated ? (
            <>
              Showing suspected automated wallets, tagged <AutoChip reason="" bare /> . These are
              market makers and MEV bots — their PnL is as real as anyone&apos;s, but they trade in
              volumes no person can follow.
            </>
          ) : (
            <>
              {automatedHidden} suspected automated {automatedHidden === 1 ? "wallet is" : "wallets are"} hidden
              from this ranking — market makers and MEV bots whose PnL is real but who cannot be
              copy-traded.
            </>
          )}{" "}
          {crit ? (
            <>
              A wallet is flagged on behaviour alone: more than {crit.minTrades.toLocaleString()}{" "}
              trades, or more than {crit.minTokens.toLocaleString()} different coins, or over{" "}
              {crit.minTradesPerToken.toLocaleString()} trades concentrated on a single coin
              {crit.maxTradesPerDay
                ? `, or a sustained pace above ${crit.maxTradesPerDay.toLocaleString()} trades a day — one every minute, around the clock`
                : ""}
              . For scale, a typical wallet here has made 17 trades across 8 coins.
            </>
          ) : null}{" "}
          It is a guess from public activity, never an identity claim, and nothing is deleted —
          every wallet stays inspectable.
        </p>
      ) : null}

      {error && !payload ? (
        <div className="rounded border border-border bg-card px-4 py-6 text-center text-[12px] text-muted-foreground">
          The board did not load. It retries on its own.
        </div>
      ) : !payload ? (
        <div className="space-y-1">
          {Array.from({ length: 8 }).map((_, i) => (
            <div key={i} className="skeleton h-[var(--row-h)] rounded" />
          ))}
        </div>
      ) : rows.length === 0 ? (
        <div className="rounded border border-border bg-card px-4 py-6 text-center text-[12px] text-muted-foreground">
          The first board computes after the PnL history seed completes.
        </div>
      ) : (
        <div ref={boardScrollRef} className="overflow-x-auto rounded border border-border bg-card">
          <table className="screener-table w-full text-[length:var(--table-fs)]">
            <thead>
              <tr className="border-b border-border">
                <th className="terminal-title h-8 w-8 px-2 text-left align-middle font-medium">#</th>
                <th className="terminal-title h-8 px-2 text-left align-middle font-medium">Trader</th>
                <th className="terminal-title h-8 px-2 text-right align-middle font-medium">Realized PnL</th>
                <th
                  className="terminal-title h-8 px-2 text-right align-middle font-medium"
                  title="Share of this trader's tokens that ended up in profit — tokens, not individual trades. Tokens with exactly zero realized PnL are not counted either way."
                >
                  Tokens up
                </th>
                <th className="terminal-title h-8 px-2 text-right align-middle font-medium">Volume</th>
                <th className="terminal-title h-8 px-2 text-right align-middle font-medium">Trades</th>
                <th className="terminal-title h-8 px-2 text-right align-middle font-medium">Last</th>
                <th className="terminal-title h-8 px-2 text-right align-middle font-medium" />
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {rows.map((row, i) => {
                const pnl = signedUsd(row.realizedPnl);
                const isOpen = expanded === row.trader;
                const detail = details[row.trader];
                return (
                  <TraderRowGroup
                    key={row.trader}
                    rank={i + 1}
                    row={row}
                    pnl={pnl}
                    isOpen={isOpen}
                    detail={detail}
                    profile={profileFor(row.trader) ?? null}
                    followState={follows.stateFor(row.trader)}
                    followBusy={followBusy === row.trader}
                    followError={followErrors[row.trader]}
                    followCount={follows.count}
                    followCap={follows.cap}
                    onToggle={() => toggle(row.trader)}
                    onFollow={() => void onFollowClick(row.trader)}
                    onUnfollow={() => void onUnfollowConfirm(row.trader)}
                  />
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* Methodology, in one honest breath. */}
      <p className="max-w-3xl text-[11px] leading-relaxed text-muted-foreground/70">
        PnL is computed from every indexed swap, in chain order, one position
        per coin across all of its pools: sells realize profit only against
        inventory we watched being bought — coins from before indexing score
        nothing, so nobody mints phantom profit. Where a
        swap carries no verifiable USD price we count the trade but score
        nothing from it, shown as <span className="num">scored/total</span> under
        Trades; that can only understate a result, never inflate one. Every
        figure traces to transactions you can open. Boards refresh on a timer
        from the full-history archive.
      </p>

      {/* Following needs a connected wallet; the signature itself is popped by
          followWallet only when no stored session exists. */}
      <WalletConnectModal open={connectOpen} onClose={() => setConnectOpen(false)} />
    </section>
  );
}

/* ── Rows ────────────────────────────────────────────────────────────── */

function TraderRowGroup({
  rank,
  row,
  pnl,
  profile,
  isOpen,
  detail,
  followState,
  followBusy,
  followError,
  followCount,
  followCap,
  onToggle,
  onFollow,
  onUnfollow,
}: {
  rank: number;
  row: BoardRow;
  pnl: { text: string; cls: string };
  /** Claimed identity, or null when this wallet has never claimed one. */
  profile: PublicProfile | null;
  isOpen: boolean;
  detail: DetailPayload | "loading" | "error" | undefined;
  followState: FollowState;
  followBusy: boolean;
  followError: FollowRefusal | undefined;
  followCount: number;
  followCap: number;
  onToggle: () => void;
  onFollow: () => void;
  onUnfollow: () => void;
}) {
  return (
    <>
      <tr
        className="group h-[var(--row-h)] cursor-pointer"
        onClick={(e) => {
          if ((e.target as HTMLElement).closest("a,button")) return;
          onToggle();
        }}
      >
        <td className="num px-2 py-0 text-muted-foreground/50">{rank}</td>
        <td className="px-2 py-0 whitespace-nowrap">
          <span className="flex items-center gap-1.5">
            {/* A claimed wallet leads with who it is. The name goes to the
                trader's SHARE CARD (mandate #3) — the page built to be posted;
                the raw-explorer view stays one hop away inside it. */}
            <Link
              href={`/trader/${row.trader}`}
              className="flex min-w-0 items-center gap-1.5 text-foreground transition-colors hover:text-primary"
              title={profile ? `${profile.displayName} · ${row.trader}` : row.trader}
            >
              {profile ? (
                <>
                  <ProfileAvatarThumb profile={profile} size={20} />
                  <span className="min-w-0 truncate text-[12px] font-semibold">
                    {profile.displayName}
                  </span>
                </>
              ) : (
                <span className="num">{shortenAddress(row.trader, 6)}</span>
              )}
            </Link>
            {row.automatedReason ? <AutoChip reason={row.automatedReason} /> : null}
            {row.demo ? (
              <span
                className="num rounded border border-warning/50 bg-warning/10 px-1 py-px text-[9px] uppercase tracking-[0.06em] text-warning"
                title="Demo row — placeholder figures, not a real trading result. Set TRADER_BOARD_DEMO_PIN empty to remove."
              >
                demo
              </span>
            ) : null}
          </span>
        </td>
        <td className={`num px-2 py-0 text-right font-semibold whitespace-nowrap ${pnl.cls}`}>
          {pnl.text}
        </td>
        <td className="num px-2 py-0 text-right whitespace-nowrap text-foreground/80">
          {winRateText(row.winTokens, row.lossTokens)}
        </td>
        <td className="num px-2 py-0 text-right whitespace-nowrap text-foreground/80">
          {formatUsdCompact(row.volumeUsd)}
        </td>
        <td className="num px-2 py-0 text-right whitespace-nowrap text-foreground/60">
          <CoverageCell total={row.tradeCount} priced={row.pricedTradeCount} />
        </td>
        <td className="num px-2 py-0 text-right whitespace-nowrap text-muted-foreground/70">
          {row.lastTs > 0 ? formatTimeAgo(row.lastTs * 1000, { suffix: false }) : EM_DASH}
        </td>
        <td className="px-2 py-0 text-right whitespace-nowrap">
          <FollowCell
            state={followState}
            busy={followBusy}
            onFollow={onFollow}
            onUnfollow={onUnfollow}
          />
        </td>
      </tr>
      {followError ? (
        <tr>
          <td colSpan={8} className="px-4 pb-1.5 pt-0 text-right">
            {/* The refusal renders VERBATIM on the clicked row — a page-level
                banner for row 31 of 50 is off-screen. The cap tally rides
                beside the 409 so the reader sees why before retrying. */}
            <span className="font-mono text-[10px] leading-snug text-destructive">
              {followError.message}
              {followError.atCap ? ` · ${followCount}/${followCap} alert slots used` : ""}
            </span>
          </td>
        </tr>
      ) : null}
      {isOpen ? (
        <tr>
          <td colSpan={8} className="bg-background/40 p-0">
            {/* Eight columns do not fit a phone, so the table scrolls sideways
                — and this panel, spanning all of them, inherited that width and
                hid half its content off-screen (owner bug report 2026-08-26).
                Sticking it to the scroll container's left edge at viewport width
                keeps the breakdown readable without scrolling for it. Above md
                the table already fits, so the cell width is the right width. */}
            <div className="sticky left-0 w-[var(--board-visible-w,100%)] max-w-full px-4 py-3 md:w-full">
              {detail === "loading" || detail === undefined ? (
                <div className="skeleton h-16 rounded" />
              ) : detail === "error" ? (
                <p className="text-[11px] text-muted-foreground">
                  Breakdown did not load — reopen to retry.
                </p>
              ) : (
                <TraderDetail detail={detail} trader={row.trader} />
              )}
            </div>
          </td>
        </tr>
      ) : null}
    </>
  );
}

function TraderDetail({ detail, trader }: { detail: DetailPayload; trader: string }) {
  const tokens = detail.breakdown?.tokens ?? [];
  // Every token the wallet traded, not just the page returned above.
  const totalTokens = detail.breakdown?.totals?.tokenCount ?? tokens.length;
  const trades = detail.trades ?? [];
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <div>
        <p className="terminal-title mb-1.5 text-muted-foreground">By token</p>
        {tokens.length === 0 ? (
          <p className="text-[11px] text-muted-foreground">{EM_DASH}</p>
        ) : (
          <ul className="space-y-1">
            {tokens.slice(0, TOKEN_ROWS).map((t) => {
              const pnl = signedUsd(t.realizedPnl);
              return (
                <li key={t.token} className="flex items-baseline justify-between gap-3 text-[12px]">
                  <Link
                    href={`/token/${t.token}`}
                    className="min-w-0 truncate font-semibold text-foreground transition-colors hover:text-primary"
                  >
                    ${t.symbol}
                  </Link>
                  <span className="num flex shrink-0 items-baseline gap-3">
                    <span className="text-muted-foreground/60">
                      <CoverageCell total={t.tradeCount} priced={t.pricedTradeCount} /> trades
                      {t.stale ? (
                        <span
                          className="text-muted-foreground/40"
                          title="A trade arrived out of chain order here and was refused rather than scored against inventory bought later. This figure is short, never inflated; a history rebuild restores it."
                        >
                          {" "}
                          · short
                        </span>
                      ) : null}
                    </span>
                    <span className={`font-semibold ${pnl.cls}`}>{pnl.text}</span>
                  </span>
                </li>
              );
            })}
          </ul>
        )}
        {/* The totals above sum every token; this list shows the biggest few.
            Say so rather than letting the two quietly disagree. */}
        {totalTokens > TOKEN_ROWS ? (
          <p className="mt-1.5 text-[11px] text-muted-foreground/70">
            Showing the {Math.min(TOKEN_ROWS, tokens.length)} largest by absolute PnL of{" "}
            {totalTokens.toLocaleString()} tokens this wallet has traded. The totals above, and the
            PnL on the row, cover every one of them.
          </p>
        ) : null}
      </div>
      <div>
        <p className="terminal-title mb-1.5 text-muted-foreground">
          Recent trades · every number has a receipt
        </p>
        {trades.length === 0 ? (
          <p className="text-[11px] text-muted-foreground">{EM_DASH}</p>
        ) : (
          <ul className="space-y-1">
            {trades.slice(0, 8).map((t) => (
              <li
                key={`${t.txHash}-${t.ts}`}
                className="flex items-baseline justify-between gap-3 text-[12px]"
              >
                <span className="num min-w-0 truncate">
                  <span
                    className={
                      t.side === "buy" ? "text-positive-text" : "text-negative-text"
                    }
                  >
                    {t.side === "buy" ? "BUY" : "SELL"}
                  </span>
                  <span className="text-foreground/80">
                    {" "}
                    {t.amountUsd != null ? formatUsdCompact(t.amountUsd) : EM_DASH}
                  </span>
                </span>
                <span className="num flex shrink-0 items-baseline gap-3 text-muted-foreground/70">
                  {formatTimeAgo(t.ts * 1000, { suffix: false })}
                  <Link
                    href={`/explorer/tx/${t.txHash}`}
                    className="text-primary/80 transition-colors hover:text-primary"
                  >
                    tx ↗
                  </Link>
                </span>
              </li>
            ))}
          </ul>
        )}
        <span className="mt-2 flex items-center gap-4">
          <Link
            href={`/trader/${trader}`}
            className="inline-block text-[11px] text-primary/90 transition-colors hover:text-primary"
          >
            Share card →
          </Link>
          <Link
            href={`/explorer/address/${trader}`}
            className="inline-block text-[11px] text-muted-foreground transition-colors hover:text-foreground"
          >
            Full history →
          </Link>
        </span>
      </div>
    </div>
  );
}
