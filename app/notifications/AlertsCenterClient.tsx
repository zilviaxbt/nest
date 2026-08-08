"use client";

/**
 * Alerts Center — /notifications on the backend-owned alerts subsystem
 * (docs/nest-alerts-architecture.md §7 API, §8 frontend).
 *
 * Two tabs, one wallet:
 *   Inbox     — the fired rows the evaluator wrote (GET /api/alerts/inbox),
 *               cursor-paginated newest first, read state server-side.
 *   My Alerts — the rule book (GET/POST/PATCH/DELETE /api/alerts/rules) plus
 *               the create form, under the 30-rule owner law.
 *
 * v1 delivery is inbox-only, so there is no channel picker: every control on
 * this page is real. Nothing here evaluates anything — the backend evaluator
 * fires, this page reads.
 *
 * Identity: every request carries the wallet session token in x-nest-session
 * and the server derives the owner from it. A poll never pops a signature; the
 * one "Authorize" button below is where that cost is paid, explicitly.
 */

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { getAddress } from "viem";

import { WalletConnectModal } from "@/components/wallet/WalletConnectModal";
import {
  AlertsRequestError,
  createAlertRule,
  deleteAlertRule,
  fetchAlertInbox,
  fetchAlertRules,
  markAlertsRead,
  patchAlertRule,
} from "@/lib/alerts/client";
import {
  createRuleBlockedReason,
  formatRuleCount,
  truncateRejectedTarget,
} from "@/lib/alerts/create-form";
import {
  conditionLabel,
  describeNotification,
  describeRule,
  numParam,
  strParam,
} from "@/lib/alerts/describe";
import { refreshAlertsUnread, useAlertsUnread } from "@/lib/alerts/unread";
import {
  ALERT_CONDITION_TARGET_TYPE,
  isChecksumAddress,
  validateAlertParams,
  validateAlertTarget,
  type AlertConditionKey,
} from "@/lib/alerts-shared/schemas";
import type { AlertNotificationDto, AlertRuleDto } from "@/lib/alerts-shared/types";
import { clearChatSession, readChatSession } from "@/lib/chat/session-client";
import { shortenAddress, shortenHash } from "@/lib/explorer/format";
import {
  explorerAddressUrl,
  explorerTokenUrl,
  explorerTxUrl,
} from "@/lib/explorer/links";
import { EM_DASH, formatTimeAgo } from "@/lib/format";
import { ensureWalletSession, isSessionRejected } from "@/lib/social/client";
import { useWallet } from "@/lib/wallet/context";

/* ── Vocabulary ──────────────────────────────────────────────────────── */

const CONDITION_OPTIONS: { id: AlertConditionKey; label: string }[] = [
  { id: "WALLET_ANY_TX", label: "Wallet activity" },
  { id: "TOKEN_WHALE_TRADE", label: "Whale trade" },
  { id: "TOKEN_PRICE_CROSS", label: "Price cross" },
];

const INBOX_PAGE_SIZE = 25;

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
    <div
      role="group"
      aria-label={ariaLabel}
      className="inline-flex items-center rounded border border-border p-0.5"
    >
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
 * Two-stage armed destructive button (Component grammar, Obsidian graft):
 * rest = outlined destructive; first click arms (solid fill, "Confirm — 3s",
 * 1px countdown line); an unclicked 3s reverts. Deleting a rule is the only
 * irreversible act on this page.
 */
function TwoStageDestructiveButton({
  label,
  armedLabel = "Confirm — 3s",
  disabled = false,
  onConfirm,
}: {
  label: string;
  armedLabel?: string;
  disabled?: boolean;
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
      disabled={disabled}
      onClick={onClick}
      onBlur={armed ? disarm : undefined}
      className={`relative h-7 overflow-hidden rounded px-2.5 text-[11px] font-semibold transition-colors duration-150 active:translate-y-px focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-40 ${
        armed
          ? "bg-destructive text-white"
          : "border border-destructive/40 text-destructive hover:bg-destructive/10"
      }`}
    >
      {armed ? armedLabel : label}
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

/** Outline button — the one button shape docs/AURORA.md sanctions. */
function OutlineButton({
  children,
  onClick,
  type = "button",
  disabled = false,
  className = "",
}: {
  children: ReactNode;
  onClick?: () => void;
  type?: "button" | "submit";
  disabled?: boolean;
  className?: string;
}) {
  return (
    <button
      type={type}
      onClick={onClick}
      disabled={disabled}
      className={`h-8 rounded border border-btn/50 bg-transparent px-3 text-[12px] font-semibold text-btn-ink transition-colors duration-150 hover:border-primary hover:bg-primary/10 hover:text-primary active:translate-y-px disabled:pointer-events-none disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-2 focus-visible:ring-offset-background ${className}`}
    >
      {children}
    </button>
  );
}

/** The bowl — brand mark restricted to absence (docs/AURORA.md → EMPTY STATES). */
function BowlEmptyState({ headline, body }: { headline: string; body: string }) {
  return (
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
        {headline}
      </p>
      <p className="max-w-sm text-[12px] text-muted-foreground">{body}</p>
    </div>
  );
}

/** 11px mono, the page's only voice for refusals and validation. */
function InlineNote({ tone = "muted", children }: { tone?: "muted" | "error"; children: ReactNode }) {
  return (
    <p
      className={`font-mono text-[11px] leading-snug ${
        tone === "error" ? "text-destructive" : "text-muted-foreground"
      }`}
    >
      {children}
    </p>
  );
}

/** Small mono deep link — explorer routes only (lib/explorer/links). */
function DeepLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <Link
      href={href}
      className="num rounded text-[10px] text-muted-foreground underline-offset-2 transition-colors hover:text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
    >
      {children}
    </Link>
  );
}

/* ── Inbox ───────────────────────────────────────────────────────────── */

function NotificationLinks({ payload }: { payload: Record<string, unknown> }) {
  const txHash = strParam(payload, "txHash");
  const wallet = strParam(payload, "wallet");
  const token = strParam(payload, "token");
  const pair = strParam(payload, "pair");

  const links: ReactNode[] = [];
  if (txHash) links.push(<DeepLink key="tx" href={explorerTxUrl(txHash)}>tx {shortenHash(txHash)}</DeepLink>);
  if (wallet) {
    links.push(
      <DeepLink key="wallet" href={explorerAddressUrl(wallet)}>
        wallet {shortenAddress(wallet)}
      </DeepLink>,
    );
  }
  if (token) {
    links.push(
      <DeepLink key="token" href={explorerTokenUrl(token)}>
        token {shortenAddress(token)}
      </DeepLink>,
    );
  }
  if (pair) {
    links.push(
      <DeepLink key="pair" href={`/pair/${pair}`}>
        pair {shortenAddress(pair)}
      </DeepLink>,
    );
  }
  if (links.length === 0) return null;

  return <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">{links}</div>;
}

function NotificationRow({
  notification,
  busy,
  onMarkRead,
}: {
  notification: AlertNotificationDto;
  busy: boolean;
  onMarkRead: (id: number) => void;
}) {
  const unread = !notification.read;
  const firedMs = notification.firedAt * 1000;
  const dropped = numParam(notification.payload ?? {}, "rateLimitDropped");

  return (
    <li
      className={`flex items-start gap-3 border-b border-border/60 px-3 py-2.5 last:border-b-0 ${
        unread ? "heat-edge-primary bg-primary/[0.06]" : ""
      }`}
    >
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <span
            className={`text-[13px] ${
              unread ? "font-semibold text-foreground" : "font-medium text-muted-foreground"
            }`}
          >
            {conditionLabel(notification.condition)}
          </span>
          <span className="num text-[10px] text-muted-foreground/70">
            block {notification.blockNumber}
          </span>
        </div>
        <p className="num mt-0.5 text-[12px] text-foreground/90">
          {describeNotification(notification)}
        </p>
        {dropped != null && dropped > 0 ? (
          <InlineNote>
            {dropped} more fire{dropped === 1 ? "" : "s"} were dropped by the per-wallet rate cap
            before this one.
          </InlineNote>
        ) : null}
        <NotificationLinks payload={notification.payload ?? {}} />
      </div>
      <div className="flex shrink-0 flex-col items-end gap-1">
        <span
          className="num text-[10px] text-muted-foreground/70"
          title={new Date(firedMs).toLocaleString()}
        >
          {formatTimeAgo(firedMs, { suffix: false })}
        </span>
        {unread ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => onMarkRead(notification.id)}
            className="rounded px-1 font-mono text-[10px] text-muted-foreground transition-colors hover:text-primary disabled:pointer-events-none disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            mark read
          </button>
        ) : null}
      </div>
    </li>
  );
}

function InboxTab({
  owner,
  sessionToken,
  onSessionRejected,
}: {
  owner: string;
  sessionToken: string;
  onSessionRejected: () => void;
}) {
  const [items, setItems] = useState<AlertNotificationDto[]>([]);
  const [cursor, setCursor] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleError = useCallback(
    (err: unknown, fallback: string) => {
      if (isSessionRejected(err)) {
        onSessionRejected();
        return;
      }
      setError(err instanceof Error ? err.message : fallback);
    },
    [onSessionRejected],
  );

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    setLoading(true);
    fetchAlertInbox(sessionToken, { limit: INBOX_PAGE_SIZE, signal: controller.signal })
      .then((page) => {
        if (cancelled) return;
        setItems(page.notifications);
        setCursor(page.nextCursor);
        setError(null);
      })
      .catch((err) => {
        if (cancelled || controller.signal.aborted) return;
        handleError(err, "Failed to load the inbox");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [sessionToken, handleError]);

  const loadMore = useCallback(async () => {
    if (cursor == null || loadingMore) return;
    setLoadingMore(true);
    try {
      const page = await fetchAlertInbox(sessionToken, { limit: INBOX_PAGE_SIZE, cursor });
      setItems((prev) => [...prev, ...page.notifications]);
      setCursor(page.nextCursor);
      setError(null);
    } catch (err) {
      handleError(err, "Failed to load more");
    } finally {
      setLoadingMore(false);
    }
  }, [cursor, loadingMore, sessionToken, handleError]);

  const markOne = useCallback(
    async (id: number) => {
      setBusy(true);
      try {
        await markAlertsRead(sessionToken, { ids: [id] });
        setItems((prev) => prev.map((n) => (n.id === id ? { ...n, read: true } : n)));
        refreshAlertsUnread();
        setError(null);
      } catch (err) {
        handleError(err, "Failed to mark that read");
      } finally {
        setBusy(false);
      }
    },
    [sessionToken, handleError],
  );

  const markAll = useCallback(async () => {
    setBusy(true);
    try {
      await markAlertsRead(sessionToken, { all: true });
      setItems((prev) => prev.map((n) => (n.read ? n : { ...n, read: true })));
      refreshAlertsUnread();
      setError(null);
    } catch (err) {
      handleError(err, "Failed to mark everything read");
    } finally {
      setBusy(false);
    }
  }, [sessionToken, handleError]);

  // The SERVER's unread count, not this page's slice of it: "mark all read"
  // acts on the whole inbox, so gating it on the loaded page would let the
  // header claim "all read" while older pages stay unread — and disagree with
  // the bell, which reads this same number, on the same screen.
  const unreadTotal = useAlertsUnread(owner);

  return (
    <section className="rounded-lg border border-border bg-card">
      <div className="flex h-9 items-center justify-between border-b border-border px-3">
        <h2 className="terminal-title">Inbox</h2>
        <div className="flex items-center gap-3">
          <span className="num text-[10px] text-muted-foreground">
            {unreadTotal > 0 ? `${unreadTotal} unread` : "all read"}
          </span>
          <button
            type="button"
            disabled={busy || unreadTotal === 0}
            onClick={() => void markAll()}
            className="flex h-8 items-center rounded px-2 text-[12px] text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground disabled:pointer-events-none disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-2 focus-visible:ring-offset-background"
          >
            Mark all read
          </button>
        </div>
      </div>

      {error ? (
        <div className="border-b border-border px-3 py-2">
          <InlineNote tone="error">{error}</InlineNote>
        </div>
      ) : null}

      {loading ? (
        <p className="px-3 py-4 font-mono text-[11px] text-muted-foreground">Loading inbox…</p>
      ) : items.length === 0 ? (
        <BowlEmptyState
          headline="Nothing roosting here yet"
          body="Fired alerts land here. Arm a rule in My Alerts — a wallet you want to watch, a whale-size trade, or a price level — and the evaluator files each hit into this list."
        />
      ) : (
        <>
          <ul>
            {items.map((notification) => (
              <NotificationRow
                key={notification.id}
                notification={notification}
                busy={busy}
                onMarkRead={(id) => void markOne(id)}
              />
            ))}
          </ul>
          <div className="flex items-center justify-center border-t border-border px-3 py-2">
            {cursor == null ? (
              <InlineNote>End of the inbox.</InlineNote>
            ) : (
              <OutlineButton disabled={loadingMore} onClick={() => void loadMore()}>
                {loadingMore ? "Loading…" : "Load older"}
              </OutlineButton>
            )}
          </div>
        </>
      )}
    </section>
  );
}

/* ── Create form ─────────────────────────────────────────────────────── */

type SideOption = "buy" | "sell" | "both";
type DirectionOption = "above" | "below";

const SIDE_OPTIONS: { id: SideOption; label: string }[] = [
  { id: "both", label: "Both" },
  { id: "buy", label: "Buys" },
  { id: "sell", label: "Sells" },
];

const DIRECTION_OPTIONS: { id: DirectionOption; label: string }[] = [
  { id: "above", label: "Above" },
  { id: "below", label: "Below" },
];

interface CreateFormProps {
  owner: string;
  sessionToken: string;
  count: number | null;
  cap: number | null;
  prefillTarget: string | null;
  prefillRejected: string | null;
  onCreated: () => void;
  onSessionRejected: () => void;
}

function CreateRuleForm({
  owner,
  sessionToken,
  count,
  cap,
  prefillTarget,
  prefillRejected,
  onCreated,
  onSessionRejected,
}: CreateFormProps) {
  const [condition, setCondition] = useState<AlertConditionKey>(
    prefillTarget ? "TOKEN_WHALE_TRADE" : "WALLET_ANY_TX",
  );
  const [target, setTarget] = useState(prefillTarget ?? "");
  const [minUsd, setMinUsd] = useState("10000");
  const [side, setSide] = useState<SideOption>("both");
  const [threshold, setThreshold] = useState("");
  const [direction, setDirection] = useState<DirectionOption>("above");
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const targetType = ALERT_CONDITION_TARGET_TYPE[condition];
  const trimmedTarget = target.trim();

  // Semantic validation is the SAME registry the BFF and backend run, so what
  // this form accepts is exactly what the server accepts.
  const targetCheck = useMemo(
    () => (trimmedTarget === "" ? null : validateAlertTarget(condition, trimmedTarget)),
    [condition, trimmedTarget],
  );

  /** Checksummed display of a valid target — lowercase in, EIP-55 out. */
  const checksummed = useMemo(() => {
    if (!trimmedTarget || !isChecksumAddress(trimmedTarget)) return null;
    try {
      return getAddress(trimmedTarget.toLowerCase() as `0x${string}`);
    } catch {
      return null;
    }
  }, [trimmedTarget]);

  const paramsCheck = useMemo(() => {
    if (condition === "WALLET_ANY_TX") return validateAlertParams(condition, {});
    if (condition === "TOKEN_WHALE_TRADE") {
      const value = Number(minUsd.trim());
      if (minUsd.trim() === "" || !Number.isFinite(value)) {
        return { ok: false as const, error: "min size: enter a number greater than zero" };
      }
      return validateAlertParams(condition, { minUsd: value, side });
    }
    const value = Number(threshold.trim());
    if (threshold.trim() === "" || !Number.isFinite(value)) {
      return { ok: false as const, error: "price level: enter a number greater than zero" };
    }
    return validateAlertParams(condition, { threshold: value, direction });
  }, [condition, minUsd, side, threshold, direction]);

  /**
   * The honest 11px mono reason the submit button is dead. An unknown count
   * (the rules fetch still in flight) blocks submission rather than guessing
   * there is room — the same law that makes the readout an em-dash.
   */
  const blockedReason = useMemo(
    () =>
      createRuleBlockedReason({
        count,
        cap,
        targetType,
        target: trimmedTarget,
        targetCheck,
        paramsCheck,
      }),
    [count, cap, trimmedTarget, targetType, targetCheck, paramsCheck],
  );

  const canSubmit = !blockedReason && !submitting;

  const submit = async () => {
    if (!canSubmit || !targetCheck?.ok || !paramsCheck.ok) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      await createAlertRule(sessionToken, {
        owner,
        condition,
        target: targetCheck.target,
        params: paramsCheck.params,
      });
      setTarget("");
      onCreated();
    } catch (err) {
      if (isSessionRejected(err)) {
        onSessionRejected();
        return;
      }
      // The cap refusal is a sentence the server wrote — render it verbatim.
      setSubmitError(err instanceof AlertsRequestError ? err.message : "Failed to create the rule");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section className="rounded-lg border border-border bg-card">
      <div className="flex h-9 items-center justify-between border-b border-border px-3">
        <h2 className="terminal-title">Create alert</h2>
        <span className="num text-[10px] text-muted-foreground">
          {formatRuleCount(count, cap)}
        </span>
      </div>
      <form
        className="space-y-4 p-3"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div className="space-y-1.5">
          <span className="terminal-title block">Condition</span>
          <Segmented
            value={condition}
            options={CONDITION_OPTIONS}
            onChange={setCondition}
            ariaLabel="Alert condition"
          />
          <InlineNote>
            {condition === "WALLET_ANY_TX"
              ? "Fires on every swap, token transfer and native transfer that touches the watched wallet."
              : condition === "TOKEN_WHALE_TRADE"
                ? "Fires when a single trade in the watched token clears your size floor."
                : "Fires when the watched token's traded price crosses your level — the first observation only arms it, it never fires."}
          </InlineNote>
        </div>

        <div className="space-y-1.5">
          <label htmlFor="alert-target" className="terminal-title block">
            {targetType === "WALLET" ? "Wallet address" : "Token address"}
          </label>
          <input
            id="alert-target"
            type="text"
            value={target}
            onChange={(e) => setTarget(e.target.value)}
            placeholder="0x…"
            autoComplete="off"
            spellCheck={false}
            aria-invalid={targetCheck != null && !targetCheck.ok ? true : undefined}
            className={`num h-9 w-full rounded border bg-input px-3 text-[13px] text-foreground placeholder:text-muted-foreground focus:outline-none ${
              targetCheck != null && !targetCheck.ok
                ? "border-destructive/60 focus:border-destructive/60 focus:ring-1 focus:ring-destructive/30"
                : "border-border focus:border-primary/60 focus:ring-1 focus:ring-primary/30"
            }`}
          />
          {targetCheck != null && !targetCheck.ok ? (
            <InlineNote tone="error">{targetCheck.error}</InlineNote>
          ) : checksummed ? (
            <InlineNote>watching {checksummed}</InlineNote>
          ) : null}
          {prefillRejected ? (
            <InlineNote tone="error">
              {/* Clamped + mono: an arbitrary ?create= value is untrusted text,
                  and sentence-shaped input must never read as our own copy. */}
              The link sent{" "}
              <span className="font-mono">{truncateRejectedTarget(prefillRejected)}</span>, which
              is not an address — paste the{" "}
              {targetType === "WALLET" ? "wallet" : "token"} address you want to watch.
            </InlineNote>
          ) : null}
        </div>

        {condition === "TOKEN_WHALE_TRADE" ? (
          <>
            <div className="space-y-1.5">
              <label htmlFor="alert-min-usd" className="terminal-title block">
                Minimum trade size
              </label>
              <div className="relative">
                <input
                  id="alert-min-usd"
                  type="text"
                  inputMode="decimal"
                  value={minUsd}
                  onChange={(e) => setMinUsd(e.target.value)}
                  placeholder="10000"
                  autoComplete="off"
                  className="num h-9 w-full rounded border border-border bg-input px-3 pr-14 text-[13px] text-foreground placeholder:text-muted-foreground focus:border-primary/60 focus:outline-none focus:ring-1 focus:ring-primary/30"
                />
                <span
                  aria-hidden
                  className="num absolute right-1.5 top-1/2 flex h-6 -translate-y-1/2 items-center rounded border border-border bg-card/60 px-1.5 text-[11px] text-muted-foreground"
                >
                  USD
                </span>
              </div>
            </div>
            <div className="space-y-1.5">
              <span className="terminal-title block">Side</span>
              <Segmented
                value={side}
                options={SIDE_OPTIONS}
                onChange={setSide}
                ariaLabel="Trade side"
              />
            </div>
          </>
        ) : null}

        {condition === "TOKEN_PRICE_CROSS" ? (
          <>
            <div className="space-y-1.5">
              <label htmlFor="alert-threshold" className="terminal-title block">
                Price level
              </label>
              <div className="relative">
                <input
                  id="alert-threshold"
                  type="text"
                  inputMode="decimal"
                  value={threshold}
                  onChange={(e) => setThreshold(e.target.value)}
                  placeholder="0.00"
                  autoComplete="off"
                  className="num h-9 w-full rounded border border-border bg-input px-3 pr-14 text-[13px] text-foreground placeholder:text-muted-foreground focus:border-primary/60 focus:outline-none focus:ring-1 focus:ring-primary/30"
                />
                <span
                  aria-hidden
                  className="num absolute right-1.5 top-1/2 flex h-6 -translate-y-1/2 items-center rounded border border-border bg-card/60 px-1.5 text-[11px] text-muted-foreground"
                >
                  USD
                </span>
              </div>
            </div>
            <div className="space-y-1.5">
              <span className="terminal-title block">Direction</span>
              <Segmented
                value={direction}
                options={DIRECTION_OPTIONS}
                onChange={setDirection}
                ariaLabel="Cross direction"
              />
            </div>
          </>
        ) : null}

        {submitError ? <InlineNote tone="error">{submitError}</InlineNote> : null}

        <div className="space-y-1.5">
          <OutlineButton type="submit" disabled={!canSubmit} className="h-9 w-full text-[13px]">
            {submitting ? "Creating…" : "Create alert"}
          </OutlineButton>
          {blockedReason ? <InlineNote>{blockedReason}</InlineNote> : null}
        </div>
      </form>
    </section>
  );
}

/* ── Rules ───────────────────────────────────────────────────────────── */

function RuleRow({
  rule,
  busy,
  onToggle,
  onDelete,
}: {
  rule: AlertRuleDto;
  busy: boolean;
  onToggle: (rule: AlertRuleDto) => void;
  onDelete: (rule: AlertRuleDto) => void;
}) {
  const lastFiredMs = rule.lastFiredAt == null ? null : rule.lastFiredAt * 1000;
  const targetType = ALERT_CONDITION_TARGET_TYPE[rule.condition as AlertConditionKey];
  const targetHref =
    rule.target === ""
      ? null
      : targetType === "WALLET"
        ? explorerAddressUrl(rule.target)
        : explorerTokenUrl(rule.target);

  return (
    <li
      className={`flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-border/60 px-3 py-2.5 last:border-b-0 ${
        rule.enabled ? "" : "opacity-60"
      }`}
    >
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <span className="text-[13px] font-semibold text-foreground">
            {conditionLabel(rule.condition)}
          </span>
          {targetHref ? (
            <DeepLink href={targetHref}>{shortenAddress(rule.target)}</DeepLink>
          ) : (
            <span className="num text-[10px] text-muted-foreground/70">{EM_DASH}</span>
          )}
          {rule.enabled ? null : (
            <span className="num rounded border border-border bg-muted/40 px-1 py-px text-[9px] text-muted-foreground">
              paused
            </span>
          )}
          {rule.oneShot ? (
            <span className="num rounded border border-border bg-muted/40 px-1 py-px text-[9px] text-muted-foreground">
              one-shot
            </span>
          ) : null}
        </div>
        <p className="num mt-0.5 text-[11px] text-muted-foreground">{describeRule(rule)}</p>
      </div>

      <div className="num flex shrink-0 items-center gap-3 text-[10px] text-muted-foreground/80">
        <span title="Times this rule has fired">
          {rule.fireCount} fire{rule.fireCount === 1 ? "" : "s"}
        </span>
        <span title={lastFiredMs == null ? "Never fired" : new Date(lastFiredMs).toLocaleString()}>
          {lastFiredMs == null ? EM_DASH : formatTimeAgo(lastFiredMs, { suffix: false })}
        </span>
      </div>

      <div className="flex shrink-0 items-center gap-2">
        <button
          type="button"
          role="switch"
          aria-checked={rule.enabled}
          aria-label={rule.enabled ? "Pause this alert" : "Resume this alert"}
          disabled={busy}
          onClick={() => onToggle(rule)}
          className={`h-7 rounded border px-2.5 text-[11px] font-medium transition-colors duration-150 disabled:pointer-events-none disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
            rule.enabled
              ? "border-border text-muted-foreground hover:border-foreground/25 hover:text-foreground"
              : "border-btn/50 text-btn-ink hover:border-primary hover:bg-primary/10 hover:text-primary"
          }`}
        >
          {rule.enabled ? "Pause" : "Resume"}
        </button>
        <TwoStageDestructiveButton
          label="Delete"
          disabled={busy}
          onConfirm={() => onDelete(rule)}
        />
      </div>
    </li>
  );
}

function RulesTab({
  owner,
  sessionToken,
  prefillTarget,
  prefillRejected,
  onSessionRejected,
}: {
  owner: string;
  sessionToken: string;
  prefillTarget: string | null;
  prefillRejected: string | null;
  onSessionRejected: () => void;
}) {
  const [rules, setRules] = useState<AlertRuleDto[]>([]);
  const [cap, setCap] = useState<number | null>(null);
  const [count, setCount] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const handleError = useCallback(
    (err: unknown, fallback: string) => {
      if (isSessionRejected(err)) {
        onSessionRejected();
        return;
      }
      setError(err instanceof Error ? err.message : fallback);
    },
    [onSessionRejected],
  );

  const applyList = useCallback((data: { rules: AlertRuleDto[]; count: number; cap: number }) => {
    setRules(data.rules);
    setCount(data.count);
    setCap(data.cap);
  }, []);

  const refresh = useCallback(async () => {
    try {
      applyList(await fetchAlertRules(sessionToken));
      setError(null);
    } catch (err) {
      handleError(err, "Failed to load your alerts");
    }
  }, [sessionToken, applyList, handleError]);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    setLoading(true);
    fetchAlertRules(sessionToken, controller.signal)
      .then((data) => {
        if (cancelled) return;
        applyList(data);
        setError(null);
      })
      .catch((err) => {
        if (cancelled || controller.signal.aborted) return;
        handleError(err, "Failed to load your alerts");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [sessionToken, applyList, handleError]);

  const toggle = useCallback(
    async (rule: AlertRuleDto) => {
      setBusy(true);
      setNotice(null);
      try {
        const { rule: updated } = await patchAlertRule(sessionToken, rule.id, {
          owner,
          enabled: !rule.enabled,
        });
        setRules((prev) => prev.map((r) => (r.id === updated.id ? updated : r)));
        setError(null);
      } catch (err) {
        if (err instanceof AlertsRequestError && err.status === 404) {
          // 404 is also what a foreign id answers — treat it as "gone" and
          // re-read rather than implying an ownership problem.
          setNotice("That alert is gone — the list has been refreshed.");
          await refresh();
        } else {
          handleError(err, "Failed to update that alert");
        }
      } finally {
        setBusy(false);
      }
    },
    [owner, sessionToken, refresh, handleError],
  );

  const remove = useCallback(
    async (rule: AlertRuleDto) => {
      setBusy(true);
      setNotice(null);
      try {
        await deleteAlertRule(sessionToken, rule.id);
        await refresh();
        setError(null);
      } catch (err) {
        if (err instanceof AlertsRequestError && err.status === 404) {
          setNotice("That alert was already gone — the list has been refreshed.");
          await refresh();
        } else {
          handleError(err, "Failed to delete that alert");
        }
      } finally {
        setBusy(false);
      }
    },
    [sessionToken, refresh, handleError],
  );

  return (
    <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,360px)_minmax(0,1fr)]">
      <CreateRuleForm
        owner={owner}
        sessionToken={sessionToken}
        count={count}
        cap={cap}
        prefillTarget={prefillTarget}
        prefillRejected={prefillRejected}
        onCreated={() => void refresh()}
        onSessionRejected={onSessionRejected}
      />

      <section className="min-w-0 rounded-lg border border-border bg-card">
        <div className="flex h-9 items-center justify-between border-b border-border px-3">
          <h2 className="terminal-title">My alerts</h2>
          <span className="num text-[10px] text-muted-foreground" title="Rules per wallet">
            {formatRuleCount(count, cap)}
          </span>
        </div>

        {error ? (
          <div className="border-b border-border px-3 py-2">
            <InlineNote tone="error">{error}</InlineNote>
          </div>
        ) : null}
        {notice ? (
          <div className="border-b border-border px-3 py-2">
            <InlineNote>{notice}</InlineNote>
          </div>
        ) : null}

        {loading ? (
          <p className="px-3 py-4 font-mono text-[11px] text-muted-foreground">Loading alerts…</p>
        ) : rules.length === 0 ? (
          <p className="px-3 py-6 text-[12px] text-muted-foreground">
            No alerts armed yet. Pick a condition on the left, paste the address to watch, and
            create one — up to {cap} per wallet.
          </p>
        ) : (
          <ul>
            {rules.map((rule) => (
              <RuleRow
                key={rule.id}
                rule={rule}
                busy={busy}
                onToggle={(r) => void toggle(r)}
                onDelete={(r) => void remove(r)}
              />
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

/* ── Page body ───────────────────────────────────────────────────────── */

type TabId = "inbox" | "rules";

export function AlertsCenterClient() {
  const { address, isConnected, isConnecting, signMessage } = useWallet();
  const searchParams = useSearchParams();
  const createParam = searchParams.get("create");

  const [walletModalOpen, setWalletModalOpen] = useState(false);
  const [sessionToken, setSessionToken] = useState<string | null>(null);
  const [authorizing, setAuthorizing] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  // ?create=<address> from the pair masthead: prefill when it is an address,
  // say so plainly when it is not. Alerts watch tokens and wallets, so a
  // symbol-triple pool name (the v1 link shape) cannot be honoured.
  const prefillTarget = createParam && isChecksumAddress(createParam) ? createParam : null;
  const prefillRejected = createParam && !prefillTarget ? createParam : null;
  const [tab, setTab] = useState<TabId>(createParam ? "rules" : "inbox");

  // A stored session is read, never minted, on mount — signatures cost a modal.
  useEffect(() => {
    if (!address) {
      setSessionToken(null);
      return;
    }
    setSessionToken(readChatSession(address)?.token ?? null);
  }, [address]);

  const authorize = useCallback(async () => {
    if (!address) return;
    setAuthorizing(true);
    setAuthError(null);
    try {
      setSessionToken(await ensureWalletSession(address, signMessage));
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : "Failed to authorize");
    } finally {
      setAuthorizing(false);
    }
  }, [address, signMessage]);

  const onSessionRejected = useCallback(() => {
    if (address) clearChatSession(address);
    setSessionToken(null);
    setAuthError("Wallet authorization expired. Authorize again to continue.");
  }, [address]);

  if (!isConnected || !address) {
    return (
      <>
        <div className="flex flex-col items-center gap-3 rounded-lg border border-border bg-card px-6 py-16 text-center">
          <h2 className="text-[16px] font-semibold text-foreground">Connect your wallet</h2>
          <p className="mx-auto max-w-sm text-[12px] leading-relaxed text-muted-foreground">
            Alerts are armed by a wallet and delivered to that wallet&apos;s inbox. Connect to see
            yours — there is nothing to show until then.
          </p>
          <OutlineButton
            disabled={isConnecting}
            onClick={() => setWalletModalOpen(true)}
            className="mt-1 h-9 px-4 text-[13px]"
          >
            {isConnecting ? "Connecting…" : "Connect wallet"}
          </OutlineButton>
        </div>
        <WalletConnectModal open={walletModalOpen} onClose={() => setWalletModalOpen(false)} />
      </>
    );
  }

  if (!sessionToken) {
    return (
      <div className="flex flex-col items-center gap-3 rounded-lg border border-border bg-card px-6 py-16 text-center">
        <h2 className="text-[16px] font-semibold text-foreground">Authorize this wallet</h2>
        <p className="mx-auto max-w-sm text-[12px] leading-relaxed text-muted-foreground">
          Your alert rules and inbox are private to your wallet. Authorize once with an off-chain
          signature (not a transaction) to unlock them for 24h.
        </p>
        {authError ? <InlineNote tone="error">{authError}</InlineNote> : null}
        <OutlineButton
          disabled={authorizing}
          onClick={() => void authorize()}
          className="mt-1 h-9 px-4 text-[13px]"
        >
          {authorizing ? "Authorizing…" : "Authorize"}
        </OutlineButton>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Page-level tabs — active = 2px bottom bar in primary; snap, no slide. */}
      <div className="border-b border-border">
        <div className="flex items-center" role="tablist" aria-label="Alerts">
          {(
            [
              { id: "inbox", label: "Inbox" },
              { id: "rules", label: "My alerts" },
            ] as const
          ).map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={tab === t.id}
              onClick={() => setTab(t.id)}
              className={`relative h-9 px-3 text-[13px] font-semibold transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
                tab === t.id ? "text-foreground" : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {t.label}
              {tab === t.id ? (
                <span aria-hidden className="absolute inset-x-0 bottom-0 h-0.5 bg-primary" />
              ) : null}
            </button>
          ))}
        </div>
      </div>

      {tab === "inbox" ? (
        <InboxTab
          owner={address}
          sessionToken={sessionToken}
          onSessionRejected={onSessionRejected}
        />
      ) : (
        <RulesTab
          owner={address}
          sessionToken={sessionToken}
          prefillTarget={prefillTarget}
          prefillRejected={prefillRejected}
          onSessionRejected={onSessionRejected}
        />
      )}
    </div>
  );
}
