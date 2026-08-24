"use client";

/**
 * Alerts Center — /notifications, the v1 book over the SERVER engine
 * (docs/nest-alerts-architecture.md; docs/AURORA.md → "New features" P1).
 *
 * Left: the create form — pair picker riding the SHARED pools cache
 * (usePoolsData; the same rollup the backend evaluator compares against, so
 * what you can pick is exactly what can fire), grammar segmented controls for
 * kind, side and repeat, a mono threshold input with unit chip, validation as
 * an 11px mono message (never a toast).
 *
 * Right: the live book — Active (the wallet's rules, each with its current
 * observed value and per-rule mute/delete) and Fired (the server inbox: fired-at
 * stamp + observed value; opening this page marks it read, which zeroes the
 * header bell).
 *
 * Evaluation happens on the backend, so alerts fire with the browser closed —
 * this page only reads and writes rules. Identity is asked for at the MOMENT OF
 * VALUE: the picker and form render for everyone, and the wallet connect +
 * single signature happen inside the Create click that needs them. There is no
 * gate on this page.
 *
 * Two consequences of the server owning the book, both visible here:
 *   - clearing a fired row is a real DELETE, because a spent one-shot rule still
 *     counts against the 30-per-wallet cap until its fired row goes (§7). The
 *     row's trash and "Clear history" delete the rule with the notification and
 *     the cap counter is refetched when the server says a rule went with it;
 *   - a row's name is the label the SERVER stored at creation, so it survives
 *     this browser's pools cache rotating and reads the same on another device.
 *     The cache is a fallback, a shortened address the last resort.
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { WalletConnectModal } from "@/components/wallet/WalletConnectModal";
import { PeopleShelf } from "@/components/alerts/PeopleShelf";
import {
  AlertsRequestError,
  clearAlertInbox,
  deleteAlertNotification,
  deleteAlertRule,
  fetchAlertInbox,
  fetchAlertRules,
  markAlertsRead,
  patchAlertRule,
  readAlertsSessionToken,
  withAlertsSession,
} from "@/lib/alerts/client";
import {
  alertValueText,
  currentValueText,
  describeAlertCondition,
  isEventAlertKind,
  toFiredView,
  toRuleView,
  type AlertRuleView,
  type FiredAlertView,
} from "@/lib/alerts/display";
import { refreshAlertsUnread, subscribeAlertsFired } from "@/lib/alerts/unread";
import type {
  AlertNotificationDto,
  AlertRuleDto,
  AlertRulesResponse,
} from "@/lib/alerts-shared/types";
import { clearChatSession } from "@/lib/chat/session-client";
import { usePoolsData } from "@/lib/hooks/usePoolsData";
import { shortenAddress } from "@/lib/explorer/format";
import { EM_DASH, formatTimeAgo } from "@/lib/format";
import { useWallet } from "@/lib/wallet/context";
import {
  CreateAlertForm,
  createErrorText,
  toPickerPairs,
  type PickerPair,
} from "@/components/alerts/CreateAlertForm";

/** One inbox page is plenty for a book capped at 30 rules per wallet. */
const INBOX_PAGE_SIZE = 50;

/* ── Grammar atoms ───────────────────────────────────────────────────── */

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
  disabled = false,
  onClick,
  children,
}: {
  title: string;
  pressed?: boolean;
  destructive?: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
      className={`flex h-8 w-8 items-center justify-center rounded transition-colors duration-150 disabled:pointer-events-none disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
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


/* ── Lists ───────────────────────────────────────────────────────────── */

/**
 * Mono chip for a pair this BROWSER cannot price right now — it is outside the
 * cached top-100 feed the "now …" reading comes from. It says nothing about the
 * alert: the server evaluates against its own rollup and this rule is being
 * watched exactly as hard as every other. The chip exists only to explain a
 * missing number.
 */
function NoLivePriceChip() {
  return (
    <span
      className="num rounded border border-border bg-muted/40 px-1 py-px text-[9px] text-muted-foreground"
      title="This pair is outside the market feed this page caches, so there is no live value to show here. The alert still runs on the server."
    >
      no live price
    </span>
  );
}

/**
 * What the row calls its target. The SERVER's label first — it was captured
 * from the picker and survives this browser's cache and this device; then the
 * cache (which can render the pair in two tones); then a shortened address.
 * Never an invented name.
 */
function PairName({
  label,
  pair,
  target,
}: {
  label: string | null;
  pair: PickerPair | null;
  target: string | null;
}) {
  if (label) {
    return <span className="truncate text-[13px] font-semibold text-foreground">{label}</span>;
  }
  if (pair) {
    return (
      <span className="truncate text-[13px] font-semibold text-foreground">
        {pair.baseSymbol}
        <span className="text-muted-foreground/60"> / {pair.quoteSymbol}</span>
      </span>
    );
  }
  return (
    <span className="num truncate text-[12px] font-semibold text-foreground">
      {target ? shortenAddress(target, 6) : EM_DASH}
    </span>
  );
}

function ActiveAlertRow({
  alert,
  pair,
  busy,
  onToggleMute,
  onDelete,
}: {
  alert: AlertRuleView;
  pair: PickerPair | null;
  busy: boolean;
  onToggleMute: (alert: AlertRuleView) => void;
  onDelete: (alert: AlertRuleView) => void;
}) {
  const currentValue = currentValueText(alert, pair?.metrics ?? null);

  return (
    <li
      className={`flex items-center gap-2 border-b border-border/60 px-3 py-2 last:border-b-0 ${
        alert.muted ? "opacity-60" : ""
      }`}
    >
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <PairName label={alert.label} pair={pair} target={alert.target} />
          {/* The chip means "this browser can't price the row" — launch rules
              have no price to show, so its absence is honest, not a gap. */}
          {!pair && !isEventAlertKind(alert.kind) ? <NoLivePriceChip /> : null}
          {alert.muted ? (
            <span className="num rounded border border-border bg-muted/40 px-1 py-px text-[9px] text-muted-foreground">
              muted
            </span>
          ) : null}
          {!alert.oneShot ? (
            <span
              className="num rounded border border-border bg-muted/40 px-1 py-px text-[9px] text-muted-foreground"
              title="Stays armed after firing — it can fire again."
            >
              repeating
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
          disabled={busy}
          onClick={() => onToggleMute(alert)}
        >
          {alert.muted ? BellOffIcon : BellIcon}
        </RowIconButton>
        <RowIconButton
          title="Delete alert"
          destructive
          disabled={busy}
          onClick={() => onDelete(alert)}
        >
          {TrashIcon}
        </RowIconButton>
      </div>
    </li>
  );
}

function FiredAlertRow({
  alert,
  pair,
  busy,
  onDelete,
}: {
  alert: FiredAlertView;
  pair: PickerPair | null;
  busy: boolean;
  onDelete: (alert: FiredAlertView) => void;
}) {
  return (
    <li className="flex items-center gap-2 border-b border-border/60 px-3 py-2 last:border-b-0">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <PairName label={alert.label} pair={pair} target={alert.target} />
          <span className="font-mono text-[9px] uppercase tracking-widest text-primary">
            Fired
          </span>
        </div>
        <p className="num mt-0.5 text-[11px] text-muted-foreground">
          {describeAlertCondition(alert)}
          {alert.kind != null && alert.value != null ? (
            <span className="text-muted-foreground/70">
              {" "}
              · at {alertValueText(alert.kind, alert.value)}
            </span>
          ) : null}
        </p>
      </div>
      {/* Where the row leads. A fired alert that names a coin but hands over
          no address makes the reader go find it themselves — which is the job
          the alert existed to do. Wallet trades get the ticket pre-focused on
          the same side (the follow-the-trader one-tap loop); launches get the
          chart and the deployer; token alerts get the chart. */}
      {alert.cta.map((cta) => (
        <Link
          key={cta.href}
          href={cta.href}
          className="num shrink-0 rounded border border-primary/40 bg-primary/[0.08] px-2 py-0.5 text-[10px] font-semibold text-primary transition-colors hover:border-primary hover:bg-primary/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          {cta.label}
        </Link>
      ))}
      <span
        className="num shrink-0 text-[10px] text-muted-foreground/70"
        title={new Date(alert.firedAt).toLocaleString()}
      >
        {formatTimeAgo(alert.firedAt, { suffix: false })}
      </span>
      <div className="flex shrink-0 items-center">
        {/* A real delete: the notification AND, when it belonged to a spent
            one-shot, the rule still holding a slot under the cap. */}
        <RowIconButton
          title="Delete from history"
          destructive
          disabled={busy}
          onClick={() => onDelete(alert)}
        >
          {TrashIcon}
        </RowIconButton>
      </div>
    </li>
  );
}

/* ── Page body ───────────────────────────────────────────────────────── */

export function AlertsCenterClient() {
  const searchParams = useSearchParams();
  const prefillPoolName = searchParams.get("create");
  const { address, signMessage } = useWallet();
  const { pools, loading: poolsLoading, error: poolsError } = usePoolsData(100);

  const [walletModalOpen, setWalletModalOpen] = useState(false);
  const [connectCancelledAt, setConnectCancelledAt] = useState(0);
  const [sessionToken, setSessionToken] = useState<string | null>(null);
  /**
   * Has the stored session actually been LOOKED FOR yet? `sessionToken` starts
   * null for the authorized and the unauthorized alike — it can only be read
   * from localStorage in an effect — so without this flag a returning wallet
   * gets one painted frame of the "connect, then sign" copy that does not apply
   * to it. Nothing that asserts a session state may render until this is true.
   */
  const [sessionChecked, setSessionChecked] = useState(false);
  const [rules, setRules] = useState<AlertRuleDto[]>([]);
  /**
   * The SERVER's tally of this wallet's rules against the owner cap. `count`
   * counts every rule — spent one-shots and muted ones included — which is what
   * the 409 refusal is measured against, and exactly what the filtered Active
   * list below cannot show. Null until the numbers land: an em-dash, never a
   * guess.
   */
  const [ruleTally, setRuleTally] = useState<{ count: number; cap: number } | null>(null);
  const [notifications, setNotifications] = useState<AlertNotificationDto[]>([]);
  /**
   * The inbox GET answered with a next cursor: what is on screen is the newest
   * page, not the whole history. The count chip says so rather than passing a
   * page size off as a total.
   */
  const [inboxHasMore, setInboxHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [bookError, setBookError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** Bumped to re-read the book: a retry, or an alert that just fired. */
  const [reloadAt, setReloadAt] = useState(0);
  /** Mirrors sessionToken for callbacks that must not re-bind on every load. */
  const sessionTokenRef = useRef<string | null>(null);
  sessionTokenRef.current = sessionToken;

  // A STORED session only — read, never minted, on mount. Non-null loads the
  // book silently; null still renders the picker and the form. The flag is set
  // in the same pass: until it flips, "no session" is unknown, not a fact.
  useEffect(() => {
    const stored = readAlertsSessionToken(address);
    setSessionToken(stored);
    setSessionChecked(true);
    // A stored token makes the book load inevitable, so enter the loading state
    // with it rather than one commit later: between adopting the token and the
    // fetch effect, `rules` and `notifications` are still empty and an idle book
    // renders the empty-nest BOWL — a claim that this wallet has no alerts,
    // painted before anything has been read.
    if (stored) setLoading(true);
  }, [address]);

  /**
   * The server refused this token (401). Forget it on BOTH sides: leaving it in
   * localStorage leaves the bell's singleton polling a dead token every 20s
   * until the tab closes — a restarted server invalidates every token at once,
   * so this is the ordinary case, not an exotic one.
   */
  const dropSession = useCallback(() => {
    if (address) clearChatSession(address);
    setSessionToken(null);
    setRules([]);
    setRuleTally(null);
    setNotifications([]);
    setInboxHasMore(false);
    refreshAlertsUnread();
  }, [address]);

  const handleError = useCallback(
    (err: unknown, fallback: string) => {
      if (err instanceof AlertsRequestError && err.status === 401) {
        // The stale token is already cleared — the next click mints cleanly.
        dropSession();
        setBookError(err.message);
        return;
      }
      setBookError(err instanceof Error ? err.message : fallback);
    },
    [dropSession]
  );

  /** Adopt a rules response: the list AND the server's own cap tally. */
  const applyRules = useCallback((data: AlertRulesResponse) => {
    setRules(data.rules);
    setRuleTally({ count: data.count, cap: data.cap });
  }, []);

  /**
   * One rule has left the table (deleted here, or found already gone). Drop it
   * from the list AND from the tally: a chip still reading 30/30 after the
   * delete that freed a slot is the same illegible refusal, one step later.
   */
  const forgetRule = useCallback((id: number) => {
    setRules((prev) => prev.filter((r) => r.id !== id));
    setRuleTally((tally) =>
      tally ? { ...tally, count: Math.max(0, tally.count - 1) } : tally,
    );
  }, []);

  // The book: rules + inbox, in one pass per session token. Being here IS
  // reading the inbox, so anything unread is marked read and the bell zeroed.
  useEffect(() => {
    if (!sessionToken) {
      setRules([]);
      setRuleTally(null);
      setNotifications([]);
      setInboxHasMore(false);
      setLoading(false);
      return;
    }
    let cancelled = false;
    const controller = new AbortController();
    setLoading(true);
    Promise.all([
      fetchAlertRules(sessionToken, controller.signal),
      fetchAlertInbox(sessionToken, { limit: INBOX_PAGE_SIZE, signal: controller.signal }),
    ])
      .then(([ruleData, inbox]) => {
        if (cancelled) return;
        applyRules(ruleData);
        setNotifications(inbox.notifications);
        setInboxHasMore(inbox.nextCursor != null);
        setBookError(null);
        // Mark read the EXACT rows this page just rendered, never `all`. A fire
        // that lands between the GET above and this POST is not on screen; a
        // blanket mark-read would stamp it read anyway, and it would then be
        // invisible until a manual reload — with the bell never rising, so no
        // toast either. Naming the ids leaves it unread, which is what makes it
        // arrive.
        const unreadIds = inbox.notifications.filter((n) => !n.read).map((n) => n.id);
        if (unreadIds.length === 0) return;
        markAlertsRead(sessionToken, { ids: unreadIds })
          .then(() => {
            if (cancelled) return;
            const stamped = new Set(unreadIds);
            setNotifications((prev) =>
              prev.map((n) => (n.read || !stamped.has(n.id) ? n : { ...n, read: true })),
            );
            refreshAlertsUnread();
          })
          .catch(() => {
            /* the list is right even when the read stamp missed */
          });
      })
      .catch((err) => {
        if (cancelled || controller.signal.aborted) return;
        handleError(err, "Couldn't load your alerts.");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [applyRules, sessionToken, reloadAt, handleError]);

  // Something fired while this page was open (the bell's singleton saw the
  // unread count rise): re-read the book so the new Fired row appears without a
  // reload — and, since being here IS reading the inbox, marks it read again.
  useEffect(() => {
    if (!sessionToken) return;
    return subscribeAlertsFired(() => setReloadAt(Date.now()));
  }, [sessionToken]);

  /** Run one authorized call, minting a session inside THIS click if needed. */
  const runWithSession = useCallback(
    async <T,>(action: (token: string) => Promise<T>): Promise<T> => {
      if (!address) throw new Error("Connect your wallet first");
      const captured: { token: string | null } = { token: null };
      const result = await withAlertsSession(address, signMessage, (token) => {
        captured.token = token;
        return action(token);
      });
      if (captured.token) setSessionToken(captured.token);
      return result;
    },
    [address, signMessage]
  );

  const handleCreated = useCallback(
    (token: string) => {
      setBookError(null);
      setNotice(null);
      if (token !== sessionTokenRef.current) {
        // First authorization on this page: adopting the token loads the whole
        // book, new rule included.
        setSessionToken(token);
        return;
      }
      // Same session — just re-read the rules; the token is already proven by the
      // create that just succeeded.
      fetchAlertRules(token)
        .then(applyRules)
        .catch(() => {
          /* the rule exists; the list refreshes on the next load */
        });
    },
    [applyRules],
  );

  const toggleMute = useCallback(
    async (alert: AlertRuleView) => {
      if (!address) {
        setWalletModalOpen(true);
        return;
      }
      setBusy(true);
      setNotice(null);
      try {
        const { rule } = await runWithSession((token) =>
          patchAlertRule(token, alert.id, { owner: address, enabled: !alert.enabled })
        );
        setRules((prev) => prev.map((r) => (r.id === rule.id ? rule : r)));
        setBookError(null);
      } catch (err) {
        if (err instanceof AlertsRequestError && err.status === 404) {
          // A foreign id answers 404 too — treat it as gone, never as a
          // permission problem.
          forgetRule(alert.id);
          setNotice("That alert is gone — the list has been refreshed.");
        } else if (createErrorText(err) !== null) {
          handleError(err, "Couldn't update that alert.");
        }
      } finally {
        setBusy(false);
      }
    },
    [address, forgetRule, handleError, runWithSession]
  );

  const removeRule = useCallback(
    async (alert: AlertRuleView) => {
      if (!address) {
        setWalletModalOpen(true);
        return;
      }
      setBusy(true);
      setNotice(null);
      try {
        await runWithSession((token) => deleteAlertRule(token, alert.id));
        forgetRule(alert.id);
        setBookError(null);
      } catch (err) {
        if (err instanceof AlertsRequestError && err.status === 404) {
          forgetRule(alert.id);
          setNotice("That alert was already gone — the list has been refreshed.");
        } else if (createErrorText(err) !== null) {
          handleError(err, "Couldn't delete that alert.");
        }
      } finally {
        setBusy(false);
      }
    },
    [address, forgetRule, handleError, runWithSession]
  );

  const pairs = useMemo(() => toPickerPairs(pools), [pools]);
  const pairIndex = useMemo(() => {
    const map = new Map<string, PickerPair>();
    // A rule's target is the LOWERCASED token address; pool_name is that same
    // address, case unguaranteed.
    for (const pair of pairs) map.set(pair.poolName.toLowerCase(), pair);
    return map;
  }, [pairs]);

  const ruleViews = useMemo(() => rules.map(toRuleView), [rules]);
  /** Spent one-shots live in Fired as their notification, not here. */
  const active = useMemo(() => ruleViews.filter((r) => !r.spent), [ruleViews]);
  const fired = useMemo(
    () => notifications.map(toFiredView).sort((a, b) => b.firedAt - a.firedAt),
    [notifications]
  );

  /** Re-read the rules after the server says a rule went with a fired row. */
  const refetchRules = useCallback(
    (token: string) => {
      fetchAlertRules(token)
        .then(applyRules)
        .catch(() => {
          /* the delete stood; the count refreshes on the next load */
        });
    },
    [applyRules],
  );

  /**
   * Delete ONE fired row — for real, on the server. A one-shot rule that has
   * fired is disabled and invisible but still holds a slot under the 30-rule
   * cap, so the server deletes it along with its notification and tells us it
   * did; that is the only path by which such a rule ever leaves the table.
   */
  const deleteFired = useCallback(
    async (alert: FiredAlertView) => {
      if (!address) {
        setWalletModalOpen(true);
        return;
      }
      setBusy(true);
      setNotice(null);
      try {
        const result = await runWithSession((token) =>
          deleteAlertNotification(token, alert.id).then((res) => ({ res, token }))
        );
        setNotifications((prev) => prev.filter((n) => n.id !== alert.id));
        setBookError(null);
        // The cap counter just changed — the Active list is now one shorter.
        if (result.res.ruleDeleted) refetchRules(result.token);
        refreshAlertsUnread();
      } catch (err) {
        if (err instanceof AlertsRequestError && err.status === 404) {
          setNotifications((prev) => prev.filter((n) => n.id !== alert.id));
          setNotice("That alert was already gone — the list has been refreshed.");
        } else if (createErrorText(err) !== null) {
          handleError(err, "Couldn't delete that fired alert.");
        }
      } finally {
        setBusy(false);
      }
    },
    [address, handleError, refetchRules, runWithSession]
  );

  /**
   * Clear the whole fired history, and with it every spent one-shot rule behind
   * it. Live rules — enabled, or repeating — are untouched, so `deletedRules`
   * is exactly how many slots came back.
   */
  const clearHistory = useCallback(async () => {
    if (!address) {
      setWalletModalOpen(true);
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      const result = await runWithSession((token) =>
        clearAlertInbox(token).then((res) => ({ res, token }))
      );
      setNotifications([]);
      // The server cleared the whole history, not just the page on screen.
      setInboxHasMore(false);
      setBookError(null);
      if (result.res.deletedRules > 0) refetchRules(result.token);
      refreshAlertsUnread();
    } catch (err) {
      if (createErrorText(err) !== null) handleError(err, "Couldn't clear your alert history.");
    } finally {
      setBusy(false);
    }
  }, [address, handleError, refetchRules, runWithSession]);

  /**
   * Re-read the book after a failure. With a session that is a refetch; without
   * one it is the same late-identity click the rest of the page uses — connect
   * if needed, sign if needed, and the load follows from the token.
   */
  const retryBook = useCallback(() => {
    setBookError(null);
    if (sessionToken) {
      setReloadAt(Date.now());
      return;
    }
    if (!address) {
      setWalletModalOpen(true);
      return;
    }
    void runWithSession(async () => undefined).catch((err) => {
      if (createErrorText(err) !== null) handleError(err, "Couldn't load your alerts.");
    });
  }, [address, handleError, runWithSession, sessionToken]);

  const hasSession = sessionToken != null;
  /**
   * The bowl is a CLAIM — "this wallet has no alerts" — so it may only appear
   * when the book was actually read. A failed load knows nothing about the
   * wallet's alerts and says so instead (FIX 2).
   */
  const bookFailed = bookError != null && active.length === 0 && fired.length === 0;
  const empty = hasSession && !loading && !bookFailed && active.length === 0 && fired.length === 0;

  return (
    <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,360px)_minmax(0,1fr)]">
      <CreateAlertForm
        pairs={pairs}
        poolsLoading={poolsLoading}
        poolsError={poolsError}
        prefillPoolName={prefillPoolName}
        address={address}
        signMessage={signMessage}
        connectCancelledAt={connectCancelledAt}
        onCreated={handleCreated}
        onRequestConnect={() => setWalletModalOpen(true)}
      />

      {bookFailed ? (
        <section className="rounded-lg border border-border bg-card">
          {/* NOT the bowl: we could not read the book, so we do not know what is
              in it. Saying "nothing roosting here yet" after a 502 would assert
              this wallet has no alerts while its rules keep firing server-side. */}
          <div className="flex flex-col items-center justify-center gap-3 px-8 py-16 text-center">
            <svg
              aria-hidden
              viewBox="0 0 48 48"
              className="h-12 w-12 text-border"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M24 10v18" />
              <path d="M24 36h.01" />
              <path d="M24 4 4 42h40L24 4Z" />
            </svg>
            <p className="font-display text-[20px] font-medium leading-tight text-foreground">
              Couldn&apos;t load your alerts
            </p>
            <p className="font-mono text-[11px] leading-snug text-destructive">{bookError}</p>
            <p className="max-w-sm text-[12px] text-muted-foreground">
              Your alerts are stored on the server and keep being evaluated
              whatever this page can see — this is a reading problem, not a
              silent one.
            </p>
            <button
              type="button"
              onClick={retryBook}
              disabled={loading}
              className="h-8 rounded border border-btn/50 bg-transparent px-4 text-[12px] font-semibold text-btn-ink transition-colors duration-150 hover:border-primary hover:bg-primary/10 hover:text-primary active:translate-y-px disabled:pointer-events-none disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-2 focus-visible:ring-offset-background"
            >
              {loading ? "Loading…" : "Try again"}
            </button>
          </div>
        </section>
      ) : empty ? (
        <section className="rounded-lg border border-border bg-card">
          {/* The bowl appears only in KNOWN absence (docs/AURORA.md → EMPTY
              STATES) — the book was read and it really is empty. */}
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
              pair. Nest watches the market for you and files every hit here —
              the alert keeps running with this tab closed.
            </p>
          </div>
        </section>
      ) : (
        <div className="min-w-0 space-y-4">
          {bookError ? (
            <p className="font-mono text-[11px] leading-snug text-destructive">{bookError}</p>
          ) : null}
          {notice ? (
            <p className="font-mono text-[11px] leading-snug text-muted-foreground">{notice}</p>
          ) : null}

          {/* The People roster rides ABOVE the machinery (owner-approved
              proposal; ruling in docs/AURORA.md) — who you watch, whether it
              is live, and the actions that change that. No tabs. */}
          <PeopleShelf sessionToken={sessionToken} />

          <section className="rounded-lg border border-border bg-card">
            <div className="flex h-9 items-center justify-between border-b border-border px-3">
              <h2 className="terminal-title">Active</h2>
              {/* The SERVER's tally, not this list's length. The list is
                  filtered — spent one-shots live in Fired — so a wallet whose
                  30 alerts have all fired would read "0" here and then be
                  refused with a verbatim "rule limit reached" and nothing on
                  screen to delete. `used/cap` is the number the refusal is
                  actually about; the em-dash holds until it lands. */}
              <span
                className="num text-[10px] text-muted-foreground"
                title={
                  ruleTally
                    ? `${ruleTally.count} of ${ruleTally.cap} alert slots used on this wallet. Fired one-shot and muted alerts hold a slot too — clear them from Fired to free one.`
                    : undefined
                }
              >
                {ruleTally ? `${ruleTally.count}/${ruleTally.cap}` : EM_DASH}
              </span>
            </div>
            {!sessionChecked ? (
              // One frame before localStorage has been read, whether this
              // wallet is authorized is UNKNOWN — the copy below would be a
              // falsehood told to a returning one. A line of the same height
              // holds the box until the answer arrives.
              <p className="px-3 py-4 font-mono text-[11px] text-muted-foreground" aria-hidden>
                {EM_DASH}
              </p>
            ) : !hasSession ? (
              <p className="px-3 py-4 text-[12px] text-muted-foreground">
                Alerts are saved to your wallet, so they keep watching while
                you&apos;re away. Create one on the left: your wallet is asked to
                connect, then to sign one off-chain message. No transaction, no
                gas, and nothing to sign again after that.
              </p>
            ) : loading && active.length === 0 ? (
              <p className="px-3 py-4 font-mono text-[11px] text-muted-foreground">
                Loading alerts…
              </p>
            ) : active.length === 0 ? (
              <p className="px-3 py-4 text-[12px] text-muted-foreground">
                No active alerts — everything has fired or been cleared.
              </p>
            ) : (
              <ul>
                {active.map((alert) => (
                  <ActiveAlertRow
                    key={alert.id}
                    alert={alert}
                    pair={pairIndex.get(alert.target) ?? null}
                    busy={busy}
                    onToggleMute={(a) => void toggleMute(a)}
                    onDelete={(a) => void removeRule(a)}
                  />
                ))}
              </ul>
            )}
          </section>

          <section className="rounded-lg border border-border bg-card">
            <div className="flex h-9 items-center justify-between border-b border-border px-3">
              <h2 className="terminal-title">Fired</h2>
              <div className="flex items-center gap-2">
                {/* One page of INBOX_PAGE_SIZE, not a total: repeating rules
                    against 500-row retention can leave older rows unread from
                    here. The "+" says "at least this many" rather than passing
                    a page size off as the whole history. */}
                <span
                  className="num text-[10px] text-muted-foreground"
                  title={
                    inboxHasMore
                      ? `Newest ${INBOX_PAGE_SIZE} — older fired alerts are kept on the server.`
                      : undefined
                  }
                >
                  {hasSession ? `${fired.length}${inboxHasMore ? "+" : ""}` : EM_DASH}
                </span>
                {fired.length > 0 ? (
                  <TwoStageDestructiveButton
                    label="Clear history"
                    onConfirm={() => void clearHistory()}
                  />
                ) : null}
              </div>
            </div>
            {!sessionChecked ? (
              // Same one-frame problem as Active: until the stored session has
              // been looked for, a returning wallet must not be told how the
              // inbox works as though it had never used it.
              <p className="px-3 py-4 font-mono text-[11px] text-muted-foreground" aria-hidden>
                {EM_DASH}
              </p>
            ) : !hasSession ? (
              <p className="px-3 py-4 text-[12px] text-muted-foreground">
                Fired alerts land in your wallet&apos;s inbox — they arrive whether
                or not Nest is open, and wait here for you.
              </p>
            ) : loading && fired.length === 0 ? (
              <p className="px-3 py-4 font-mono text-[11px] text-muted-foreground">
                Loading history…
              </p>
            ) : fired.length === 0 ? (
              <p className="px-3 py-4 text-[12px] text-muted-foreground">
                Nothing has fired yet.
              </p>
            ) : (
              <ul>
                {fired.map((alert) => (
                  <FiredAlertRow
                    key={alert.id}
                    alert={alert}
                    pair={alert.target ? (pairIndex.get(alert.target) ?? null) : null}
                    busy={busy}
                    onDelete={(a) => void deleteFired(a)}
                  />
                ))}
              </ul>
            )}
          </section>
        </div>
      )}

      <WalletConnectModal
        open={walletModalOpen}
        onClose={() => {
          setWalletModalOpen(false);
          // The modal closes itself on a successful connect, so a close with no
          // wallet is a cancel (isConnected is Boolean(address), same tick).
          if (!address) setConnectCancelledAt(Date.now());
        }}
      />
    </div>
  );
}
