"use client";

import Link from "next/link";
import dynamic from "next/dynamic";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { AlertsBell } from "@/components/alerts/AlertsBell";
import { AppSettingsPanel } from "@/components/layout/AppSettingsPanel";
import { PaletteTrigger } from "@/components/palette/PaletteTrigger";
import { WatchlistPanel } from "@/components/layout/WatchlistPanel";
import { WalletConnectModal } from "@/components/wallet/WalletConnectModal";
import { useWallet } from "@/lib/wallet/context";

// Receipts view (Aurora Wave 3) — loaded only when opened from the menu.
const ActivityPanel = dynamic(
  () => import("@/components/swap/ActivityPanel").then((m) => m.ActivityPanel),
  { ssr: false }
);

function HeaderIconLink({
  href,
  title,
  children,
}: {
  href: string;
  title: string;
  children: ReactNode;
}) {
  return (
    <Link
      href={href}
      title={title}
      aria-label={title}
      className="inline-flex h-8 w-8 items-center justify-center rounded-xl text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground"
    >
      {children}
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
        className={`inline-flex h-8 items-center gap-2 rounded-xl border px-2.5 text-[11px] font-medium transition-colors ${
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
        <div
          role="menu"
          className="absolute right-0 z-[100] mt-2 w-56 overflow-hidden rounded-3xl border border-border bg-card p-2 shadow-2xl"
        >
          <div className="flex items-center gap-2.5 rounded-2xl px-2.5 py-2.5">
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
                await navigator.clipboard.writeText(address);
                setCopied(true);
              } catch {
                /* ignore */
              }
            }}
            className="flex w-full items-center justify-between rounded-xl border border-border px-3.5 py-2 text-[11px] font-medium text-foreground transition-colors hover:bg-muted/50"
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
            className="mt-1 flex w-full items-center justify-between rounded-xl border border-border px-3.5 py-2 text-[11px] font-medium text-foreground transition-colors hover:bg-muted/50"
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
            className="mt-1.5 flex w-full items-center justify-between rounded-xl bg-primary px-3.5 py-2 text-[11px] font-semibold text-primary-foreground transition-opacity hover:opacity-90"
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
            className="mt-1 flex w-full items-center justify-center rounded-xl px-3.5 py-2 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground"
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
      className="inline-flex h-8 items-center gap-1.5 rounded-xl bg-primary px-3 text-[12px] font-semibold text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-50"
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
  const { isConnected } = useWallet();
  const [walletModalOpen, setWalletModalOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [watchlistOpen, setWatchlistOpen] = useState(false);
  const settingsRef = useRef<HTMLDivElement>(null);
  const watchlistRef = useRef<HTMLDivElement>(null);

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
      <header className="sticky top-0 z-30 grid h-12 grid-cols-[1fr_minmax(0,28rem)_1fr] items-center gap-3 border-b border-border bg-background px-3">
        <div />
        {/* Command Palette trigger — the front door (Aurora Wave 3). */}
        <PaletteTrigger />
        <div className="flex items-center justify-end gap-0.5 sm:gap-1">
          <HeaderIconLink href="/my-nest" title="My Nest">
            <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
              <rect x="3" y="3" width="7" height="9" rx="1" />
              <rect x="14" y="3" width="7" height="5" rx="1" />
              <rect x="14" y="12" width="7" height="9" rx="1" />
              <rect x="3" y="16" width="7" height="5" rx="1" />
            </svg>
          </HeaderIconLink>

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
              className={`inline-flex h-8 w-8 items-center justify-center rounded-xl transition-colors ${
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

          {/* Alerts bell — mono unread count, never a dot (Wave 3). */}
          <AlertsBell />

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
              className={`inline-flex h-8 w-8 items-center justify-center rounded-xl transition-colors ${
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

      <WalletConnectModal open={walletModalOpen} onClose={() => setWalletModalOpen(false)} />
    </>
  );
}
