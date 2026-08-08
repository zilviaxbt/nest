"use client";

/**
 * The header bell's unread count — ONE module-singleton poller for the whole
 * app, whatever the mount count (the useLiveTrades pattern).
 *
 * Rules the singleton keeps:
 *  - one interval, one in-flight request PER WALLET, shared cache;
 *  - a count only ever lands in the bell of the wallet it was counted for: a
 *    reply for a wallet that is no longer the polled one is dropped, and the
 *    de-dupe is keyed by address so switching wallets mid-flight still issues
 *    the new wallet's own request instead of inheriting the old one's promise;
 *  - paused while the tab is hidden (and it catches up on the way back);
 *  - no timer at all while no wallet is connected — a logged-out visitor leaves
 *    nothing running;
 *  - never touches the network without a stored wallet session — a background
 *    poll may not pop a signature request, so a wallet that has not authorized
 *    simply reads zero until it does. While a wallet is connected but not yet
 *    authorized the tick is a bare localStorage read and nothing else, which is
 *    how a session minted in another tab is picked up within ~20s;
 *  - a failed poll keeps the last known count rather than flashing zero.
 *
 * It is also the app's LIVE DELIVERY signal. v1 popped a toast the instant an
 * alert fired, and with evaluation on the server the only thing this browser
 * sees is the count going UP: `subscribeAlertsFired` publishes exactly that, and
 * only that. The first count observed for a wallet is a BASELINE, never an
 * event — otherwise every page load would toast history.
 *
 * Everything above `useAlertsUnread` is deliberately React-free: the store, the
 * poll and their lifecycle are exported seams so the singleton's contract can be
 * pinned by tests without a DOM (see unread.test.ts).
 */

import { useEffect, useSyncExternalStore } from "react";

import { fetchAlertsUnread } from "@/lib/alerts/client";
import { readChatSession } from "@/lib/chat/session-client";

export const ALERTS_UNREAD_POLL_MS = 20_000;

interface InflightPoll {
  /** Monotonic id of the request — a forced poll supersedes an older one. */
  seq: number;
  promise: Promise<void>;
}

let unread = 0;
let pollAddress: string | null = null;
let issued = 0;
/**
 * Has THIS wallet's count been read at least once? Until it has, there is no
 * "increase" to speak of — a fresh page with 3 waiting alerts is history, not
 * three things that just happened. Reset with the wallet, and reset again
 * whenever the wallet loses its session (re-authorizing must not replay).
 */
let baselined = false;
/** address → its one in-flight poll. Keyed so wallet A can never answer for B. */
const inflight = new Map<string, InflightPoll>();
let timer: ReturnType<typeof setInterval> | null = null;

const listeners = new Set<() => void>();

/** What a fire event carries: enough to know how many rows are new. */
export interface AlertsFiredEvent {
  /** The wallet the count belongs to — a listener must not cross-post it. */
  address: string;
  previous: number;
  next: number;
}

const firedListeners = new Set<(event: AlertsFiredEvent) => void>();

function notify() {
  for (const fn of listeners) fn();
}

function notifyFired(event: AlertsFiredEvent) {
  for (const fn of firedListeners) fn(event);
}

/**
 * Something fired while this browser was open: the wallet's unread count went
 * UP between two polls. Used by the header bell (toast, v1's live delivery) and
 * by the Alerts Center (refetch, so the new Fired row appears without a
 * reload). Never fires for the first count read after a wallet appears.
 */
export function subscribeAlertsFired(listener: (event: AlertsFiredEvent) => void): () => void {
  firedListeners.add(listener);
  return () => {
    firedListeners.delete(listener);
  };
}

function setUnread(next: number) {
  if (next === unread) return;
  unread = next;
  notify();
}

function normalizeCount(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}

/**
 * Is this reply still the one the bell is waiting for? False once the user has
 * switched wallets, and false for a poll a forced refresh has superseded.
 */
function isCurrentPoll(address: string, seq: number): boolean {
  return address === pollAddress && inflight.get(address)?.seq === seq;
}

export interface LoadAlertsUnreadOptions {
  /**
   * Ignore any in-flight poll and issue a fresh one. Used after a mark-read:
   * a request that left before the write would answer with the pre-write count
   * and pin a stale badge until the next tick.
   */
  force?: boolean;
}

/** Read the count for the currently polled wallet. Never throws. */
export function loadAlertsUnread(options: LoadAlertsUnreadOptions = {}): Promise<void> {
  const address = pollAddress;
  if (!address) {
    setUnread(0);
    return Promise.resolve();
  }
  const session = readChatSession(address);
  if (!session) {
    // Unauthorized wallets read zero; the Alerts Center owns the one place
    // where a signature is asked for, on an explicit click. Whatever count
    // arrives after authorizing is a baseline again, not a burst of fires.
    baselined = false;
    setUnread(0);
    return Promise.resolve();
  }

  if (!options.force) {
    const existing = inflight.get(address);
    if (existing) return existing.promise;
  }

  const seq = ++issued;
  const promise = fetchAlertsUnread(session.token)
    .then((data) => {
      if (!isCurrentPoll(address, seq)) return;
      const previous = unread;
      const next = normalizeCount(data.unread);
      setUnread(next);
      // A rise between two polls is the only thing this browser ever learns
      // about a fire — announce it, but never the first count we ever saw.
      if (baselined && next > previous) notifyFired({ address, previous, next });
      baselined = true;
    })
    .catch(() => {
      /* keep the last known count — a blip is not "you have no alerts" */
    })
    .finally(() => {
      // Only ever retire our own entry: a forced poll has already replaced it.
      if (inflight.get(address)?.seq === seq) inflight.delete(address);
    });

  inflight.set(address, { seq, promise });
  return promise;
}

function isHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

function tick() {
  if (isHidden()) return;
  const address = pollAddress;
  if (!address) {
    // Nothing to poll for; drop the timer rather than wake up for nothing.
    stopPolling();
    return;
  }
  // A bare localStorage read while the wallet is unauthorized — this is the
  // tick that notices a session minted in another tab.
  if (!readChatSession(address)) {
    baselined = false;
    setUnread(0);
    return;
  }
  void loadAlertsUnread();
}

function startPolling() {
  if (timer) return;
  timer = setInterval(tick, ALERTS_UNREAD_POLL_MS);
}

function stopPolling() {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
}

/** The timer exists only while something is watching a connected wallet. */
function syncPolling() {
  if (listeners.size > 0 && pollAddress && !isHidden()) startPolling();
  else stopPolling();
}

function onVisibility() {
  if (document.visibilityState === "visible" && listeners.size > 0) {
    tick();
  }
  syncPolling();
}

/**
 * Point the singleton at a wallet (null when disconnected). Starts or stops the
 * timer to match, and clears the count so one wallet's number is never shown
 * under another's bell.
 */
export function setAlertsUnreadAddress(next: string | null): void {
  if (next === pollAddress) return;
  pollAddress = next;
  baselined = false;
  setUnread(0);
  syncPolling();
}

/** Subscribe to the shared count; the last unsubscribe tears the poller down. */
export function subscribeAlertsUnread(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1 && typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibility);
  }
  syncPolling();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      stopPolling();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
    }
  };
}

export function getAlertsUnreadSnapshot(): number {
  return unread;
}

function getServerSnapshot(): number {
  return 0;
}

/**
 * Re-read the count now — for the Alerts Center after a mark-read, so the bell
 * agrees with the list the user is looking at without waiting for the interval.
 * Forced, because an in-flight poll may predate the mark-read.
 */
export function refreshAlertsUnread(): void {
  void loadAlertsUnread({ force: true });
}

/** The shared unread count for `address` (0 when disconnected or unauthorized). */
export function useAlertsUnread(address: string | null | undefined): number {
  const count = useSyncExternalStore(
    subscribeAlertsUnread,
    getAlertsUnreadSnapshot,
    getServerSnapshot,
  );

  useEffect(() => {
    setAlertsUnreadAddress(address ?? null);
    void loadAlertsUnread();
  }, [address]);

  return count;
}
