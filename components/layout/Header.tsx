"use client";

import Link from "next/link";
import { copyText } from "@/lib/clipboard";
import dynamic from "next/dynamic";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { AlertsBell } from "@/components/alerts/AlertsBell";
import { AppSettingsPanel } from "@/components/layout/AppSettingsPanel";
import { PaletteTrigger } from "@/components/palette/PaletteTrigger";
import { PALETTE_OPEN_EVENT } from "@/components/palette/palette-data";
import { WatchlistPanel } from "@/components/layout/WatchlistPanel";
import { WalletConnectModal } from "@/components/wallet/WalletConnectModal";
import { crumbForPathname } from "@/lib/nav-zones";
import { getLiveTradesLastFetch, useLiveTrades } from "@/lib/hooks/useLiveTrades";
import { useWallet } from "@/lib/wallet/context";
import type { HealthResponse } from "@/lib/explorer/types";

// Receipts view (Aurora Wave 3) — loaded only when opened from the menu.
const ActivityPanel = dynamic(
  () => import("@/components/swap/ActivityPanel").then((m) => m.ActivityPanel),
  { ssr: false }
);

/* ── Header eggs (docs/AURORA.md → "Navigation shell" HEADER, Wave 5) ──
   Three egg-dot health instruments — CHAIN / INDEXER / FEED — linking to
   /status. States: filled primary = healthy · hollow ring = degraded ·
   hollow destructive ring = down (--destructive, the UI-state tier — a
   service being down is chrome speaking, never the market). NOTHING pulses:
   liveness is proven by real readings, and every value below comes from a
   real source (the explorer health endpoint via its BFF proxy, and the
   shared live-trades poll's last-success timestamp). */

type EggState = "healthy" | "degraded" | "down" | "unknown";

/** Health poll cadence — the proxy caches 5s; 30s is plenty for chrome. */
const HEALTH_POLL_MS = 30_000;
/** Re-derive ages this often (state buckets — 1s precision not needed). */
const EGG_TICK_MS = 5_000;
/** A reading older than ~3 missed polls can't claim anything is healthy. */
const HEALTH_READING_STALE_MS = 90_000;
/** Indexer freshness budgets over lastIndexedTs (SECONDS on the wire). */
const INDEXER_DEGRADED_S = 60;
const INDEXER_DOWN_S = 300;
/** Block-lag budget — generous because this chain has sub-second blocks. */
const INDEXER_LAG_DEGRADED = 600;
/** Feed budgets — 60s mirrors TapeTelemetry's FEED_STALE_MS. */
const FEED_DEGRADED_MS = 60_000;
const FEED_DOWN_MS = 180_000;

function eggDotClass(state: EggState): string {
  switch (state) {
    case "healthy":
      return "bg-primary";
    case "degraded":
      return "border border-muted-foreground bg-transparent";
    case "down":
      return "border border-destructive bg-transparent";
    default:
      // Pre-data: hollow at border strength — never a fake "live" fill.
      return "border border-border bg-transparent";
  }
}

function HeaderEggs() {
  // Subscribing keeps the shared live-trades poll alive on every shell
  // route, so the FEED egg always measures a real, running pipe.
  useLiveTrades();

  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [healthAt, setHealthAt] = useState<number | null>(null);
  const [failing, setFailing] = useState(false);
  // null on the server and first client render — eggs hydrate as "unknown"
  // hollow dots, then real readings land via effects (the shell's standard
  // hydration-safety contract).
  const [nowMs, setNowMs] = useState<number | null>(null);

  useEffect(() => {
    let cancelled = false;

    const poll = async () => {
      if (document.visibilityState === "hidden") return;
      try {
        const res = await fetch("/api/explorer/health");
        if (!res.ok) throw new Error(String(res.status));
        const data = (await res.json()) as HealthResponse;
        if (cancelled) return;
        setHealth(data);
        setHealthAt(Date.now());
        setFailing(false);
      } catch {
        if (!cancelled) setFailing(true);
      }
    };

    const tick = () => setNowMs(Date.now());
    tick();
    void poll();
    const tickTimer = window.setInterval(tick, EGG_TICK_MS);
    const pollTimer = window.setInterval(() => void poll(), HEALTH_POLL_MS);
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        tick();
        void poll();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelled = true;
      window.clearInterval(tickTimer);
      window.clearInterval(pollTimer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  // ── Derive the three instruments from the real readings ──
  let chain: EggState = "unknown";
  let indexer: EggState = "unknown";
  let chainDetail = "checking";
  let indexerDetail = "checking";

  if (nowMs != null && health == null && failing) {
    chain = "down";
    indexer = "down";
    chainDetail = "health endpoint unreachable";
    indexerDetail = "health endpoint unreachable";
  } else if (nowMs != null && health != null) {
    const readingAgeMs = healthAt != null ? nowMs - healthAt : Number.POSITIVE_INFINITY;
    const staleReading = readingAgeMs > HEALTH_READING_STALE_MS;

    // CHAIN — can the backend see the chain head right now?
    if (health.chainHead == null) {
      chain = "down";
      chainDetail = "no chain head";
    } else if (staleReading) {
      chain = "degraded";
      chainDetail = `reading ${Math.round(readingAgeMs / 1000)}s old`;
    } else {
      chain = "healthy";
      chainDetail = `head ${health.chainHead.toLocaleString("en-US")}`;
    }

    // INDEXER — is it writing fresh blocks, close to the head?
    if (health.indexedBlock == null || health.lastIndexedTs == null) {
      indexer = "down";
      indexerDetail = "no indexed blocks";
    } else {
      const behindS = Math.max(0, Math.round(nowMs / 1000 - health.lastIndexedTs));
      if (behindS > INDEXER_DOWN_S) {
        indexer = "down";
        indexerDetail = `last block ${Math.round(behindS / 60)}m ago`;
      } else if (
        staleReading ||
        behindS > INDEXER_DEGRADED_S ||
        (health.lag != null && health.lag > INDEXER_LAG_DEGRADED)
      ) {
        indexer = "degraded";
        indexerDetail =
          health.lag != null && health.lag > INDEXER_LAG_DEGRADED
            ? `${health.lag.toLocaleString("en-US")} blocks behind`
            : `last block ${behindS}s ago`;
      } else {
        indexer = "healthy";
        indexerDetail = `block ${health.indexedBlock.toLocaleString("en-US")}`;
      }
    }
  }

  // FEED — the live-trades poll's last SUCCESS (module clock, re-read every
  // tick; it advances even when payloads are unchanged).
  const feedFetchMs = getLiveTradesLastFetch();
  let feed: EggState = "unknown";
  let feedDetail = "waiting for first poll";
  if (nowMs != null && feedFetchMs != null) {
    const ageMs = Math.max(0, nowMs - feedFetchMs);
    feed = ageMs <= FEED_DEGRADED_MS ? "healthy" : ageMs <= FEED_DOWN_MS ? "degraded" : "down";
    feedDetail = `last poll ${Math.round(ageMs / 1000)}s ago`;
  }

  const eggs: Array<{ label: string; state: EggState; detail: string }> = [
    { label: "CHAIN", state: chain, detail: chainDetail },
    { label: "INDEXER", state: indexer, detail: indexerDetail },
    { label: "FEED", state: feed, detail: feedDetail },
  ];

  return (
    <Link
      href="/status"
      aria-label={`System status: chain ${chain}, indexer ${indexer}, feed ${feed}`}
      className="hidden h-8 shrink-0 items-center gap-1 rounded px-1.5 transition-colors duration-150 hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 sm:flex"
    >
      {eggs.map((egg) => (
        <span
          key={egg.label}
          aria-hidden
          title={`${egg.label} — ${egg.state} · ${egg.detail}`}
          className="flex h-4 w-4 items-center justify-center"
        >
          <span className={`h-1.5 w-1.5 rounded-full ${eggDotClass(egg.state)}`} />
        </span>
      ))}
    </Link>
  );
}

function AccountMenu() {
  const { address, connectedWallet, disconnect } = useWallet();
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [activityOpen, setActivityOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    function onClick(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") setOpen(false);
    }
    document.addEventListener("mousedown", onClick);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onClick);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  useEffect(() => {
    if (!copied) return;
    const t = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(t);
  }, [copied]);

  if (!address) return null;

  const short = `${address.slice(0, 6)}...${address.slice(-4)}`;

  return (
    <div ref={ref} className="relative shrink-0">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
        title={address}
        className={`inline-flex h-8 items-center gap-2 rounded border px-2.5 text-[11px] font-medium transition-colors ${
          open
            ? "border-foreground/40 bg-muted/40 text-foreground"
            : "border-border bg-background text-foreground hover:border-foreground/30 hover:bg-muted/30"
        }`}
      >
        {connectedWallet?.icon ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={connectedWallet.icon}
            alt=""
            width={18}
            height={18}
            className="h-[18px] w-[18px] rounded-full"
          />
        ) : (
          <span className="flex h-[18px] w-[18px] items-center justify-center rounded-full bg-primary text-[9px] font-bold text-primary-foreground">
            N
          </span>
        )}
        <span className="font-mono tracking-tight">{short}</span>
      </button>

      {open ? (
        // L2 surface: solid popover, hairline border; on dark themes light
        // comes from lightness and l2-cast resolves to nothing, while light
        // themes cast their sanctioned --shadow-color (elevation spec).
        <div
          role="menu"
          className="l2-cast animate-dropdown-in absolute right-0 z-[100] mt-2 w-56 overflow-hidden rounded border border-border bg-popover p-2"
        >
          <div className="flex items-center gap-2.5 rounded px-2.5 py-2.5">
            {connectedWallet?.icon ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={connectedWallet.icon}
                alt=""
                width={32}
                height={32}
                className="h-8 w-8 rounded-full"
              />
            ) : (
              <span className="flex h-8 w-8 items-center justify-center rounded-full bg-primary text-xs font-bold text-primary-foreground">
                N
              </span>
            )}
            <div className="min-w-0 flex-1">
              <p className="truncate font-mono text-[12px] font-semibold text-foreground">{short}</p>
              <p className="truncate text-[10px] text-muted-foreground">
                {connectedWallet?.name ?? "Connected"}
              </p>
            </div>
          </div>

          <button
            type="button"
            role="menuitem"
            onClick={async () => {
              try {
                await copyText(address);
                setCopied(true);
              } catch {
                /* ignore */
              }
            }}
            className="flex w-full items-center justify-between rounded border border-border px-3.5 py-2 text-[11px] font-medium text-foreground transition-colors hover:bg-muted/50"
          >
            <span>{copied ? "Copied" : "Copy address"}</span>
            <svg className="h-3.5 w-3.5 text-muted-foreground" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <rect x="9" y="9" width="13" height="13" rx="2" />
              <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
            </svg>
          </button>

          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              setActivityOpen(true);
            }}
            className="mt-1 flex w-full items-center justify-between rounded border border-border px-3.5 py-2 text-[11px] font-medium text-foreground transition-colors hover:bg-muted/50"
          >
            <span>Activity</span>
            <svg className="h-3.5 w-3.5 text-muted-foreground" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M4 3h16v18l-2.5-1.5L15 21l-2.5-1.5L10 21l-2.5-1.5L5 21l-1-.6V3z" />
              <path d="M8 8h8M8 12h8" />
            </svg>
          </button>

          <Link
            href="/wallet"
            role="menuitem"
            onClick={() => setOpen(false)}
            className="mt-1.5 flex w-full items-center justify-between rounded border border-btn/50 bg-transparent px-3.5 py-2 text-[11px] font-semibold text-btn-ink transition-colors hover:border-primary hover:bg-primary/10 hover:text-primary"
          >
            <span>View Nestfolio</span>
            <span aria-hidden>→</span>
          </Link>

          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              disconnect();
            }}
            className="mt-1 flex w-full items-center justify-center rounded px-3.5 py-2 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground"
          >
            Disconnect
          </button>
        </div>
      ) : null}

      {activityOpen ? (
        <ActivityPanel open={activityOpen} onClose={() => setActivityOpen(false)} />
      ) : null}
    </div>
  );
}

function ConnectButton({ onClick }: { onClick: () => void }) {
  const { isConnecting } = useWallet();

  return (
    <button
      type="button"
      onClick={onClick}
      disabled={isConnecting}
      className="inline-flex h-8 items-center gap-1.5 rounded border border-btn/50 bg-transparent px-3 text-[12px] font-semibold text-btn-ink transition-colors hover:border-primary hover:bg-primary/10 hover:text-primary disabled:opacity-50"
    >
      <svg className="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <path d="M19 7V6a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-1" />
        <path d="M3 10h18a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1H3" />
        <circle cx="17" cy="13" r="1" fill="currentColor" stroke="none" />
      </svg>
      <span>{isConnecting ? "Connecting…" : "Connect"}</span>
    </button>
  );
}

export function Header() {
  const pathname = usePathname();
  const { isConnected } = useWallet();
  const [walletModalOpen, setWalletModalOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [watchlistOpen, setWatchlistOpen] = useState(false);
  const settingsRef = useRef<HTMLDivElement>(null);
  const watchlistRef = useRef<HTMLDivElement>(null);

  const crumb = crumbForPathname(pathname);

  useEffect(() => {
    if (!settingsOpen && !watchlistOpen) return;
    function onClick(e: MouseEvent) {
      const target = e.target as Node;
      if (settingsOpen && settingsRef.current && !settingsRef.current.contains(target)) {
        setSettingsOpen(false);
      }
      if (watchlistOpen && watchlistRef.current && !watchlistRef.current.contains(target)) {
        setWatchlistOpen(false);
      }
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        setSettingsOpen(false);
        setWatchlistOpen(false);
      }
    }
    document.addEventListener("mousedown", onClick);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onClick);
      document.removeEventListener("keydown", onKey);
    };
  }, [settingsOpen, watchlistOpen]);

  return (
    <>
      {/* Below md the first track is `auto`, not `1fr`: an fr track collapses
          to 0 under pressure and the badge would overflow it into the palette
          trigger. ≥md the badge is gone and the original 1fr balance returns. */}
      <header className="sticky top-0 z-[35] grid h-12 grid-cols-[auto_minmax(0,28rem)_1fr] items-center gap-3 border-b border-border bg-background px-3 md:grid-cols-[1fr_minmax(0,28rem)_1fr]">
        {/* Temporary Nest badge (owner asset, 2026-08-07). The corner mark
            lives at the top of the rail (Sidebar → RailBrand); the rail is
            hidden below md, so the header carries the badge there — one mark
            on screen at every width, always in the top-left corner. The
            bowl-only-in-absence law governs the bowl GLYPH, not this logo. */}
        <div className="flex min-w-0 items-center gap-2.5">
          <Link
            href="/"
            aria-label="Nest home"
            className="shrink-0 transition-opacity hover:opacity-85 md:hidden"
          >
            {/* eslint-disable-next-line @next/next/no-img-element -- local
                static mark; avoids the optimizer for a 28px chrome asset */}
            <img
              src="/brand/nest-glyph-128.png"
              alt="Nest"
              width={28}
              height={28}
              className="h-7 w-7"
            />
          </Link>
          {crumb ? (
            // Since pages dropped their own <h1> titles (the crumb already said
            // it), this IS the document's page heading — so it carries heading
            // semantics, and below md it goes SR-ONLY rather than `hidden`.
            // `hidden` is display:none, which would have left those routes with
            // no heading in the accessibility tree at all on small screens.
            <span
              role="heading"
              aria-level={1}
              className="terminal-title sr-only truncate md:not-sr-only md:block"
            >
              {crumb.zone} / {crumb.label}
            </span>
          ) : null}
        </div>
        {/* Command Palette trigger — the front door (Aurora Wave 3). */}
        <PaletteTrigger />
        <div className="flex items-center justify-end gap-0.5 sm:gap-1">
          {/* Egg-dot health instruments → /status (Wave 5). */}
          <HeaderEggs />

          {/* Alerts bell — mono unread count, never a dot (Wave 3). */}
          <AlertsBell />

          <div ref={watchlistRef} className="relative shrink-0">
            <button
              type="button"
              title="Watchlist"
              aria-label="Watchlist"
              aria-haspopup="dialog"
              aria-expanded={watchlistOpen}
              onClick={() => {
                setWatchlistOpen((v) => !v);
                setSettingsOpen(false);
              }}
              className={`inline-flex h-8 w-8 items-center justify-center rounded transition-colors ${
                watchlistOpen
                  ? "bg-muted/60 text-foreground"
                  : "text-muted-foreground hover:bg-muted/50 hover:text-foreground"
              }`}
            >
              <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />
              </svg>
            </button>
            {watchlistOpen ? <WatchlistPanel onClose={() => setWatchlistOpen(false)} /> : null}
          </div>

          <div ref={settingsRef} className="relative shrink-0">
            <button
              type="button"
              title="App settings"
              aria-label="App settings"
              aria-haspopup="dialog"
              aria-expanded={settingsOpen}
              onClick={() => {
                setSettingsOpen((v) => !v);
                setWatchlistOpen(false);
              }}
              className={`inline-flex h-8 w-8 items-center justify-center rounded transition-colors ${
                settingsOpen
                  ? "bg-muted/60 text-foreground"
                  : "text-muted-foreground hover:bg-muted/50 hover:text-foreground"
              }`}
            >
              <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="3" />
                <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
              </svg>
            </button>
            {settingsOpen ? <AppSettingsPanel onClose={() => setSettingsOpen(false)} /> : null}
          </div>

          <div className="ml-1.5">
            {isConnected ? (
              <AccountMenu />
            ) : (
              <ConnectButton onClick={() => setWalletModalOpen(true)} />
            )}
          </div>
        </div>
      </header>

      {/* Mobile search -- the palette front door gets the explorer treatment
          (owner ruling 2026-08-21, "make it stand out like the explorer
          page"): a full-width input-look bar under the header instead of a
          bare icon lost in the chrome. It is a BUTTON dressed as an input --
          the palette owns the real field -- in the explorer search's voice
          (bg-input, mono, hairline border). Hidden on /explorer routes,
          which carry their genuine search bar in this exact spot. Sticky one
          notch under the header (top-12) and one z notch below it, so header
          dropdowns (scoped inside the header's own stacking context) always
          paint above the row. */}
      {!pathname.startsWith("/explorer") ? (
        <button
          type="button"
          onClick={() => window.dispatchEvent(new Event(PALETTE_OPEN_EVENT))}
          aria-label="Search"
          aria-haspopup="dialog"
          className="sticky top-12 z-[34] flex w-full items-center border-b border-border bg-background px-3 py-1.5 md:hidden focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
        >
          <span className="flex h-9 w-full items-center gap-2 rounded border border-border bg-input px-3 font-mono text-[13px] text-muted-foreground">
            <svg
              className="h-4 w-4 shrink-0"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              aria-hidden
            >
              <circle cx="11" cy="11" r="8" />
              <path d="M21 21l-4.3-4.3" />
            </svg>
            <span className="truncate">Search anything, tokens, wallets, txs…</span>
          </span>
        </button>
      ) : null}

      <WalletConnectModal open={walletModalOpen} onClose={() => setWalletModalOpen(false)} />
    </>
  );
}
