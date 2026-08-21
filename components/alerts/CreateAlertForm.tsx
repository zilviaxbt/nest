"use client";

/**
 * The alert create form, extracted from the Alerts Center so it can render in
 * two homes: the /notifications left column (chrome="card", the original) and
 * the pair-page CreateAlertDialog (chrome="bare" — the dialog owns the chrome),
 * where the chart stays visible while the alert is set. One form, one behavior:
 * the wallet connect + signature still belong to the Create click that needs
 * them, never to mount.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertsRequestError,
  createAlertRuleWithSession,
} from "@/lib/alerts/client";
import {
  ALERT_KIND_LABELS,
  CONDITION_BY_KIND,
  alertParamsFor,
  poolMetrics,
  type AlertKind,
  type PoolMetrics,
  type PriceCrossDirection,
} from "@/lib/alerts/display";
import { validateAlertParams } from "@/lib/alerts-shared/schemas";
import { deltaCell } from "@/lib/market-format";
import { EM_DASH, formatUsdCompact, formatUsdPriceShort } from "@/lib/format";
import { tokenDisplayName } from "@/lib/utils";
import { shouldReversePair } from "@/lib/pair-reverse";
import type { Pool } from "@/lib/types";

/* ── Pair helpers ────────────────────────────────────────────────────── */

export interface PickerPair {
  poolName: string;
  /** Rollup rows also carry their primary pool — a second match key for
   * the pair-page prefill (?create= passes that page's pool_name). */
  primaryPool: string | null;
  baseSymbol: string;
  quoteSymbol: string;
  metrics: PoolMetrics;
}

/** Display-ordered pair rows from the shared cache (screener order kept). */
export function toPickerPairs(pools: Pool[]): PickerPair[] {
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
  title,
}: {
  value: T;
  options: { id: T; label: string }[];
  onChange: (v: T) => void;
  ariaLabel: string;
  /** Hover explanation for a control whose two words are the whole label. */
  title?: string;
}) {
  return (
    <div role="group" aria-label={ariaLabel} title={title} className="inline-flex items-center rounded border border-border p-0.5">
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

/** Fire once and retire (v1's law, still the default) or keep watching. */
type RepeatMode = "once" | "repeat";

const REPEAT_OPTIONS: { id: RepeatMode; label: string }[] = [
  { id: "once", label: "Once" },
  { id: "repeat", label: "Repeating" },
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

/**
 * The 11px mono line a failed create earns. A declined wallet signature is a
 * no-op, not a failure, so it returns null; the server's refusals (notably the
 * 409 cap sentence) are rendered verbatim — that sentence is written server-side
 * and must not be reworded here.
 */
export function createErrorText(err: unknown): string | null {
  if (err instanceof AlertsRequestError) return err.message;
  if (err instanceof Error) {
    if (err.message === "Wallet signature required") return null;
    return err.message;
  }
  return "Couldn't create that alert. Try again.";
}

export function CreateAlertForm({
  pairs,
  poolsLoading,
  poolsError,
  prefillPoolName,
  address,
  signMessage,
  connectCancelledAt,
  onCreated,
  onRequestConnect,
  chrome = "card",
}: {
  pairs: PickerPair[];
  poolsLoading: boolean;
  poolsError: string | null;
  prefillPoolName: string | null;
  address: string | null;
  signMessage: (message: string) => Promise<string | null>;
  /** Bumped whenever the connect modal was closed without a wallet. */
  connectCancelledAt: number;
  onCreated: (sessionToken: string) => void;
  onRequestConnect: () => void;
  /** "card" (the /notifications column, default) renders its own section
   * chrome; "bare" is for hosts that own the chrome (CreateAlertDialog). */
  chrome?: "card" | "bare";
}) {
  const [query, setQuery] = useState("");
  const [selectedPoolName, setSelectedPoolName] = useState<string | null>(null);
  const [kind, setKind] = useState<AlertKind>("price-cross");
  const [direction, setDirection] = useState<PriceCrossDirection>("above");
  const [repeat, setRepeat] = useState<RepeatMode>("once");
  const [threshold, setThreshold] = useState("");
  const [prefillMiss, setPrefillMiss] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const prefillDone = useRef(false);
  /** A create that is waiting on the wallet the user is connecting right now. */
  const pendingCreate = useRef(false);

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

  /**
   * The whole create path: one call that connects nothing it doesn't have to.
   * `createAlertRuleWithSession` reuses a stored session silently and only asks
   * the wallet to sign when there is none — so the signature prompt belongs to
   * THIS click, and never to page load.
   */
  const createNow = useCallback(
    async (owner: string) => {
      if (!selected || !thresholdValid) return;
      const condition = CONDITION_BY_KIND[kind];
      // The SAME registry the BFF and backend run, so what this form sends is
      // exactly what the server accepts — no extra key can slip past .strict().
      const params = validateAlertParams(
        condition,
        alertParamsFor(kind, thresholdNum, direction)
      );
      if (!params.ok) {
        setSubmitError(params.error);
        return;
      }
      setSubmitting(true);
      setSubmitError(null);
      try {
        const { sessionToken } = await createAlertRuleWithSession(owner, signMessage, {
          condition,
          // The picker's pool_name IS the token address — the rule target
          // needs no translation.
          target: selected.poolName,
          params: params.params,
          // What the picker showed, stored WITH the rule: the row still reads
          // "CASHCAT / WETH" on another device and after this cache rotates.
          label: `${selected.baseSymbol} / ${selected.quoteSymbol}`,
          oneShot: repeat === "once",
        });
        onCreated(sessionToken);
        // The new alert appears in Active beside the form — no toast needed.
        seedThreshold(selected, kind);
      } catch (err) {
        setSubmitError(createErrorText(err));
      } finally {
        setSubmitting(false);
      }
    },
    [
      direction,
      kind,
      onCreated,
      repeat,
      seedThreshold,
      selected,
      signMessage,
      thresholdNum,
      thresholdValid,
    ]
  );

  // A create clicked with no wallet resumes the moment one arrives — the
  // connect modal is a step inside that click, not a wall in front of it.
  useEffect(() => {
    if (!address || !pendingCreate.current) return;
    pendingCreate.current = false;
    void createNow(address);
  }, [address, createNow]);

  // Backing out of the connect modal ends that click. Without this, connecting
  // later from anywhere else would create an alert the user never re-asked for.
  useEffect(() => {
    if (connectCancelledAt > 0) pendingCreate.current = false;
  }, [connectCancelledAt]);

  const submit = () => {
    if (!canSubmit || submitting) return;
    setSubmitError(null);
    if (!address) {
      pendingCreate.current = true;
      onRequestConnect();
      return;
    }
    void createNow(address);
  };

  const unit = kind === "pct-move" ? "%" : "USD";

  const form = (
    <form
      className={chrome === "card" ? "space-y-4 p-3" : "space-y-4"}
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

      {/* Repeat — one-shot (v1's law) or keep watching after the first hit.
          ONE inline row: the panel's rhythm is Pair → Condition → Level →
          Create, and a new control earns a line, not a paragraph. The two
          words are the label; the tooltip carries the rest. */}
      <div className="flex items-center justify-between gap-3">
        <span className="terminal-title">Repeat</span>
        <Segmented
          value={repeat}
          options={REPEAT_OPTIONS}
          onChange={setRepeat}
          ariaLabel="Repeat mode"
          title="Once: fires one time, then moves to Fired. Repeating: stays armed and fires again every time the condition is met."
        />
      </div>

      {submitError ? (
        <p className="font-mono text-[11px] leading-snug text-destructive">{submitError}</p>
      ) : null}

      <button
        type="submit"
        disabled={!canSubmit || submitting}
        className="h-9 w-full rounded border border-btn/50 bg-transparent px-4 text-[13px] font-semibold text-btn-ink transition-colors duration-150 hover:border-primary hover:bg-primary/10 hover:text-primary active:translate-y-px disabled:pointer-events-none disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-2 focus-visible:ring-offset-background"
      >
        {submitting ? "Creating…" : "Create alert"}
      </button>
    </form>
  );

  if (chrome === "bare") return form;

  return (
    <section className="rounded-lg border border-border bg-card">
      <div className="flex items-center justify-between border-b border-border px-3 py-1.5">
        <h2 className="terminal-title">Create alert</h2>
      </div>
      {form}
    </section>
  );
}
