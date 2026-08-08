"use client";

/**
 * Alerts Center — /notifications rebuilt as real alerting (docs/AURORA.md →
 * "New features" P1; Wave 3 DESK scope).
 *
 * Left: the create form — pair picker riding the SHARED pools cache
 * (usePoolsData; the same feed the engine evaluates against, so what you
 * can pick is exactly what can fire), grammar segmented controls for kind
 * and side, a mono threshold input with unit chip, validation as an 11px
 * mono message (never a toast).
 *
 * Right: the live book — Active (with each alert's current observed value,
 * per-alert mute/delete) and Fired (the inbox: fired-at stamp + observed
 * value; opening this page marks it read, which zeroes the header bell).
 *
 * Evaluation itself lives in components/alerts/AlertsEngine.tsx (mounted in
 * the app shell) — this page is the book, not the loop.
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useSearchParams } from "next/navigation";
import {
  addAlert,
  clearFiredAlerts,
  deleteAlert,
  getAlertsSnapshot,
  getServerAlertsSnapshot,
  markFiredAlertsSeen,
  setAlertMuted,
  subscribeAlerts,
  type AlertKind,
  type AlertRecord,
  type PriceCrossDirection,
} from "@/lib/alerts/store";
import {
  ALERT_KIND_LABELS,
  alertValueText,
  describeAlertCondition,
  metricsByPoolName,
  poolMetrics,
  type PoolMetrics,
} from "@/lib/alerts/evaluate";
import { usePoolsData } from "@/lib/hooks/usePoolsData";
import { deltaCell } from "@/lib/market-format";
import {
  EM_DASH,
  formatTimeAgo,
  formatUsdCompact,
  formatUsdPriceShort,
} from "@/lib/format";
import { tokenDisplayName } from "@/lib/utils";
import { shouldReversePair } from "@/lib/pair-reverse";
import type { Pool } from "@/lib/types";

/* ── Pair helpers ────────────────────────────────────────────────────── */

interface PickerPair {
  poolName: string;
  /** Rollup rows also carry their primary pool — a second match key for
   * the pair-page prefill (?create= passes that page's pool_name). */
  primaryPool: string | null;
  baseSymbol: string;
  quoteSymbol: string;
  metrics: PoolMetrics;
}

/** Display-ordered pair rows from the shared cache (screener order kept). */
function toPickerPairs(pools: Pool[]): PickerPair[] {
  return pools.map((pool) => {
    const ext = pool as Pool & { primary_pool?: string | null };
    const s0 = tokenDisplayName(pool.token0);
    const s1 = tokenDisplayName(pool.token1);
    const reversed = shouldReversePair(s0, s1);
    return {
      poolName: pool.pool_name,
      primaryPool: typeof ext.primary_pool === "string" ? ext.primary_pool : null,
      baseSymbol: reversed ? s1 : s0,
      quoteSymbol: reversed ? s0 : s1,
      metrics: poolMetrics(pool),
    };
  });
}

/** "now $0.0042 · +4.2% · $1.2M vol" — the honesty line under the form. */
function metricsSummary(m: PoolMetrics): string {
  const price = m.price != null ? formatUsdPriceShort(m.price) : EM_DASH;
  const delta = deltaCell(m.pct24h).text;
  const vol = m.vol24h != null ? `${formatUsdCompact(m.vol24h)} vol` : `${EM_DASH} vol`;
  return `now ${price} · ${delta} · ${vol}`;
}

/* ── Grammar atoms ───────────────────────────────────────────────────── */

function Segmented<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
}: {
  value: T;
  options: { id: T; label: string }[];
  onChange: (v: T) => void;
  ariaLabel: string;
}) {
  return (
    <div role="group" aria-label={ariaLabel} className="inline-flex items-center rounded border border-border p-0.5">
      {options.map((opt) => {
        const active = opt.id === value;
        return (
          <button
            key={opt.id}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(opt.id)}
            className={`h-7 rounded px-3 text-[12px] font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
              active ? "bg-secondary text-foreground" : "text-muted-foreground hover:text-foreground"
            }`}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

/**
 * Two-stage armed destructive button (Component grammar, Obsidian graft) —
 * the same recipe as the Activity panel's clear: rest = outlined
 * destructive; first click arms (solid fill, "Confirm — 3s", 1px countdown
 * line); an unclicked 3s reverts. Guards irreversibly clearing the inbox.
 */
function TwoStageDestructiveButton({
  label,
  onConfirm,
}: {
  label: string;
  onConfirm: () => void;
}) {
  const [armed, setArmed] = useState(false);
  const [draining, setDraining] = useState(false);
  const revertTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const kickTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const disarm = useCallback(() => {
    if (revertTimer.current) clearTimeout(revertTimer.current);
    if (kickTimer.current) clearTimeout(kickTimer.current);
    revertTimer.current = null;
    kickTimer.current = null;
    setArmed(false);
    setDraining(false);
  }, []);

  useEffect(() => disarm, [disarm]);

  const onClick = () => {
    if (!armed) {
      setArmed(true);
      const reduceMotion =
        typeof window !== "undefined" &&
        window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
      if (!reduceMotion) {
        kickTimer.current = setTimeout(() => setDraining(true), 20);
      }
      revertTimer.current = setTimeout(disarm, 3000);
      return;
    }
    disarm();
    onConfirm();
  };

  return (
    <button
      type="button"
      onClick={onClick}
      onBlur={armed ? disarm : undefined}
      className={`relative h-8 overflow-hidden rounded px-3 text-[12px] font-semibold transition-colors duration-150 active:translate-y-px focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-2 focus-visible:ring-offset-background ${
        armed
          ? "bg-destructive text-white"
          : "border border-destructive/40 text-destructive hover:bg-destructive/10"
      }`}
    >
      {armed ? "Confirm — 3s" : label}
      {armed ? (
        <span
          aria-hidden
          className="absolute bottom-0 left-0 h-px bg-white/80 motion-safe:transition-[width] motion-safe:[transition-duration:2980ms] motion-safe:ease-linear"
          style={{ width: draining ? "0%" : "100%" }}
        />
      ) : null}
    </button>
  );
}

/** Ghost icon button for row actions (≥32px hit area via h-8 w-8). */
function RowIconButton({
  title,
  pressed,
  destructive = false,
  onClick,
  children,
}: {
  title: string;
  pressed?: boolean;
  destructive?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      aria-pressed={pressed}
      onClick={onClick}
      className={`flex h-8 w-8 items-center justify-center rounded transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
        destructive
          ? "text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
          : "text-muted-foreground hover:bg-muted/50 hover:text-foreground"
      }`}
    >
      {children}
    </button>
  );
}

const BellIcon = (
  <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
    <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
    <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
  </svg>
);

const BellOffIcon = (
  <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
    <path d="M8.7 3A6 6 0 0 1 18 8c0 4.5 1.3 7 2.2 8.3" />
    <path d="M17 17H3s3-2 3-9c0-.7.1-1.4.3-2" />
    <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
    <path d="m2 2 20 20" />
  </svg>
);

const TrashIcon = (
  <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
    <path d="M3 6h18" />
    <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
    <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
  </svg>
);

/* ── Create form ─────────────────────────────────────────────────────── */

const KIND_OPTIONS: { id: AlertKind; label: string }[] = [
  { id: "price-cross", label: ALERT_KIND_LABELS["price-cross"] },
  { id: "pct-move", label: ALERT_KIND_LABELS["pct-move"] },
  { id: "volume-spike", label: ALERT_KIND_LABELS["volume-spike"] },
];

const DIRECTION_OPTIONS: { id: PriceCrossDirection; label: string }[] = [
  { id: "above", label: "Above" },
  { id: "below", label: "Below" },
];

/** Compact editable default from a live price: plain decimal (never
 * scientific notation, which micro-cap prices would otherwise hit), 4
 * significant digits below $1, cents above. */
function priceDefault(price: number | null): string {
  if (price == null || !(price > 0)) return "";
  if (price >= 1) return String(Number(price.toFixed(2)));
  const fixed = price.toFixed(12);
  const m = fixed.match(/^0\.(0*)(\d{1,4})/);
  if (!m) return "";
  const trimmed = `0.${m[1]}${m[2]}`.replace(/0+$/, "").replace(/\.$/, "");
  return trimmed === "0" ? "" : trimmed;
}

function CreateAlertForm({
  pairs,
  poolsLoading,
  poolsError,
  prefillPoolName,
}: {
  pairs: PickerPair[];
  poolsLoading: boolean;
  poolsError: string | null;
  prefillPoolName: string | null;
}) {
  const [query, setQuery] = useState("");
  const [selectedPoolName, setSelectedPoolName] = useState<string | null>(null);
  const [kind, setKind] = useState<AlertKind>("price-cross");
  const [direction, setDirection] = useState<PriceCrossDirection>("above");
  const [threshold, setThreshold] = useState("");
  const [prefillMiss, setPrefillMiss] = useState<string | null>(null);
  const prefillDone = useRef(false);

  const selected = useMemo(
    () => pairs.find((p) => p.poolName === selectedPoolName) ?? null,
    [pairs, selectedPoolName]
  );

  // Seed the threshold with the live value when a pair lands on price-cross.
  const seedThreshold = useCallback((pair: PickerPair | null, forKind: AlertKind) => {
    if (!pair) return;
    if (forKind === "price-cross") setThreshold(priceDefault(pair.metrics.price));
    else if (forKind === "pct-move") setThreshold("10");
    else setThreshold("");
  }, []);

  const selectPair = useCallback(
    (pair: PickerPair) => {
      setSelectedPoolName(pair.poolName);
      seedThreshold(pair, kind);
    },
    [kind, seedThreshold]
  );

  // ?create=<pool_name> from the pair-page masthead chip — apply once when
  // the cache can answer. A miss renders an honest mono note, not a guess.
  useEffect(() => {
    if (prefillDone.current || !prefillPoolName || pairs.length === 0) return;
    prefillDone.current = true;
    const hit = pairs.find(
      (p) => p.poolName === prefillPoolName || p.primaryPool === prefillPoolName
    );
    if (hit) selectPair(hit);
    else setPrefillMiss(prefillPoolName);
  }, [prefillPoolName, pairs, selectPair]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const base = q
      ? pairs.filter((p) =>
          `${p.baseSymbol}/${p.quoteSymbol}`.toLowerCase().includes(q)
        )
      : pairs;
    return base.slice(0, 30);
  }, [pairs, query]);

  const thresholdNum = Number(threshold.trim());
  const thresholdValid = threshold.trim() !== "" && Number.isFinite(thresholdNum) && thresholdNum > 0;
  const thresholdError = threshold.trim() !== "" && !thresholdValid;
  const canSubmit = selected != null && thresholdValid;

  // Honesty hint: an above/below level the price already satisfies only
  // fires on a genuine RE-cross — say so before the user finds out later.
  const alreadyPast =
    kind === "price-cross" &&
    selected?.metrics.price != null &&
    thresholdValid &&
    (direction === "above"
      ? selected.metrics.price >= thresholdNum
      : selected.metrics.price <= thresholdNum);

  const submit = () => {
    if (!canSubmit || !selected) return;
    addAlert({
      kind,
      poolName: selected.poolName,
      baseSymbol: selected.baseSymbol,
      quoteSymbol: selected.quoteSymbol,
      threshold: thresholdNum,
      direction: kind === "price-cross" ? direction : undefined,
      baselineValue:
        kind === "price-cross" && selected.metrics.price != null
          ? selected.metrics.price
          : undefined,
    });
    // The new alert appears in Active beside the form — no toast needed.
    seedThreshold(selected, kind);
  };

  const unit = kind === "pct-move" ? "%" : "USD";

  return (
    <section className="rounded-lg border border-border bg-card">
      <div className="flex items-center justify-between border-b border-border px-3 py-1.5">
        <h2 className="terminal-title">Create alert</h2>
      </div>
      <form
        className="space-y-4 p-3"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        {/* Pair picker — the tracked feed is the pickable universe. */}
        <div className="space-y-1.5">
          <label htmlFor="alert-pair-filter" className="terminal-title block">
            Pair
          </label>
          <input
            id="alert-pair-filter"
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search pairs…"
            autoComplete="off"
            className="h-9 w-full rounded border border-border bg-input px-3 text-[13px] text-foreground placeholder:text-muted-foreground focus:border-primary/60 focus:outline-none focus:ring-1 focus:ring-primary/30"
          />
          {prefillMiss ? (
            <p className="font-mono text-[11px] leading-snug text-destructive">
              That pair isn&apos;t in the tracked market feed (top pools), so it
              can&apos;t be evaluated — pick a tracked pair below.
            </p>
          ) : null}
          <div
            role="listbox"
            aria-label="Tracked pairs"
            className="max-h-56 overflow-y-auto rounded border border-border"
          >
            {poolsLoading ? (
              <div className="space-y-px p-1">
                <div className="skeleton h-8 rounded" />
                <div className="skeleton h-8 rounded" />
                <div className="skeleton h-8 rounded" />
              </div>
            ) : poolsError && pairs.length === 0 ? (
              <p className="p-3 font-mono text-[11px] text-destructive">
                Market feed unavailable — alerts can&apos;t be created until it
                answers. It retries automatically.
              </p>
            ) : filtered.length === 0 ? (
              <p className="p-3 text-[12px] text-muted-foreground">
                No tracked pair matches &ldquo;{query.trim()}&rdquo;.
              </p>
            ) : (
              filtered.map((pair) => {
                const active = pair.poolName === selectedPoolName;
                const delta = deltaCell(pair.metrics.pct24h, { density: "pit" });
                return (
                  <button
                    key={pair.poolName}
                    type="button"
                    role="option"
                    aria-selected={active}
                    onClick={() => selectPair(pair)}
                    className={`flex h-8 w-full items-center justify-between gap-2 border-b border-border/60 px-2.5 text-left transition-colors duration-150 last:border-b-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50 ${
                      active
                        ? "heat-edge-primary bg-primary/[0.10]"
                        : "hover:bg-primary/[0.06]"
                    }`}
                  >
                    <span className="min-w-0 truncate text-[12px] font-semibold text-foreground">
                      {pair.baseSymbol}
                      <span className="text-muted-foreground/60"> / {pair.quoteSymbol}</span>
                    </span>
                    <span className="num flex shrink-0 items-center gap-2 text-[11px]">
                      <span className="text-foreground">
                        {pair.metrics.price != null ? (
                          formatUsdPriceShort(pair.metrics.price)
                        ) : (
                          <span className="text-muted-foreground/50">{EM_DASH}</span>
                        )}
                      </span>
                      <span className={delta.className}>{delta.text}</span>
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </div>

        {/* Kind + side — control-level segmented grammar. */}
        <div className="space-y-1.5">
          <span className="terminal-title block">Condition</span>
          <div className="flex flex-wrap items-center gap-2">
            <Segmented
              value={kind}
              options={KIND_OPTIONS}
              onChange={(next) => {
                setKind(next);
                seedThreshold(selected, next);
              }}
              ariaLabel="Alert type"
            />
            {kind === "price-cross" ? (
              <Segmented
                value={direction}
                options={DIRECTION_OPTIONS}
                onChange={setDirection}
                ariaLabel="Cross direction"
              />
            ) : null}
          </div>
        </div>

        {/* Threshold — mono numeric input with the unit chip in the suffix
            slot; errors are 11px mono below, never a toast. */}
        <div className="space-y-1.5">
          <label htmlFor="alert-threshold" className="terminal-title block">
            {kind === "price-cross"
              ? "Price level"
              : kind === "pct-move"
                ? "Move size"
                : "Volume floor"}
          </label>
          <div className="relative">
            <input
              id="alert-threshold"
              type="text"
              inputMode="decimal"
              value={threshold}
              onChange={(e) => setThreshold(e.target.value)}
              placeholder={kind === "pct-move" ? "10" : "0.00"}
              autoComplete="off"
              aria-invalid={thresholdError || undefined}
              className={`num h-9 w-full rounded border bg-input px-3 pr-14 text-[13px] text-foreground placeholder:text-muted-foreground focus:outline-none ${
                thresholdError
                  ? "border-destructive/60 focus:border-destructive/60 focus:ring-1 focus:ring-destructive/30"
                  : "border-border focus:border-primary/60 focus:ring-1 focus:ring-primary/30"
              }`}
            />
            <span
              aria-hidden
              className="num absolute right-1.5 top-1/2 flex h-6 -translate-y-1/2 items-center rounded border border-border bg-card/60 px-1.5 text-[11px] text-muted-foreground"
            >
              {unit}
            </span>
          </div>
          {thresholdError ? (
            <p className="font-mono text-[11px] text-destructive">
              Enter a number greater than zero.
            </p>
          ) : null}
          {selected ? (
            <p className="num text-[11px] text-muted-foreground">
              {metricsSummary(selected.metrics)}
            </p>
          ) : null}
          {alreadyPast ? (
            <p className="num text-[11px] text-muted-foreground">
              Already {direction === "above" ? "≥" : "≤"} this level — fires when
              price crosses it again.
            </p>
          ) : null}
        </div>

        <button
          type="submit"
          disabled={!canSubmit}
          className="h-9 w-full rounded border border-btn/50 bg-transparent px-4 text-[13px] font-semibold text-btn-ink transition-colors duration-150 hover:border-primary hover:bg-primary/10 hover:text-primary active:translate-y-px disabled:pointer-events-none disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-2 focus-visible:ring-offset-background"
        >
          Create alert
        </button>
      </form>
    </section>
  );
}

/* ── Lists ───────────────────────────────────────────────────────────── */

/** Mono chip for a pool that fell out of the tracked feed. */
function UntrackedChip() {
  return (
    <span
      className="num rounded border border-border bg-muted/40 px-1 py-px text-[9px] text-muted-foreground"
      title="This pair is no longer in the tracked market feed (top pools) — evaluation is paused until it returns."
    >
      untracked
    </span>
  );
}

function ActiveAlertRow({
  alert,
  metrics,
}: {
  alert: AlertRecord;
  metrics: PoolMetrics | null;
}) {
  const currentValue = (() => {
    if (!metrics) return null;
    const v =
      alert.kind === "price-cross"
        ? metrics.price
        : alert.kind === "pct-move"
          ? metrics.pct24h
          : metrics.vol24h;
    return v == null ? null : alertValueText(alert, v);
  })();

  return (
    <li
      className={`flex items-center gap-2 border-b border-border/60 px-3 py-2 last:border-b-0 ${
        alert.muted ? "opacity-60" : ""
      }`}
    >
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <span className="truncate text-[13px] font-semibold text-foreground">
            {alert.baseSymbol}
            <span className="text-muted-foreground/60"> / {alert.quoteSymbol}</span>
          </span>
          {!metrics ? <UntrackedChip /> : null}
          {alert.muted ? (
            <span className="num rounded border border-border bg-muted/40 px-1 py-px text-[9px] text-muted-foreground">
              muted
            </span>
          ) : null}
        </div>
        <p className="num mt-0.5 text-[11px] text-muted-foreground">
          {describeAlertCondition(alert)}
          {currentValue ? <span className="text-muted-foreground/70"> · now {currentValue}</span> : null}
        </p>
      </div>
      <span
        className="num shrink-0 text-[10px] text-muted-foreground/70"
        title={new Date(alert.createdAt).toLocaleString()}
      >
        {formatTimeAgo(alert.createdAt, { suffix: false })}
      </span>
      <div className="flex shrink-0 items-center">
        <RowIconButton
          title={alert.muted ? "Unmute alert" : "Mute alert"}
          pressed={alert.muted}
          onClick={() => setAlertMuted(alert.id, !alert.muted)}
        >
          {alert.muted ? BellOffIcon : BellIcon}
        </RowIconButton>
        <RowIconButton title="Delete alert" destructive onClick={() => deleteAlert(alert.id)}>
          {TrashIcon}
        </RowIconButton>
      </div>
    </li>
  );
}

function FiredAlertRow({ alert }: { alert: AlertRecord }) {
  return (
    <li className="flex items-center gap-2 border-b border-border/60 px-3 py-2 last:border-b-0">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <span className="truncate text-[13px] font-semibold text-foreground">
            {alert.baseSymbol}
            <span className="text-muted-foreground/60"> / {alert.quoteSymbol}</span>
          </span>
          <span className="font-mono text-[9px] uppercase tracking-widest text-primary">
            Fired
          </span>
        </div>
        <p className="num mt-0.5 text-[11px] text-muted-foreground">
          {describeAlertCondition(alert)}
          {alert.firedValue != null ? (
            <span className="text-muted-foreground/70">
              {" "}
              · at {alertValueText(alert, alert.firedValue)}
            </span>
          ) : null}
        </p>
      </div>
      <span
        className="num shrink-0 text-[10px] text-muted-foreground/70"
        title={alert.firedAt != null ? new Date(alert.firedAt).toLocaleString() : undefined}
      >
        {alert.firedAt != null ? formatTimeAgo(alert.firedAt, { suffix: false }) : EM_DASH}
      </span>
      <div className="flex shrink-0 items-center">
        <RowIconButton title="Delete from history" destructive onClick={() => deleteAlert(alert.id)}>
          {TrashIcon}
        </RowIconButton>
      </div>
    </li>
  );
}

/* ── Page body ───────────────────────────────────────────────────────── */

function useAlerts(): AlertRecord[] {
  return useSyncExternalStore(subscribeAlerts, getAlertsSnapshot, getServerAlertsSnapshot);
}

export function AlertsCenterClient() {
  const searchParams = useSearchParams();
  const prefillPoolName = searchParams.get("create");
  const { pools, loading: poolsLoading, error: poolsError } = usePoolsData(100);
  const alerts = useAlerts();

  const pairs = useMemo(() => toPickerPairs(pools), [pools]);
  const metricsMap = useMemo(() => metricsByPoolName(pools), [pools]);

  const active = useMemo(() => alerts.filter((a) => a.firedAt == null), [alerts]);
  const fired = useMemo(() => {
    return alerts
      .filter((a) => a.firedAt != null)
      .sort((a, b) => (b.firedAt ?? 0) - (a.firedAt ?? 0));
  }, [alerts]);

  // Being here IS reading the inbox: zero the bell whenever unseen fires
  // exist (including one landing while the page is open).
  useEffect(() => {
    if (alerts.some((a) => a.firedAt != null && a.seen !== true)) {
      markFiredAlertsSeen();
    }
  }, [alerts]);

  const empty = alerts.length === 0;

  return (
    <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,360px)_minmax(0,1fr)]">
      <CreateAlertForm
        pairs={pairs}
        poolsLoading={poolsLoading}
        poolsError={poolsError}
        prefillPoolName={prefillPoolName}
      />

      {empty ? (
        <section className="rounded-lg border border-border bg-card">
          {/* The bowl appears only in absence (docs/AURORA.md → EMPTY STATES). */}
          <div className="flex flex-col items-center justify-center gap-3 px-8 py-16 text-center">
            <svg
              aria-hidden
              viewBox="0 0 48 48"
              className="h-12 w-12 text-border"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
            >
              <path d="M7 19a17 17 0 0 0 34 0" />
              <path d="M7 19h34" />
            </svg>
            <p className="font-display text-[20px] font-medium leading-tight text-foreground">
              Nothing roosting here yet
            </p>
            <p className="max-w-sm text-[12px] text-muted-foreground">
              Set a price cross, a 24h move, or a volume floor on any tracked
              pair. Alerts evaluate against the live market feed while Nest is
              open and land here — plus a toast the moment they fire.
            </p>
          </div>
        </section>
      ) : (
        <div className="min-w-0 space-y-4">
          <section className="rounded-lg border border-border bg-card">
            <div className="flex h-9 items-center justify-between border-b border-border px-3">
              <h2 className="terminal-title">Active</h2>
              <span className="num text-[10px] text-muted-foreground">{active.length}</span>
            </div>
            {active.length === 0 ? (
              <p className="px-3 py-4 text-[12px] text-muted-foreground">
                No active alerts — everything has fired or been cleared.
              </p>
            ) : (
              <ul>
                {active.map((alert) => (
                  <ActiveAlertRow
                    key={alert.id}
                    alert={alert}
                    metrics={metricsMap.get(alert.poolName) ?? null}
                  />
                ))}
              </ul>
            )}
          </section>

          <section className="rounded-lg border border-border bg-card">
            <div className="flex h-9 items-center justify-between border-b border-border px-3">
              <h2 className="terminal-title">Fired</h2>
              <div className="flex items-center gap-2">
                <span className="num text-[10px] text-muted-foreground">{fired.length}</span>
                {fired.length > 0 ? (
                  <TwoStageDestructiveButton label="Clear history" onConfirm={clearFiredAlerts} />
                ) : null}
              </div>
            </div>
            {fired.length === 0 ? (
              <p className="px-3 py-4 text-[12px] text-muted-foreground">
                Nothing has fired yet.
              </p>
            ) : (
              <ul>
                {fired.map((alert) => (
                  <FiredAlertRow key={alert.id} alert={alert} />
                ))}
              </ul>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
