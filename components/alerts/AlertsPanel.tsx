"use client";

/**
 * AlertsPanel — the bell's popover (owner ruling 2026-08-26: clicking the
 * bell opens a mini panel like the watchlist's, read-only). Three sections,
 * everything a click away from its real home:
 *   - the freshest FIRED ALERTS (the Center's own row-view logic),
 *   - incoming FRIEND REQUESTS (→ /social),
 *   - pending MESSAGE REQUESTS (→ the chat widget's DMs).
 * Nothing is created or resolved here, and — the bell's own law — a
 * background surface never pops a signature: every read uses the STORED
 * wallet/alerts session or renders a quiet setup hint instead.
 */

import Link from "next/link";
import { useEffect, useState } from "react";
import { fetchAlertInbox, readAlertsSessionToken } from "@/lib/alerts/client";
import {
  alertTargetName,
  toFiredView,
  type FiredAlertView,
} from "@/lib/alerts/display";
import { readChatSession } from "@/lib/chat/session-client";
import { SESSION_HEADER } from "@/lib/chat/session-header";
import { useChat } from "@/lib/chat/context";
import { fetchFriendsStatus } from "@/lib/social/client";
import type { FriendRequest } from "@/lib/social/types";
import { shortenAddress } from "@/lib/explorer/format";
import { formatTimeAgo } from "@/lib/format";
import { useWallet } from "@/lib/wallet/context";

const FIRED_ROWS = 5;

interface DmRequestPeek {
  roomId: string;
  peerAddress: string;
  updatedAt: number;
}

function SectionTitle({ children }: { children: React.ReactNode }) {
  return <p className="terminal-title px-1 pb-1 pt-2 first:pt-0">{children}</p>;
}

function QuietHint({ children }: { children: React.ReactNode }) {
  return <p className="px-1 py-1 text-[11px] text-muted-foreground/70">{children}</p>;
}

export function AlertsPanel({ onClose }: { onClose: () => void }) {
  const { address } = useWallet();
  const { openChatWidget } = useChat();

  const alertsSession = readAlertsSessionToken(address);
  const walletSession = address ? readChatSession(address)?.token ?? null : null;

  const [fired, setFired] = useState<FiredAlertView[] | null>(null);
  const [friendReqs, setFriendReqs] = useState<FriendRequest[] | null>(null);
  const [dmReqs, setDmReqs] = useState<DmRequestPeek[] | null>(null);

  // One load per open — the panel is a glance, not a feed; its homes poll.
  useEffect(() => {
    let cancelled = false;
    if (alertsSession) {
      fetchAlertInbox(alertsSession, { limit: FIRED_ROWS })
        .then((r) => !cancelled && setFired(r.notifications.map(toFiredView)))
        .catch(() => !cancelled && setFired([]));
    }
    if (walletSession) {
      fetchFriendsStatus(walletSession)
        .then((r) => !cancelled && setFriendReqs(r.incomingRequests))
        .catch(() => !cancelled && setFriendReqs([]));
      fetch("/api/chat/dm/threads", { headers: { [SESSION_HEADER]: walletSession } })
        .then(async (r) => {
          if (!r.ok) throw new Error(String(r.status));
          const data = (await r.json()) as { requests?: DmRequestPeek[] };
          if (!cancelled) setDmReqs(data.requests ?? []);
        })
        .catch(() => !cancelled && setDmReqs([]));
    }
    return () => {
      cancelled = true;
    };
    // Session strings are stable per open; this effect runs once per mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const unread = fired?.filter((f) => !f.read).length ?? 0;

  return (
    <div
      role="dialog"
      aria-label="Alerts and requests"
      className="l2-cast absolute right-0 z-[100] mt-2 w-[min(calc(var(--screen-w)_-_1.5rem),22rem)] overflow-hidden rounded border border-border bg-popover"
    >
      <div className="flex items-start justify-between gap-3 border-b border-border px-4 py-3.5">
        <div>
          <p className="text-sm font-semibold text-foreground">Alerts</p>
          <p className="mt-0.5 text-[11px] text-muted-foreground">
            {!address
              ? "Connect a wallet to see yours"
              : unread > 0
                ? `${unread} unread fired alert${unread === 1 ? "" : "s"}`
                : "Fired alerts, friend and message requests"}
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close alerts"
          className="rounded-lg p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M18 6L6 18" />
            <path d="M6 6l12 12" />
          </svg>
        </button>
      </div>

      <div className="max-h-[min(60vh,28rem)] overflow-y-auto p-3">
        {!address ? (
          <QuietHint>Alerts, friends and DMs are tied to your wallet — connect to see them.</QuietHint>
        ) : (
          <>
            <SectionTitle>Fired alerts</SectionTitle>
            {!alertsSession ? (
              <QuietHint>
                Authorize once in the{" "}
                <Link href="/notifications" onClick={onClose} className="text-primary hover:underline">
                  Alerts Center
                </Link>{" "}
                and they show here.
              </QuietHint>
            ) : fired === null ? (
              <div className="space-y-1.5 px-1 py-1">
                <div className="skeleton h-5 rounded" />
                <div className="skeleton h-5 rounded" />
              </div>
            ) : fired.length === 0 ? (
              <QuietHint>Nothing fired yet — your rules are watching.</QuietHint>
            ) : (
              fired.map((f) => (
                <div
                  key={f.id}
                  className="flex items-center gap-2 border-b border-border/50 px-1 py-[5px] font-mono text-[11px] last:border-0"
                >
                  <span
                    className={`min-w-0 shrink-0 truncate ${
                      f.read ? "text-muted-foreground" : "font-semibold text-foreground"
                    }`}
                  >
                    {alertTargetName(f.label, f.target)}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-muted-foreground">
                    {f.summary ?? f.condition.replace(/_/g, " ").toLowerCase()}
                  </span>
                  <span className="shrink-0 text-muted-foreground">
                    {formatTimeAgo(f.firedAt, { minUnit: "m", nowLabel: "now", invalid: "" })}
                  </span>
                </div>
              ))
            )}

            <SectionTitle>Friend requests</SectionTitle>
            {!walletSession ? (
              <QuietHint>
                Authorize once on{" "}
                <Link href="/social" onClick={onClose} className="text-primary hover:underline">
                  Social
                </Link>{" "}
                and they show here.
              </QuietHint>
            ) : friendReqs === null ? (
              <div className="skeleton mx-1 my-1 h-5 rounded" />
            ) : friendReqs.length === 0 ? (
              <QuietHint>No pending friend requests.</QuietHint>
            ) : (
              friendReqs.map((r) => (
                <Link
                  key={r.id}
                  href="/social"
                  onClick={onClose}
                  className="flex items-center gap-2 rounded border-b border-border/50 px-1 py-[5px] font-mono text-[11px] transition-colors last:border-0 hover:text-primary"
                >
                  <span className="min-w-0 flex-1 truncate font-semibold text-foreground">
                    {shortenAddress(r.fromAddress, 6)}
                  </span>
                  <span className="shrink-0 text-muted-foreground">
                    {formatTimeAgo(r.createdAt, { minUnit: "m", nowLabel: "now", invalid: "" })}
                  </span>
                  <span aria-hidden className="shrink-0 text-muted-foreground">→</span>
                </Link>
              ))
            )}

            <SectionTitle>Message requests</SectionTitle>
            {!walletSession ? (
              <QuietHint>They ride the same one-time authorization as friends.</QuietHint>
            ) : dmReqs === null ? (
              <div className="skeleton mx-1 my-1 h-5 rounded" />
            ) : dmReqs.length === 0 ? (
              <QuietHint>No pending message requests.</QuietHint>
            ) : (
              dmReqs.map((r) => (
                <button
                  key={r.roomId}
                  type="button"
                  onClick={() => {
                    onClose();
                    openChatWidget();
                  }}
                  className="flex w-full items-center gap-2 rounded border-b border-border/50 px-1 py-[5px] text-left font-mono text-[11px] transition-colors last:border-0 hover:text-primary"
                >
                  <span className="min-w-0 flex-1 truncate font-semibold text-foreground">
                    {shortenAddress(r.peerAddress, 6)}
                  </span>
                  <span className="shrink-0 text-muted-foreground">
                    {formatTimeAgo(r.updatedAt, { minUnit: "m", nowLabel: "now", invalid: "" })}
                  </span>
                  <span aria-hidden className="shrink-0 text-muted-foreground">→</span>
                </button>
              ))
            )}
          </>
        )}
      </div>

      <div className="border-t border-border p-3">
        <Link
          href="/notifications"
          onClick={onClose}
          className="flex w-full items-center justify-between rounded-xl border border-btn/50 bg-transparent px-3.5 py-2.5 text-[12px] font-semibold text-btn-ink transition-colors hover:border-primary hover:bg-primary/10 hover:text-primary"
        >
          <span>Open Alerts Center</span>
          <span aria-hidden>→</span>
        </Link>
      </div>
    </div>
  );
}
