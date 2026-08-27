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
  ALERT_KINDS,
  CONDITION_BY_KIND,
  alertParamsFor,
  defaultRepeatFor,
  isEventAlertKind,
  isNftAlertKind,
  poolMetrics,
  type AlertKind,
  type AlertRepeatMode,
  type LaunchMatchOn,
  type PoolMetrics,
  type PriceCrossDirection,
} from "@/lib/alerts/display";
import {
  ALERT_LAUNCH_PATTERN_MAX_LEN,
  isChecksumAddress,
  validateAlertParams,
} from "@/lib/alerts-shared/schemas";
import { deltaCell } from "@/lib/market-format";
import { EM_DASH, formatUsdCompact, formatUsdPriceShort } from "@/lib/format";
import { shortenAddress } from "@/lib/explorer/format";
import { tokenDisplayName } from "@/lib/utils";
import { shouldReversePair } from "@/lib/pair-reverse";
import type { Pool } from "@/lib/types";

/* ── Deployer-tier chips ─────────────────────────────────────────────── */

/**
 * Plain-words definitions for the tier chips — the ALERT semantics, which
 * are stricter than the launch-card chip where they differ (established
 * needs the full record scored; first-launch needs a truly empty record).
 * Source of truth: backend deployerScore.ts + tierMatchesForAlert.
 */
const TIER_CHIPS = [
  {
    id: "high-risk",
    label: "High-risk",
    blurb:
      "Two or more of this wallet's past launches collapsed — lost essentially all value, then went quiet — and the collapses outnumber their tokens still trading. The strongest warning tier.",
  },
  {
    id: "mixed",
    label: "Mixed record",
    blurb:
      "At least one of the wallet's past launches collapsed, but the record sits below the high-risk bar: failures alongside tokens that are still alive.",
  },
  {
    id: "established",
    label: "Established",
    blurb:
      "Two or more prior launches, none collapsed. This alert fires only once the wallet's full record has been scored — partial data never pages you as established.",
  },
  {
    id: "first-launch",
    label: "First launch",
    blurb:
      "The wallet has never launched a token before — the alert fires only on a truly empty record. Brand-new deployers, for better or worse.",
  },
] as const;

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
    // flex-wrap: the seven-kind Condition row was overflowing the dialog
    // border on narrow widths (owner report 2026-08-26) — segments flow to a
    // second row inside the frame instead of escaping it.
    <div role="group" aria-label={ariaLabel} title={title} className="inline-flex max-w-full flex-wrap items-center rounded border border-border p-0.5">
      {options.map((opt) => {
        const active = opt.id === value;
        return (
          <button
            key={opt.id}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(opt.id)}
            className={`h-7 whitespace-nowrap rounded px-3 text-[12px] font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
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

const KIND_OPTIONS: { id: AlertKind; label: string }[] = ALERT_KINDS.map((id) => ({
  id,
  label: ALERT_KIND_LABELS[id],
}));

const DIRECTION_OPTIONS: { id: PriceCrossDirection; label: string }[] = [
  { id: "above", label: "Above" },
  { id: "below", label: "Below" },
];

/** Which metadata field a launch-name pattern may hit (Both is the default). */
const MATCH_ON_OPTIONS: { id: LaunchMatchOn; label: string }[] = [
  { id: "name", label: "Name" },
  { id: "symbol", label: "Symbol" },
  { id: "both", label: "Both" },
];

/** Fire once and retire (v1's law) or keep watching — see defaultRepeatFor. */
type RepeatMode = AlertRepeatMode;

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
  initialKind = "price-cross",
  initialWallet,
  initialNftContract,
  initialNftName,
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
  /** Which kind the form opens on (the /launchpads entry point preselects
   * "launch-name"); the default preserves the original behavior. */
  initialKind?: AlertKind;
  /** Pre-fills the wallet field (Follow buttons pass the trader/deployer). */
  initialWallet?: string;
  /** NFT entry points (the collection page) prefill the watched contract… */
  initialNftContract?: string;
  /** …and its display name, which becomes the rule's stored label. */
  initialNftName?: string;
}) {
  const [query, setQuery] = useState("");
  const [selectedPoolName, setSelectedPoolName] = useState<string | null>(null);
  const [kind, setKind] = useState<AlertKind>(initialKind);
  const [direction, setDirection] = useState<PriceCrossDirection>("above");
  const [repeat, setRepeat] = useState<RepeatMode>(defaultRepeatFor(initialKind));
  const [threshold, setThreshold] = useState("");
  // Launch-kind inputs: the substring for "Launch name", the wallet for
  // "Launch deployer" — the pair picker plays no part in either.
  const [pattern, setPattern] = useState("");
  const [matchOn, setMatchOn] = useState<LaunchMatchOn>("both");
  const [deployer, setDeployer] = useState(initialWallet ?? "");
  // NFT-kind inputs: the watched collection contract (prefilled by the
  // collection page's entry point) and, for the sale kind, an optional exact
  // token id — set, the rule becomes NFT_TOKEN_SALE ("this token sells, any
  // price"); empty, it is NFT_SALE_OVER over the ETH floor below.
  const [nftContract, setNftContract] = useState(initialNftContract ?? "");
  const [nftTokenId, setNftTokenId] = useState("");
  // Deployer-tier subscription — defaults to the warn-me pair (the
  // collapse-driven tiers), the kind's primary use.
  const [tiers, setTiers] = useState<string[]>(["high-risk", "mixed"]);
  /** Chip the pointer/focus is on — its definition swaps into the copy slot. */
  const [tierHint, setTierHint] = useState<string | null>(null);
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

  // Launch kinds replace the pair+threshold pair of requirements with their
  // own single input: a non-empty pattern, or a checksum-valid wallet.
  // Event kinds (launches + wallet-trade) replace the pair+threshold inputs
  // with their own single input; wallet-trade reuses the wallet field.
  const isNftKind = isNftAlertKind(kind);
  const isLaunchKind = isEventAlertKind(kind) || isNftKind;
  const patternTrimmed = pattern.trim();
  const patternError = pattern.length > ALERT_LAUNCH_PATTERN_MAX_LEN;
  const patternValid = patternTrimmed.length > 0 && !patternError;
  const deployerTrimmed = deployer.trim();
  const deployerValid = isChecksumAddress(deployerTrimmed);
  const deployerError = deployerTrimmed !== "" && !deployerValid;
  const nftContractTrimmed = nftContract.trim();
  const nftContractValid = isChecksumAddress(nftContractTrimmed);
  const nftContractError = nftContractTrimmed !== "" && !nftContractValid;
  const nftTokenIdTrimmed = nftTokenId.trim();
  const nftTokenIdValid = /^[0-9]{1,78}$/.test(nftTokenIdTrimmed);
  const nftTokenIdError = nftTokenIdTrimmed !== "" && !nftTokenIdValid;
  /** Token id set → NFT_TOKEN_SALE, no price floor to fill in. */
  const nftTokenSale = kind === "nft-sale" && nftTokenIdTrimmed !== "";

  const canSubmit =
    kind === "launch-name"
      ? patternValid
      : kind === "launch-tier"
        ? tiers.length > 0
        : kind === "launch-deployer" || kind === "wallet-trade"
          ? deployerValid
          : kind === "nft-floor"
            ? nftContractValid && thresholdValid
            : kind === "nft-sale"
              ? nftContractValid && (nftTokenSale ? nftTokenIdValid : thresholdValid)
              : selected != null && thresholdValid;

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
      // One chip, two conditions: an NFT sale rule WITH a token id becomes
      // NFT_TOKEN_SALE ("this token sells, any price"); without one it is the
      // registry's NFT_SALE_OVER (ETH price floor).
      const condition = nftTokenSale ? "NFT_TOKEN_SALE" : CONDITION_BY_KIND[kind];
      // Target + label per kind: the numeric kinds keep the picker's token
      // address; launch-name is a GLOBAL rule (target ''), launch-deployer
      // targets the typed wallet. The label is what the row will read as.
      let target: string;
      let label: string;
      if (kind === "launch-name") {
        if (!patternValid) return;
        target = "";
        label = `Launches matching "${patternTrimmed}"`;
      } else if (kind === "launch-tier") {
        if (tiers.length === 0) return;
        target = "";
        label = `Launches by ${[...tiers].sort().join(" / ")} deployers`;
      } else if (kind === "launch-deployer") {
        if (!deployerValid) return;
        target = deployerTrimmed;
        label = `Launches by ${shortenAddress(deployerTrimmed, 6)}`;
      } else if (kind === "wallet-trade") {
        if (!deployerValid) return;
        target = deployerTrimmed;
        label = `Trades by ${shortenAddress(deployerTrimmed, 6)}`;
      } else if (kind === "nft-floor" || kind === "nft-sale") {
        if (!nftContractValid) return;
        target = nftContractTrimmed;
        const name = initialNftName?.trim() || shortenAddress(nftContractTrimmed, 6);
        label =
          kind === "nft-floor"
            ? `${name} floor`
            : nftTokenSale
              ? `${name} #${nftTokenIdTrimmed}`
              : `${name} sales`;
      } else {
        if (!selected || !thresholdValid) return;
        // The picker's pool_name IS the token address — the rule target
        // needs no translation.
        target = selected.poolName;
        // What the picker showed, stored WITH the rule: the row still reads
        // "CASHCAT / WETH" on another device and after this cache rotates.
        label = `${selected.baseSymbol} / ${selected.quoteSymbol}`;
      }
      // The SAME registry the BFF and backend run, so what this form sends is
      // exactly what the server accepts — no extra key can slip past .strict().
      const params = validateAlertParams(
        condition,
        nftTokenSale
          ? { tokenId: nftTokenIdTrimmed }
          : alertParamsFor(kind, thresholdNum, direction, {
              pattern: patternTrimmed,
              matchOn,
              tiers,
            })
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
          target,
          params: params.params,
          label,
          oneShot: repeat === "once",
        });
        onCreated(sessionToken);
        // The new alert appears in Active beside the form — no toast needed.
        if (!isEventAlertKind(kind)) seedThreshold(selected, kind);
      } catch (err) {
        setSubmitError(createErrorText(err));
      } finally {
        setSubmitting(false);
      }
    },
    [
      deployerTrimmed,
      deployerValid,
      direction,
      initialNftName,
      kind,
      matchOn,
      nftContractTrimmed,
      nftContractValid,
      nftTokenIdTrimmed,
      nftTokenSale,
      onCreated,
      patternTrimmed,
      patternValid,
      repeat,
      seedThreshold,
      selected,
      signMessage,
      thresholdNum,
      thresholdValid,
      tiers,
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

  const unit = kind === "pct-move" ? "%" : isNftKind ? "ETH" : "USD";

  const form = (
    <form
      className={chrome === "card" ? "space-y-4 p-3" : "space-y-4"}
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      {/* Pair picker — the tracked feed is the pickable universe. The launch
          kinds watch EVENTS, not a pool, so the picker leaves entirely. */}
      {isLaunchKind ? null : (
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
      )}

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
              // Switching condition starts a different kind of rule, so the
              // repeat mode follows its default rather than carrying over a
              // one-shot that would silently retire a follow after one trade.
              setRepeat(defaultRepeatFor(next));
            }}
            ariaLabel="Alert type"
          />
          {kind === "price-cross" || kind === "nft-floor" ? (
            <Segmented
              value={direction}
              options={DIRECTION_OPTIONS}
              onChange={setDirection}
              ariaLabel={kind === "nft-floor" ? "Floor direction" : "Cross direction"}
            />
          ) : null}
          {kind === "launch-name" ? (
            <Segmented
              value={matchOn}
              options={MATCH_ON_OPTIONS}
              onChange={setMatchOn}
              ariaLabel="Match against"
              title="Which token field the text must appear in: its name, its ticker symbol, or either."
            />
          ) : null}
        </div>
      </div>

      {kind === "launch-name" ? (
        /* Launch-name — one text input; the pattern is a case-insensitive
           substring, plain text only (no wildcards to explain away). */
        <div className="space-y-1.5">
          <label htmlFor="alert-launch-pattern" className="terminal-title block">
            Name contains
          </label>
          <input
            id="alert-launch-pattern"
            type="text"
            value={pattern}
            onChange={(e) => setPattern(e.target.value)}
            placeholder="e.g. moon"
            autoComplete="off"
            aria-invalid={patternError || undefined}
            className={`h-9 w-full rounded border bg-input px-3 text-[13px] text-foreground placeholder:text-muted-foreground focus:outline-none ${
              patternError
                ? "border-destructive/60 focus:border-destructive/60 focus:ring-1 focus:ring-destructive/30"
                : "border-border focus:border-primary/60 focus:ring-1 focus:ring-primary/30"
            }`}
          />
          {patternError ? (
            <p className="font-mono text-[11px] text-destructive">
              Up to {ALERT_LAUNCH_PATTERN_MAX_LEN} characters.
            </p>
          ) : null}
          <p className="text-[11px] text-muted-foreground">
            Fires on every new launchpad token whose{" "}
            {matchOn === "both" ? "name or symbol" : matchOn} contains this
            text. Plain text, case-insensitive.
          </p>
        </div>
      ) : kind === "launch-tier" ? (
        /* One GLOBAL rule over every launch, matched by the deployer's judged
           tier. Multi-select chips; hovering, focusing, or tapping a chip
           swaps its plain-words definition into the copy slot below (owner
           ruling 2026-08-26: people need to know how the tool works). */
        <div className="space-y-1.5">
          <span className="terminal-title block">Deployer tiers to watch</span>
          <div
            className="flex flex-wrap gap-1.5"
            role="group"
            aria-label="Deployer tiers to watch"
            onMouseLeave={() => setTierHint(null)}
          >
            {TIER_CHIPS.map(({ id, label: labelText, blurb }) => {
              const active = tiers.includes(id);
              return (
                <button
                  key={id}
                  type="button"
                  aria-pressed={active}
                  title={blurb}
                  onMouseEnter={() => setTierHint(id)}
                  onFocus={() => setTierHint(id)}
                  onClick={() => {
                    setTierHint(id);
                    setTiers((prev) => (prev.includes(id) ? prev.filter((t) => t !== id) : [...prev, id]));
                  }}
                  className={`rounded-full border px-2.5 py-1 font-mono text-[10px] font-semibold uppercase tracking-[0.06em] transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
                    active
                      ? "border-primary/60 bg-primary/[0.10] text-foreground"
                      : "border-border bg-secondary/50 text-muted-foreground hover:bg-secondary hover:text-foreground"
                  }`}
                >
                  {labelText}
                </button>
              );
            })}
          </div>
          {tiers.length === 0 ? (
            <p className="font-mono text-[11px] text-destructive">Pick at least one tier.</p>
          ) : null}
          {/* aria-live so screen readers hear the definition the pointer sees. */}
          <p className="text-[11px] text-muted-foreground" aria-live="polite">
            {tierHint != null ? (
              <>
                <span className="font-semibold text-foreground/80">
                  {TIER_CHIPS.find((t) => t.id === tierHint)?.label}:
                </span>{" "}
                {TIER_CHIPS.find((t) => t.id === tierHint)?.blurb}
              </>
            ) : (
              <>
                One rule covers every launch on the chain. Tiers come from the deployer&apos;s judged
                on-chain record (the same criteria as the launch-card chips) — a record of behaviour,
                not an identity claim. Hover a tier for what it means.
              </>
            )}
          </p>
        </div>
      ) : isNftKind ? (
        /* NFT kinds — the collection contract IS the rule's target; the sale
           kind adds an optional exact token id (set, the rule watches that
           one token selling at any price; empty, the ETH floor below rules). */
        <div className="space-y-1.5">
          <label htmlFor="alert-nft-contract" className="terminal-title block">
            Collection contract
          </label>
          {initialNftName?.trim() && nftContract === (initialNftContract ?? "") ? (
            <p className="text-[11px] font-semibold text-foreground/80">{initialNftName.trim()}</p>
          ) : null}
          <input
            id="alert-nft-contract"
            type="text"
            inputMode="text"
            value={nftContract}
            onChange={(e) => setNftContract(e.target.value)}
            placeholder="0x…"
            autoComplete="off"
            spellCheck={false}
            aria-invalid={nftContractError || undefined}
            className={`num h-9 w-full rounded border bg-input px-3 text-[13px] text-foreground placeholder:text-muted-foreground focus:outline-none ${
              nftContractError
                ? "border-destructive/60 focus:border-destructive/60 focus:ring-1 focus:ring-destructive/30"
                : "border-border focus:border-primary/60 focus:ring-1 focus:ring-primary/30"
            }`}
          />
          {nftContractError ? (
            <p className="font-mono text-[11px] text-destructive">
              Enter a valid collection address (0x + 40 hex characters).
            </p>
          ) : null}
          {kind === "nft-sale" ? (
            <>
              <label htmlFor="alert-nft-token-id" className="terminal-title block pt-1">
                Token ID (optional)
              </label>
              <input
                id="alert-nft-token-id"
                type="text"
                inputMode="numeric"
                value={nftTokenId}
                onChange={(e) => setNftTokenId(e.target.value)}
                placeholder="e.g. 1234 — empty watches every sale"
                autoComplete="off"
                spellCheck={false}
                aria-invalid={nftTokenIdError || undefined}
                className={`num h-9 w-full rounded border bg-input px-3 text-[13px] text-foreground placeholder:text-muted-foreground focus:outline-none ${
                  nftTokenIdError
                    ? "border-destructive/60 focus:border-destructive/60 focus:ring-1 focus:ring-destructive/30"
                    : "border-border focus:border-primary/60 focus:ring-1 focus:ring-primary/30"
                }`}
              />
              {nftTokenIdError ? (
                <p className="font-mono text-[11px] text-destructive">
                  Decimal digits only (the number after # on the token).
                </p>
              ) : null}
            </>
          ) : null}
          {!nftTokenSale ? (
            <>
              <label htmlFor="alert-nft-threshold" className="terminal-title block pt-1">
                {kind === "nft-floor" ? "Floor level" : "Min sale price"}
              </label>
              <div className="relative">
                <input
                  id="alert-nft-threshold"
                  type="text"
                  inputMode="decimal"
                  value={threshold}
                  onChange={(e) => setThreshold(e.target.value)}
                  placeholder="0.00"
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
                  ETH
                </span>
              </div>
              {thresholdError ? (
                <p className="font-mono text-[11px] text-destructive">
                  Enter a number greater than zero.
                </p>
              ) : null}
            </>
          ) : null}
          <p className="text-[11px] text-muted-foreground">
            {kind === "nft-floor"
              ? "Fires when the collection's 24h floor crosses your ETH level. The floor comes from live listings, falling back to the lowest recent sale."
              : nftTokenSale
                ? "Fires whenever this exact token sells, at any price."
                : "Fires on every sale in this collection at or over the ETH floor above."}
          </p>
        </div>
      ) : kind === "launch-deployer" || kind === "wallet-trade" ? (
        /* Launch-deployer / follow-wallet — the wallet IS the rule's target. */
        <div className="space-y-1.5">
          <label htmlFor="alert-launch-deployer" className="terminal-title block">
            {kind === "wallet-trade" ? "Wallet to follow" : "Deployer wallet"}
          </label>
          <input
            id="alert-launch-deployer"
            type="text"
            inputMode="text"
            value={deployer}
            onChange={(e) => setDeployer(e.target.value)}
            placeholder="0x…"
            autoComplete="off"
            spellCheck={false}
            aria-invalid={deployerError || undefined}
            className={`num h-9 w-full rounded border bg-input px-3 text-[13px] text-foreground placeholder:text-muted-foreground focus:outline-none ${
              deployerError
                ? "border-destructive/60 focus:border-destructive/60 focus:ring-1 focus:ring-destructive/30"
                : "border-border focus:border-primary/60 focus:ring-1 focus:ring-primary/30"
            }`}
          />
          {deployerError ? (
            <p className="font-mono text-[11px] text-destructive">
              Enter a valid wallet address (0x + 40 hex characters).
            </p>
          ) : null}
          <p className="text-[11px] text-muted-foreground">
            {kind === "wallet-trade"
              ? "Fires on every DEX trade this wallet makes — what they buy, what they sell, straight off the chain."
              : "Fires whenever this wallet deploys a new token on any tracked launchpad."}
          </p>
        </div>
      ) : (
      /* Threshold — mono numeric input with the unit chip in the suffix
          slot; errors are 11px mono below, never a toast. */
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
      )}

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
