"use client";

/**
 * StatusClient — the four service rows of /status (docs/AURORA.md → "New
 * features" P1 "/status + header eggs").
 *
 * REAL DATA ONLY — each row is wired to a source that exists today:
 *   CHAIN   · /api/explorer/health → chainHead (the backend's RPC probe)
 *   INDEXER · same payload → indexedBlock / lag / lastIndexedTs
 *   FEED    · the shared live-trades poller's client-side success stamp
 *             (lib/hooks/useLiveTrades — the same stamp the Tape trusts)
 *   API     · a timed fetch of /api/pools from this browser tab
 *
 * Honesty rules: no fabricated uptime history — Nest stores none, so the page
 * renders the CURRENT state only, and windows observed from this tab (FEED,
 * API) say "since page open". Egg-dot state markers are static (filled
 * primary = live · hollow ring = degraded · hollow negative ring = down —
 * the header-egg vocabulary from "Navigation shell"); liveness is proven by
 * the counting data-age ticks, never by a pulse. Numbers land as em dashes
 * until real data does.
 */

import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { usePoll } from "@/lib/hooks/usePoll";
import {
  getLiveTradesLastFetch,
  useLiveTrades,
} from "@/lib/hooks/useLiveTrades";
import { dedupeTrades } from "@/lib/trade-display";
import { EM_DASH, formatTimeAgo } from "@/lib/format";
import { WidgetDataAge } from "@/components/mynest/WidgetDataAge";
import type { HealthResponse } from "@/lib/explorer/types";

type ServiceState = "live" | "degraded" | "down";

/* ── Probe cadences & budgets (each documented where it bites) ────────── */

/** Health probe cadence — the BFF caches /explorer/health for 5s upstream. */
const HEALTH_POLL_MS = 10_000;
/** Three missed health polls read as stale on the row tick. */
const HEALTH_BUDGET_MS = 30_000;
/** Two consecutive failed health polls = the probe is genuinely dark. */
const HEALTH_FAILS_DOWN = 2;

/** API probe cadence — a timed /api/pools roundtrip from this tab. */
const API_PROBE_MS = 30_000;
/** Three missed probes read as stale on the row tick. */
const API_BUDGET_MS = 90_000;
/** A successful probe slower than this is honest about being slow. */
const API_DEGRADED_LATENCY_MS = 2_500;
/** Cap on retained probe samples (roughly an hour at 30s cadence). */
const API_SAMPLES_MAX = 120;

/** The shared trades poller runs every 15s; 2 missed rounds = degraded. */
const FEED_LIVE_MAX_MS = 30_000;
/** Past this the pipe has missed 6 rounds — down. */
const FEED_DEGRADED_MAX_MS = 90_000;
/** Grace before a never-delivering feed is called down (first poll + retry). */
const FEED_WAITING_GRACE_MS = 45_000;

/** Indexer this many blocks behind head is degraded (≈ a minute of blocks). */
const INDEXER_LAG_DEGRADED_BLOCKS = 30;
/** This far behind, "behind" is a euphemism — down. */
const INDEXER_LAG_DOWN_BLOCKS = 300;
/** With no lag figure, an index silent this long is degraded / down. */
const INDEXER_QUIET_DEGRADED_MS = 2 * 60_000;
const INDEXER_QUIET_DOWN_MS = 10 * 60_000;

/* ── Module stamps (read via getter by the data-age ticks) ────────────── */

let healthLastFetchMs: number | null = null;
export function getStatusHealthLastFetch(): number | null {
  return healthLastFetchMs;
}

let apiProbeLastFetchMs: number | null = null;
export function getStatusApiProbeLastFetch(): number | null {
  return apiProbeLastFetchMs;
}

/** Explorer timestamps are unix seconds; tolerate ms from newer backends. */
function toMs(ts: number): number {
  return ts > 1e12 ? ts : ts * 1000;
}

/* ── Instruments ──────────────────────────────────────────────────────── */

/**
 * Static egg-dot state marker (header-egg vocabulary, page scale): filled
 * primary = live; hollow ring = degraded (muted-foreground so the hollow form
 * survives on card, where the border token is a near-invisible hairline);
 * hollow destructive ring = down — the UI-state tier, matching the header
 * instrument and StateWord: a service being down is chrome speaking, never
 * the market; pre-data = hollow hairline. Nothing pulses.
 */
function EggDot({ state }: { state: ServiceState | null }) {
  const cls =
    state === "live"
      ? "bg-primary"
      : state === "degraded"
        ? "border-[1.5px] border-muted-foreground"
        : state === "down"
          ? "border-[1.5px] border-destructive"
          : "border-[1.5px] border-border";
  return <span aria-hidden className={`h-2 w-2 shrink-0 rounded-full ${cls}`} />;
}

/** Mono state word — visible destructive text for anything not live. */
function StateWord({ state }: { state: ServiceState | null }) {
  if (state == null) {
    return <span className="num text-[11px] text-muted-foreground/50">{EM_DASH}</span>;
  }
  return (
    <span
      className={`num text-[11px] ${state === "live" ? "text-foreground" : "text-destructive"}`}
    >
      {state}
    </span>
  );
}

function Metric({
  label,
  value,
  alarm,
}: {
  label: string;
  value: string;
  /** Renders the value in destructive text (lag past budget, failed probe). */
  alarm?: boolean;
}) {
  return (
    <span className="whitespace-nowrap">
      <span className="text-muted-foreground/60">{label} </span>
      <span className={alarm ? "text-destructive" : "text-foreground"}>{value}</span>
    </span>
  );
}

function ServiceRow({
  state,
  name,
  description,
  metrics,
  tick,
}: {
  state: ServiceState | null;
  name: string;
  description: string;
  metrics: ReactNode;
  tick: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 px-4 py-3">
      <div className="flex w-full items-center gap-2.5 sm:w-48 sm:shrink-0">
        <EggDot state={state} />
        <div className="min-w-0">
          <div className="terminal-title text-foreground">{name}</div>
          <div className="truncate text-[11px] text-muted-foreground">{description}</div>
        </div>
      </div>
      <div className="num flex flex-1 flex-wrap items-center gap-x-4 gap-y-0.5 text-[11px]">
        {metrics}
      </div>
      <div className="ml-auto flex shrink-0 items-center gap-3">
        <StateWord state={state} />
        {tick}
      </div>
    </div>
  );
}

/* ── Page ─────────────────────────────────────────────────────────────── */

type ApiSample = { ms: number; ok: boolean };

export function StatusClient() {
  /* Clock — null through SSR + first client render (hydration-safe, the
     WidgetDataAge pattern); every observed state derives from it. */
  const [nowMs, setNowMs] = useState<number | null>(null);
  const openedAtRef = useRef<number | null>(null);

  useEffect(() => {
    openedAtRef.current = Date.now();
    const update = () => setNowMs(Date.now());
    update();
    const id = setInterval(() => {
      if (document.visibilityState === "hidden") return;
      update();
    }, 1_000);
    return () => clearInterval(id);
  }, []);

  /* CHAIN + INDEXER — the explorer health probe. */
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [healthFails, setHealthFails] = useState(0);

  usePoll(
    async () => {
      try {
        const res = await fetch("/api/explorer/health", { cache: "no-store" });
        if (!res.ok) throw new Error(String(res.status));
        const data = (await res.json()) as HealthResponse;
        healthLastFetchMs = Date.now();
        setHealth(data);
        setHealthFails(0);
      } catch {
        setHealthFails((n) => n + 1);
      }
    },
    { intervalMs: HEALTH_POLL_MS }
  );

  /* FEED — subscribe to the shared live-trades poller; its success stamp is
     the pipe-alive signal (print timestamps measure the market, not the feed). */
  const trades = useLiveTrades();
  const printCount = dedupeTrades(trades).length;

  /* API — timed /api/pools roundtrip (limit=1 keeps the payload a probe). */
  const [apiSamples, setApiSamples] = useState<ApiSample[]>([]);

  usePoll(
    async () => {
      const t0 = performance.now();
      let ok = false;
      try {
        const res = await fetch("/api/pools?limit=1&view=rollup", {
          cache: "no-store",
        });
        ok = res.ok;
        if (ok) await res.json(); // full delivery, not just headers
      } catch {
        ok = false;
      }
      const ms = Math.round(performance.now() - t0);
      if (ok) apiProbeLastFetchMs = Date.now();
      setApiSamples((prev) => [...prev.slice(-(API_SAMPLES_MAX - 1)), { ms, ok }]);
    },
    { intervalMs: API_PROBE_MS }
  );

  /* ── Derive states (current state only — no invented history) ───────── */

  const probeDark = healthFails >= HEALTH_FAILS_DOWN || (health == null && healthFails > 0);

  const chainState: ServiceState | null = probeDark
    ? "down"
    : health == null
      ? null
      : health.chainHead != null
        ? "live"
        : "down";

  let indexerState: ServiceState | null;
  const indexedAgeMs =
    nowMs != null && health?.lastIndexedTs != null ? nowMs - toMs(health.lastIndexedTs) : null;
  if (probeDark) {
    indexerState = "down";
  } else if (health == null) {
    indexerState = null;
  } else if (health.indexedBlock == null) {
    indexerState = "down";
  } else if (health.lag != null) {
    indexerState =
      health.lag >= INDEXER_LAG_DOWN_BLOCKS
        ? "down"
        : health.lag >= INDEXER_LAG_DEGRADED_BLOCKS
          ? "degraded"
          : "live";
  } else if (indexedAgeMs != null) {
    indexerState =
      indexedAgeMs > INDEXER_QUIET_DOWN_MS
        ? "down"
        : indexedAgeMs > INDEXER_QUIET_DEGRADED_MS
          ? "degraded"
          : "live";
  } else {
    // Block present but no lag and no timestamp — indexing, freshness unknown.
    indexerState = "degraded";
  }

  const feedLastMs = getLiveTradesLastFetch();
  const feedAgeMs = nowMs != null && feedLastMs != null ? nowMs - feedLastMs : null;
  const openForMs =
    nowMs != null && openedAtRef.current != null ? nowMs - openedAtRef.current : null;
  const feedState: ServiceState | null =
    feedAgeMs != null
      ? feedAgeMs <= FEED_LIVE_MAX_MS
        ? "live"
        : feedAgeMs <= FEED_DEGRADED_MAX_MS
          ? "degraded"
          : "down"
      : openForMs != null && openForMs > FEED_WAITING_GRACE_MS
        ? "down" // page open past the grace window and nothing ever delivered
        : null;

  const lastApi = apiSamples.length > 0 ? apiSamples[apiSamples.length - 1] : null;
  const apiState: ServiceState | null =
    nowMs == null || lastApi == null
      ? null
      : !lastApi.ok
        ? "down"
        : lastApi.ms > API_DEGRADED_LATENCY_MS
          ? "degraded"
          : "live";
  const okLatencies = apiSamples.filter((s) => s.ok).map((s) => s.ms).sort((a, b) => a - b);
  const apiMedian =
    okLatencies.length > 0 ? okLatencies[Math.floor((okLatencies.length - 1) / 2)] : null;

  /* ── Summary (computed, never asserted) ──────────────────────────────── */

  const states = [chainState, indexerState, feedState, apiState];
  const allKnown = states.every((s) => s != null);
  const liveCount = states.filter((s) => s === "live").length;
  const downCount = states.filter((s) => s === "down").length;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <span
          className={`num text-[12px] ${
            !allKnown
              ? "text-muted-foreground"
              : downCount > 0
                ? "text-destructive"
                : liveCount === states.length
                  ? "text-foreground"
                  : "text-muted-foreground"
          }`}
        >
          {allKnown ? `${liveCount}/${states.length} services live` : "measuring services…"}
        </span>
        <div className="flex items-center gap-3 text-[10px] text-muted-foreground">
          <span className="flex items-center gap-1.5">
            <EggDot state="live" /> live
          </span>
          <span className="flex items-center gap-1.5">
            <EggDot state="degraded" /> degraded
          </span>
          <span className="flex items-center gap-1.5">
            <EggDot state="down" /> down
          </span>
        </div>
      </div>

      <div className="divide-y divide-border rounded border border-border bg-card">
        <ServiceRow
          state={chainState}
          name="Chain"
          description="RPC head via the backend health probe"
          metrics={
            <>
              <Metric
                label="head"
                value={
                  health?.chainHead != null
                    ? `#${health.chainHead.toLocaleString("en-US")}`
                    : EM_DASH
                }
              />
              <Metric
                label="chain id"
                value={health != null ? String(health.chainId) : EM_DASH}
              />
            </>
          }
          tick={
            <WidgetDataAge
              getLastUpdated={getStatusHealthLastFetch}
              budgetMs={HEALTH_BUDGET_MS}
              label="health probe"
            />
          }
        />
        <ServiceRow
          state={indexerState}
          name="Indexer"
          description="Blocks decoded into the explorer"
          metrics={
            <>
              <Metric
                label="indexed"
                value={
                  health?.indexedBlock != null
                    ? `#${health.indexedBlock.toLocaleString("en-US")}`
                    : EM_DASH
                }
              />
              <Metric
                label="lag"
                value={health?.lag != null ? `${health.lag.toLocaleString("en-US")} blocks` : EM_DASH}
                alarm={health?.lag != null && health.lag >= INDEXER_LAG_DEGRADED_BLOCKS}
              />
              <Metric
                label="last block"
                value={
                  health?.lastIndexedTs != null
                    ? formatTimeAgo(toMs(health.lastIndexedTs))
                    : EM_DASH
                }
              />
            </>
          }
          tick={
            <WidgetDataAge
              getLastUpdated={getStatusHealthLastFetch}
              budgetMs={HEALTH_BUDGET_MS}
              label="health probe"
            />
          }
        />
        <ServiceRow
          state={feedState}
          name="Feed"
          description="Live trades pipe, observed from this tab"
          metrics={
            <>
              <Metric
                label="last delivery"
                value={feedAgeMs != null ? `${Math.floor(feedAgeMs / 1000)}s ago` : EM_DASH}
                alarm={feedAgeMs != null && feedAgeMs > FEED_LIVE_MAX_MS}
              />
              <Metric
                label="prints buffered"
                value={feedLastMs != null ? String(printCount) : EM_DASH}
              />
            </>
          }
          tick={
            <WidgetDataAge
              getLastUpdated={getLiveTradesLastFetch}
              budgetMs={FEED_LIVE_MAX_MS}
              label="trades feed"
            />
          }
        />
        <ServiceRow
          state={apiState}
          name="API"
          description="Timed /api/pools roundtrip from this tab"
          metrics={
            <>
              <Metric
                label="last probe"
                value={lastApi == null ? EM_DASH : lastApi.ok ? `${lastApi.ms}ms` : "failed"}
                alarm={lastApi != null && (!lastApi.ok || lastApi.ms > API_DEGRADED_LATENCY_MS)}
              />
              <Metric
                label="median"
                value={apiMedian != null ? `${apiMedian}ms` : EM_DASH}
              />
              <Metric
                label="probes"
                value={
                  apiSamples.length > 0 ? `${apiSamples.length} since page open` : EM_DASH
                }
              />
            </>
          }
          tick={
            <WidgetDataAge
              getLastUpdated={getStatusApiProbeLastFetch}
              budgetMs={API_BUDGET_MS}
              label="API probe"
            />
          }
        />
      </div>

      <p className="text-[12px] leading-relaxed text-muted-foreground">
        Nest stores no uptime history, so none is shown — every state above is
        measured live. Chain and indexer figures come from the backend health
        probe; feed and API are observed from this browser tab, so their
        windows count since page open.
      </p>
    </div>
  );
}
