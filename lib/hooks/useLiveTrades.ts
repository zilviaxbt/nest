"use client";

import { useState, useEffect, useRef } from "react";
import type { Trade } from "@/lib/types";

export type LiveTrade = Trade & Record<string, unknown>;

const POLL_MS = 15_000;
const LIMIT = 50;

let cached: LiveTrade[] = [];
let inflight: Promise<LiveTrade[]> | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
let subscriberCount = 0;

type Listener = () => void;
const listeners = new Set<Listener>();

function notify() {
  for (const fn of listeners) fn();
}

/** Epoch ms of the last SUCCESSFUL feed poll — even when the payload was
 * unchanged. This is the honest "is the pipe alive" signal (the Tape's FEED
 * tick); print timestamps measure market activity, not feed health. */
let lastFetchMs: number | null = null;

export function getLiveTradesLastFetch(): number | null {
  return lastFetchMs;
}

// Raw body of the last accepted payload. A quiet market re-serves the same 50
// trades every 15s; re-rendering every subscriber (TapeStrip, PairTable, the
// widgets) for a byte-identical list is pure waste — same change-guard
// convention as token-image-cache / price-change-cache.
let lastPayloadText: string | null = null;

async function fetchLiveTradesOnce(): Promise<LiveTrade[]> {
  if (inflight) return inflight;

  inflight = fetch(`/api/live-trades?limit=${LIMIT}`)
    .then(async (r) => {
      if (!r.ok) return cached;
      const text = await r.text();
      if (text === lastPayloadText) {
        // Unchanged payload: stamp feed freshness (the Tape's FEED tick reads
        // it off the module var) but keep the array identity and skip notify.
        lastFetchMs = Date.now();
        return cached;
      }
      let data: unknown;
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
      if (!Array.isArray(data)) return cached;
      lastFetchMs = Date.now();
      lastPayloadText = text;
      cached = data as LiveTrade[];
      notify();
      return cached;
    })
    .catch(() => cached)
    .finally(() => {
      inflight = null;
    });

  return inflight;
}

function tick() {
  if (typeof document !== "undefined" && document.visibilityState === "hidden") {
    return;
  }
  void fetchLiveTradesOnce();
}

function startPolling() {
  if (timer) return;
  timer = setInterval(tick, POLL_MS);
}

function stopPolling() {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
}

function onVisibility() {
  if (document.visibilityState === "visible" && subscriberCount > 0) {
    tick();
    startPolling();
  } else if (timer) {
    stopPolling();
  }
}

/**
 * Shared live-trades feed (`limit=50`, 15s poll). LatestTradeWidget and PairTable
 * subscribe to one fetch instead of each hitting `/api/live-trades`.
 */
export function useLiveTrades(): LiveTrade[] {
  const [, setTick] = useState(0);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    const listener = () => {
      if (mounted.current) setTick((n) => n + 1);
    };
    listeners.add(listener);
    subscriberCount += 1;

    if (subscriberCount === 1) {
      document.addEventListener("visibilitychange", onVisibility);
      void fetchLiveTradesOnce();
      startPolling();
    } else if (cached.length === 0) {
      void fetchLiveTradesOnce();
    }

    return () => {
      mounted.current = false;
      listeners.delete(listener);
      subscriberCount = Math.max(0, subscriberCount - 1);
      if (subscriberCount === 0) {
        stopPolling();
        document.removeEventListener("visibilitychange", onVisibility);
      }
    };
  }, []);

  return cached;
}

/** Stable key for dedupe / flash detection across widgets. */
export function liveTradeKey(t: LiveTrade): string {
  return (
    (t.tx_number ?? "") +
    "|" +
    (t.created_at ?? "") +
    "|" +
    (t.op_index ?? "") +
    "|" +
    (typeof t._pool_name === "string" ? t._pool_name : "")
  );
}
