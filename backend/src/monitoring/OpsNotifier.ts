import os from "node:os";

import type { IExplorerMeta } from "../database/repositories/explorer";
import type { ILifecycle, ILogger } from "../interfaces";
import { BackgroundWork } from "../lifecycle/BackgroundWork";
import { clampUtf16 } from "../notify/common";
import type { OpsNotifyConfig, OpsNotifyFormat } from "../types";
import { INGEST_STALL_MS } from "./ingestOutcome";
import { formatHeadAge } from "./MetricsService";
import {
  FanoutTransport,
  buildOpsNotifyTransport,
  describeSendFailure,
  opsNotifyChannelStatuses,
  type OpsNotifyChannelStatus,
  type OpsNotifyChannelTransport,
  type OpsNotifyKind,
  type OpsNotifyMessage,
  type OpsNotifyTransport,
  type OpsSendResult,
} from "./opsNotifyTransport";
import type { Alert, HealthSummary } from "./types";

// Cadence and hysteresis are pinned constants, deliberately NOT env knobs: the
// values below are what make a page trustworthy (a confirmed condition, a
// confirmed recovery), and a knob would invite tuning them into noise.

/** Same cadence as MetricsHistory — the snapshot it reads is refreshed at that rhythm. */
export const OPS_NOTIFY_POLL_MS = 30_000;
/** First pass lands after MetricsHistory's 15s first sample has filled the cache. */
export const OPS_NOTIFY_START_DELAY_MS = 20_000;
/** ~60s of CONSECUTIVE critical before an onset page; one absence resets the count. */
export const OPS_NOTIFY_CONFIRM_PASSES = 2;
/** ~2min of continuous absence before a clear page. */
export const OPS_NOTIFY_CLEAR_PASSES = 4;
/**
 * Rail against a flapping rule: clears, reminders and re-onsets of a rule that
 * cleared within the hour are held back past this many sends; the FIRST onset
 * of a rule is never railed (a noisy hour must not silence the page that
 * matters). Drops are counted and confessed, never silent.
 */
export const OPS_NOTIFY_MAX_SENDS_PER_HOUR = 6;
export const OPS_NOTIFY_BACKOFF_MIN_MS = 30_000;
export const OPS_NOTIFY_BACKOFF_MAX_MS = 600_000;
/** Dead-man ping cadence floor. */
export const OPS_NOTIFY_HEARTBEAT_MIN_MS = 60_000;
/** Memory bound on tracked fingerprints; MetricsService has ~12 critical sites. */
export const OPS_NOTIFY_MAX_ACTIVE = 50;
/**
 * Boot grace for RESTORED entries, measured on snapshot time from the first
 * snapshot this process's notifier read: until it has elapsed, a restored
 * entry that has not been re-sighted neither accumulates misses nor reminds.
 * The ingestion-stall criticals come from process-local OutcomeStallTrackers
 * whose first observation seeds the clock (ingestOutcome.ts), so after a
 * restart they are structurally absent for INGEST_STALL_MS regardless of
 * whether ingestion moves; counting those absences paged a false CLEARED at
 * ~110s and then re-paged the same rule as NEW. Two polls of slack cover the
 * seed landing mid-build and the pass/build phase offset.
 */
export const OPS_NOTIFY_RESTORE_GRACE_MS = INGEST_STALL_MS + 2 * OPS_NOTIFY_POLL_MS;
/** Passes without any cached snapshot before one warn line names the likely cause. */
export const OPS_NOTIFY_NO_SNAPSHOT_WARN_PASSES = 4;
/** Explorer-meta key holding the announced set (survives restarts). */
export const META_OPS_NOTIFY_STATE = "ops:notify:state";
/** Persisted-state schema; bumped whenever a restore must not trust older records. */
export const OPS_NOTIFY_STATE_VERSION = 2;
/** Delivery attempts (pages and tests) kept in memory for the status surface. Never persisted. */
export const OPS_NOTIFY_DELIVERY_RING = 20;
/** Longest `detail` kept per delivery record or channel row — the GET serves them on every 3s poll. */
const STATUS_DETAIL_MAX_CHARS = 120;
/** Longest alert line quoted in a page body. */
const MAX_ALERT_LINE_CHARS = 300;
const HOUR_MS = 3_600_000;

/**
 * Stable identity of an alert across passes. MetricsService writes every
 * message as "HEADLINE — detail", and the headline's only moving parts are
 * numbers ("5d 19h old", "1,234 blocks"), so: level + component + headline
 * with digit runs collapsed. Level is part of the key on purpose — a warn →
 * critical escalation of the same rule IS the onset of a critical, and the
 * reverse IS its clear. No `code` field on Alert: zero-touch on the ~25 rule
 * sites, and the fingerprint tests are the drift tripwire.
 */
export function alertFingerprint(a: Alert): string {
  const headline = a.message.split(" — ")[0] ?? a.message;
  return `${a.level}|${a.component}|${headline.replace(/[\d,.]+/g, "#").trim()}`;
}

/** The headline alone (before the em dash), for the status surface. */
export function alertHeadline(message: string): string {
  return (message.split(" — ")[0] ?? message).trim();
}

/** The cached-snapshot slice the notifier reads; tests need no full MetricsSnapshot. */
export interface OpsNotifyCachedSnapshot {
  readonly timestamp: number;
  readonly stale?: boolean;
  readonly health: HealthSummary;
}

/**
 * The narrow slice of MetricsService the notifier reads. `cachedSnapshot()` is
 * a CACHE READ: it must return the last built snapshot (age-stamped) or null,
 * and must never start a build — the notifier adds no DB/RPC load of its own.
 */
export interface OpsNotifySource {
  cachedSnapshot(): OpsNotifyCachedSnapshot | null;
}

export interface OpsNotifyIdentity {
  readonly role: string;
  /** NEST_BOX_LABEL; hostname when unset (same fallback as the fleet roster). */
  readonly box: string | undefined;
}

export interface OpsNotifierOptions {
  /** Injectable clock so tests drive runOnce() with no fake timers. */
  readonly clock?: () => number;
  /** Dead-man ping; defaults to a 10s-timeout GET whose result is discarded. */
  readonly heartbeat?: (url: string) => Promise<void>;
  readonly pollMs?: number;
  readonly startDelayMs?: number;
  /** Transport for a config applied at runtime; defaults to {@link buildOpsNotifyTransport}. */
  readonly buildTransport?: (config: OpsNotifyConfig) => OpsNotifyTransport | null;
  /**
   * Re-read of the stored config at the start of every pass — enabled or not —
   * so a record written by another process still takes effect. Any change it
   * finds must reach {@link OpsNotifier.applyConfig} before it resolves, and
   * must NOT await it (it runs on the pass queue, so awaiting deadlocks); a
   * read failure must resolve with nothing applied (hold the current stance).
   */
  readonly refreshConfig?: () => Promise<void>;
}

/** One delivery attempt, newest first in {@link OpsNotifyStatus.deliveries}. */
export interface OpsNotifyDeliveryRecord {
  readonly at: number;
  readonly kind: OpsNotifyKind;
  readonly ok: boolean;
  readonly status?: number;
  readonly detail?: string;
}

/** A dashboard test page may target one named channel. */
export type OpsNotifyTestChannel = "discord" | "telegram";

export interface OpsNotifyTestChannelResult extends OpsSendResult {
  readonly channelId: string;
  readonly format: OpsNotifyFormat;
}

export interface OpsNotifyTestResult extends OpsSendResult {
  /** Set when nothing was sent: paging is off, or the named channel is not configured. */
  readonly refused?: "disabled" | "no-such-channel";
  readonly channels: readonly OpsNotifyTestChannelResult[];
}

interface ActiveCritical {
  fingerprint: string;
  component: string;
  /** Latest text (the page quotes the newest wording). */
  message: string;
  firstSeenAt: number;
  lastSeenAt: number;
  seenPasses: number;
  missedPasses: number;
  /** Onset page sent at; null = not yet confirmed/announced. */
  notifiedAt: number | null;
  /** Onset or last reminder. */
  lastNotifiedAt: number | null;
  /**
   * Restored from persisted state and not yet re-sighted by this process. Such
   * an entry is exempt from misses and reminders until the boot grace elapses.
   */
  restoredUnseen: boolean;
}

/**
 * Persisted shape under META_OPS_NOTIFY_STATE — announced entries only, tagged
 * with the destination they were announced TO: a record written by the log
 * dry run, or by a different webhook, must not make a new destination inherit
 * "already announced" for an incident it has never heard of.
 */
interface PersistedState {
  v: typeof OPS_NOTIFY_STATE_VERSION;
  box: string;
  role: string;
  format: OpsNotifyFormat;
  targetHost: string;
  updatedAt: number;
  active: Array<{
    fingerprint: string;
    component: string;
    message: string;
    firstSeenAt: number;
    notifiedAt: number;
    lastNotifiedAt: number;
  }>;
}

/** What GET /controls.json exposes — never the URL. */
export interface OpsNotifyStatus {
  readonly enabled: boolean;
  readonly format: OpsNotifyFormat | null;
  readonly targetHost: string | null;
  readonly heartbeat: boolean;
  readonly active: Array<{
    component: string;
    headline: string;
    since: number;
    lastNotifiedAt: number | null;
  }>;
  readonly lastSentAt: number | null;
  readonly lastSendError: string | null;
  readonly suppressedThisHour: number;
  /** Per-destination rows with each one's last result; empty for the log dry run. */
  readonly channels: readonly OpsNotifyChannelStatus[];
  /** Last {@link OPS_NOTIFY_DELIVERY_RING} delivery attempts, newest first. */
  readonly deliveries: readonly OpsNotifyDeliveryRecord[];
  /** A config change is queued behind the pass in flight. */
  readonly configPending: boolean;
}

interface Transitions {
  onset: ActiveCritical[];
  reminder: ActiveCritical[];
  clear: ActiveCritical[];
}

/**
 * Pages the owner when the health summary's critical tier changes. Reads the
 * snapshot MetricsService already holds for the dashboard and MetricsHistory
 * — a cache read that never starts a build, so it adds no DB/RPC load —
 * fingerprints the critical alerts, and sends ONE message per pass covering
 * every transition: onset after {@link OPS_NOTIFY_CONFIRM_PASSES} consecutive
 * sightings, clear after {@link OPS_NOTIFY_CLEAR_PASSES} consecutive
 * absences, and a reminder once per `remindHours` while a critical persists.
 *
 * The ingestion guarantee: it shares nothing with the live tail — no poller,
 * no watermark, no gate, no snapshot build, one meta key written only on
 * transitions. Every pass is wrapped, `send()` never throws, delivery has a
 * hard timeout, timers are unref'd, a dead destination backs off to one
 * attempt per 10 minutes, flaps are railed at
 * {@link OPS_NOTIFY_MAX_SENDS_PER_HOUR} pages while a first onset always gets
 * through, and memory is bounded. Each failure mode degrades to "no page +
 * one warn line".
 *
 * Config and transport are hot-swappable ({@link applyConfig}, fed by the
 * :9090 dashboard and a per-pass re-read of the stored record). Passes and
 * swaps run one at a time on a single queue, so a swap never lands inside a
 * pass: a change arriving mid-pass is applied after it.
 */
export class OpsNotifier implements ILifecycle {
  private readonly logger: ILogger;
  private readonly clock: () => number;
  private readonly heartbeat: (url: string) => Promise<void>;
  private readonly pollMs: number;
  private readonly startDelayMs: number;
  private readonly box: string;
  private readonly role: string;
  private readonly buildTransport: (config: OpsNotifyConfig) => OpsNotifyTransport | null;
  private readonly refreshConfig: (() => Promise<void>) | undefined;

  private config: OpsNotifyConfig;
  private transport: OpsNotifyTransport | null;
  /** Latest config handed to applyConfig and not yet swapped in. */
  private pendingConfig: OpsNotifyConfig | null = null;
  /** Tail of the queue every pass and every swap runs on. */
  private queue: Promise<void> = Promise.resolve();
  /** restoreState() has run once; until then a swap leaves restoring to start(). */
  private started = false;
  private deliveries: OpsNotifyDeliveryRecord[] = [];

  private readonly active = new Map<string, ActiveCritical>();
  /** Fingerprints whose CLEARED went out within the trailing hour: their next onset is a flap. */
  private readonly recentClears = new Map<string, number>();
  private sentTimes: number[] = [];
  private suppressed = 0;
  private backoffMs = 0;
  private nextAttemptAt = 0;
  private failureStreak = 0;
  private lastSentAt: number | null = null;
  private lastSendError: string | null = null;
  private lastHeartbeatAt = 0;
  private warnedCapacity = false;
  /** Snapshot time of the first snapshot this notifier read — the boot-grace origin. */
  private firstSnapshotTs: number | null = null;
  private emptyPasses = 0;
  private warnedNoSnapshot = false;

  private firstTimer: NodeJS.Timeout | undefined;
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;
  private running = false;
  /** The pass in flight, for stop() to wait on. */
  private readonly background = new BackgroundWork();

  constructor(
    config: OpsNotifyConfig,
    private readonly source: OpsNotifySource,
    transport: OpsNotifyTransport | null,
    private readonly meta: IExplorerMeta,
    identity: OpsNotifyIdentity,
    logger: ILogger,
    options: OpsNotifierOptions = {},
  ) {
    this.config = config;
    this.transport = transport;
    this.logger = logger.child("ops-notify");
    this.clock = options.clock ?? (() => Date.now());
    this.heartbeat = options.heartbeat ?? defaultHeartbeat;
    this.pollMs = options.pollMs ?? OPS_NOTIFY_POLL_MS;
    this.startDelayMs = options.startDelayMs ?? OPS_NOTIFY_START_DELAY_MS;
    this.box = identity.box?.trim() || os.hostname();
    this.role = identity.role;
    this.buildTransport = options.buildTransport ?? ((next) => buildOpsNotifyTransport(next, logger));
    this.refreshConfig = options.refreshConfig;
  }

  /** True when a transport exists and the switch is on — the only state that pages. */
  public get available(): boolean {
    return this.config.enabled && this.transport !== null;
  }

  /**
   * Arms the timers whether or not paging is on: a disabled notifier still
   * re-reads the stored config every pass, so an enable from the dashboard (or
   * from another process) pages from the next pass without a restart.
   */
  public async start(): Promise<void> {
    this.stopped = false;
    this.background.reset();
    await this.enqueue(async () => {
      await this.swapPendingConfig();
      this.started = true;
      await this.restoreState();
    });
    if (this.available) {
      this.logger.info("Ops notifier started", {
        format: this.transport?.format,
        host: this.transport?.targetHost,
        remindHours: this.config.remindHours,
        heartbeat: Boolean(this.config.heartbeatUrl),
        restored: this.active.size,
      });
    } else {
      this.logger.info("Ops notifications disabled (switch off or no destination) — enabling them takes effect on the next pass");
    }
    this.firstTimer = setTimeout(() => {
      this.firstTimer = undefined;
      this.background.run(() => this.pass());
      if (this.stopped) return;
      this.timer = setInterval(() => this.background.run(() => this.pass()), this.pollMs);
      this.timer.unref?.();
    }, this.startDelayMs);
    this.firstTimer.unref?.();
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    if (this.firstTimer) {
      clearTimeout(this.firstTimer);
      this.firstTimer = undefined;
    }
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    // No goodbye write and no "notifier stopping" page: a stopped process is
    // exactly what the external heartbeat check exists to notice. A pass in
    // flight finishes (its record writes need the pool).
    await this.background.settle();
  }

  /** Snapshot for GET /controls.json. Carries the destination host, never its URL. */
  public status(): OpsNotifyStatus {
    const now = this.clock();
    this.sweep(now);
    return {
      enabled: this.available,
      format: this.transport?.format ?? null,
      targetHost: this.transport?.targetHost ?? null,
      heartbeat: Boolean(this.config.heartbeatUrl),
      active: [...this.active.values()]
        .filter((e) => e.notifiedAt !== null)
        .map((e) => ({
          component: e.component,
          headline: alertHeadline(e.message),
          since: e.firstSeenAt,
          lastNotifiedAt: e.lastNotifiedAt,
        })),
      lastSentAt: this.lastSentAt,
      lastSendError: this.lastSendError,
      suppressedThisHour: this.suppressed,
      channels: opsNotifyChannelStatuses(this.transport).map((row) =>
        row.lastResult?.detail === undefined
          ? row
          : { ...row, lastResult: { ...row.lastResult, detail: clampDetail(row.lastResult.detail) } },
      ),
      deliveries: [...this.deliveries],
      configPending: this.pendingConfig !== null,
    };
  }

  /**
   * Operator-requested test page, to every destination or to the one named
   * channel. Bypasses the rail and the backoff (someone is watching the
   * result) and touches no paging state — a test must never mask or mimic a
   * real transition. It is recorded in the delivery ring and in the channel's
   * last result.
   */
  public async sendTest(channel?: OpsNotifyTestChannel): Promise<OpsNotifyTestResult> {
    const transport = this.transport;
    if (!transport || !this.config.enabled) {
      return { ok: false, detail: "ops notifications are not enabled", refused: "disabled", channels: [] };
    }
    const now = this.clock();
    const message: OpsNotifyMessage = {
      kind: "test",
      title: `[NEST OPS] TEST from ${this.box} (${this.role})`,
      body: `Test page requested from the ops dashboard at ${new Date(now).toISOString()}`,
    };
    const noSuchChannel = (name: string): OpsNotifyTestResult => ({
      ok: false,
      detail: `${name} is not a configured ops-notify channel`,
      refused: "no-such-channel",
      channels: [],
    });

    let channels: OpsNotifyTestChannelResult[];
    if (transport instanceof FanoutTransport) {
      const ids = transport
        .channels()
        .filter((c) => channel === undefined || c.format === channel)
        .map((c) => c.channelId);
      if (ids.length === 0) return noSuchChannel(channel ?? "any");
      channels = (await transport.sendTo(message, ids)).map((o) => ({ channelId: o.channelId, format: o.format, ...o.result }));
    } else {
      if (channel !== undefined && transport.format !== channel) return noSuchChannel(channel);
      const result = await transport.send(message);
      const channelId = (transport as Partial<OpsNotifyChannelTransport>).channelId ?? transport.targetHost;
      channels = [{ channelId, format: transport.format, ...result }];
    }
    const failures = channels.filter((c) => !c.ok);
    const outcome: OpsSendResult =
      failures.length === 0
        ? { ok: true }
        : { ok: false, detail: failures.map((c) => `${c.channelId}: ${describeSendFailure(c)}`).join("; ") };
    this.recordDelivery(now, "test", outcome);
    return { ...outcome, channels };
  }

  /**
   * Queue `next` (an EFFECTIVE config — see opsNotifyConfig.ts) to replace the
   * running one. It is swapped in on the pass queue, so never inside a pass:
   * with a pass in flight it lands right after it. When the destination
   * (transport format or targetHost) changes, the announced set is dropped
   * and backoff reset, then the persisted state is re-read against the new
   * destination — state announced elsewhere is discarded, so a still-burning
   * critical re-confirms and pages the new destination within
   * {@link OPS_NOTIFY_CONFIRM_PASSES} passes. The rail, the recent clears and
   * the boot-grace origin survive any swap. The latest call wins.
   */
  public applyConfig(next: OpsNotifyConfig): Promise<void> {
    this.pendingConfig = next;
    return this.enqueue(() => this.swapPendingConfig());
  }

  /** Run `task` after everything already queued; a failed task never blocks the queue. */
  private enqueue(task: () => Promise<void>): Promise<void> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async swapPendingConfig(): Promise<void> {
    const next = this.pendingConfig;
    if (!next) return;
    this.pendingConfig = null;
    const before = this.transport;
    const transport = this.buildTransport(next);
    const destinationChanged =
      (before?.format ?? null) !== (transport?.format ?? null) ||
      (before?.targetHost ?? null) !== (transport?.targetHost ?? null);
    this.config = next;
    this.transport = transport;
    if (destinationChanged) {
      this.active.clear();
      this.backoffMs = 0;
      this.nextAttemptAt = 0;
      this.failureStreak = 0;
      this.lastSendError = null;
      if (this.started) await this.restoreState();
    }
    this.logger.info("Ops notifier reconfigured", {
      enabled: this.available,
      format: transport?.format ?? null,
      host: transport?.targetHost ?? null,
      destinationChanged,
      remindHours: next.remindHours,
      restored: destinationChanged ? this.active.size : undefined,
    });
  }

  /** Guarded timer entry: never overlaps, never throws. */
  private async pass(): Promise<void> {
    if (this.running || this.stopped) return;
    this.running = true;
    try {
      await this.runOnce();
    } catch (err) {
      this.background.logFailure(this.logger, "warn", "Ops notifier pass failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.running = false;
    }
  }

  /**
   * One pass on the queue: re-read the stored config, swap in whatever is
   * pending (the pass boundary), then evaluate. Public so tests drive it
   * directly with a fake clock.
   */
  public runOnce(now: number = this.clock()): Promise<void> {
    return this.enqueue(async () => {
      if (this.refreshConfig) {
        try {
          await this.refreshConfig();
        } catch (err) {
          // Hold the current stance: a flaky read must never flip the pager.
          this.logger.debug("Ops notify config re-read failed", {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      await this.swapPendingConfig();
      await this.evaluate(now);
    });
  }

  private async evaluate(now: number): Promise<void> {
    // The heartbeat follows the switch and the env-only URL, not the
    // destination: a heartbeat-only setup keeps its dead-man ping.
    if (!this.config.enabled) return;
    if (!this.transport && !this.config.heartbeatUrl) return;

    let snap: OpsNotifyCachedSnapshot | null;
    try {
      snap = this.source.cachedSnapshot();
    } catch (err) {
      // State untouched: a broken reader must not read as "everything cleared".
      this.logger.debug("Ops notifier could not read the cached metrics snapshot", {
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    if (!snap) {
      // Nothing has built a snapshot yet (boot), or nothing ever will (monitor
      // off, so neither the dashboard nor MetricsHistory drives builds). The
      // notifier never builds one itself; say so once instead of paging nobody
      // in silence.
      this.emptyPasses += 1;
      if (this.emptyPasses >= OPS_NOTIFY_NO_SNAPSHOT_WARN_PASSES && !this.warnedNoSnapshot) {
        this.warnedNoSnapshot = true;
        this.logger.warn("Ops notifier has found no cached metrics snapshot to read — nothing is building one (is MONITOR_ENABLED off?)", {
          passes: this.emptyPasses,
        });
      }
      return;
    }
    this.emptyPasses = 0;
    if (this.firstSnapshotTs === null) this.firstSnapshotTs = snap.timestamp;

    if (this.transport) {
      this.observe(snap.health.alerts, now, snap.timestamp);
      const transitions = this.collectTransitions(now);
      if (transitions.onset.length || transitions.reminder.length || transitions.clear.length) {
        await this.deliver(transitions, snap.health, now);
      }
    }

    this.maybeHeartbeat(now);
    this.sweep(now);
  }

  private recordDelivery(at: number, kind: OpsNotifyKind, result: OpsSendResult): void {
    const record: OpsNotifyDeliveryRecord = {
      at,
      kind,
      ok: result.ok,
      ...(result.status !== undefined ? { status: result.status } : {}),
      ...(result.detail !== undefined ? { detail: clampDetail(result.detail) } : {}),
    };
    this.deliveries = [record, ...this.deliveries].slice(0, OPS_NOTIFY_DELIVERY_RING);
  }

  /**
   * True once the snapshot being observed was built past the boot grace —
   * i.e. every process-local stall tracker has had a full window on its watch.
   */
  private graceElapsed(snapshotTs: number): boolean {
    return this.firstSnapshotTs !== null && snapshotTs - this.firstSnapshotTs >= OPS_NOTIFY_RESTORE_GRACE_MS;
  }

  private observe(alerts: Alert[], now: number, snapshotTs: number): void {
    const present = new Map<string, Alert>();
    for (const a of alerts) {
      if (a.level !== "critical") continue;
      const fp = alertFingerprint(a);
      if (!present.has(fp)) present.set(fp, a); // first message wins
    }

    for (const [fp, alert] of present) {
      const existing = this.active.get(fp);
      if (existing) {
        existing.seenPasses += 1;
        existing.missedPasses = 0;
        existing.lastSeenAt = now;
        existing.message = alert.message;
        existing.restoredUnseen = false;
        continue;
      }
      if (this.active.size >= OPS_NOTIFY_MAX_ACTIVE) {
        if (!this.warnedCapacity) {
          this.warnedCapacity = true;
          this.logger.warn("Ops notifier tracking cap reached — extra criticals are not paged", {
            cap: OPS_NOTIFY_MAX_ACTIVE,
          });
        }
        continue;
      }
      this.active.set(fp, {
        fingerprint: fp,
        component: alert.component,
        message: alert.message,
        firstSeenAt: now,
        lastSeenAt: now,
        seenPasses: 1,
        missedPasses: 0,
        notifiedAt: null,
        lastNotifiedAt: null,
        restoredUnseen: false,
      });
    }

    const graceOver = this.graceElapsed(snapshotTs);
    for (const entry of [...this.active.values()]) {
      if (present.has(entry.fingerprint)) continue;
      if (entry.notifiedAt === null) {
        // Confirmation is CONSECUTIVE: one absence forgets an unannounced
        // sighting outright. Otherwise two isolated 2-second event-loop
        // blips minutes apart would add up to an onset page.
        this.active.delete(entry.fingerprint);
        continue;
      }
      if (entry.restoredUnseen) {
        if (!graceOver) continue; // structurally absent after a restart: not a miss
        entry.restoredUnseen = false;
      }
      entry.missedPasses += 1;
    }
  }

  private collectTransitions(now: number): Transitions {
    const out: Transitions = { onset: [], reminder: [], clear: [] };
    const remindMs = this.config.remindHours * HOUR_MS;
    for (const entry of this.active.values()) {
      if (entry.notifiedAt === null) {
        if (entry.seenPasses >= OPS_NOTIFY_CONFIRM_PASSES) out.onset.push(entry);
        continue;
      }
      // Restored and not yet re-observed: nothing can be said about it yet —
      // neither that it cleared nor that it is still critical.
      if (entry.restoredUnseen) continue;
      if (entry.missedPasses >= OPS_NOTIFY_CLEAR_PASSES) {
        out.clear.push(entry);
      } else if (
        entry.missedPasses === 0 &&
        entry.lastNotifiedAt !== null &&
        now - entry.lastNotifiedAt >= remindMs
      ) {
        out.reminder.push(entry);
      }
    }
    return out;
  }

  private async deliver(transitions: Transitions, health: HealthSummary, now: number): Promise<void> {
    if (!this.transport) return;
    this.sweep(now);
    // Rail and backoff both leave state exactly as it is: onsets and reminders
    // retry next pass; an unannounced clear stays in the map with missedPasses
    // growing, so it is announced when the rail frees — and if the condition
    // returns meanwhile, missedPasses resets and the flap is absorbed unpaged.
    let toSend = transitions;
    if (this.sentTimes.length >= OPS_NOTIFY_MAX_SENDS_PER_HOUR) {
      // The rail holds back what a noisy hour produces (clears, reminders and
      // re-onsets of a rule that just cleared); a rule's FIRST onset is the
      // page the whole thing exists for and always goes out.
      const firstOnsets = transitions.onset.filter((e) => !this.recentClears.has(e.fingerprint));
      const dropped =
        transitions.onset.length - firstOnsets.length + transitions.reminder.length + transitions.clear.length;
      if (dropped > 0) this.suppressed += 1;
      if (firstOnsets.length === 0) return;
      toSend = { onset: firstOnsets, reminder: [], clear: [] };
    }
    if (now < this.nextAttemptAt) return;

    const message = this.buildMessage(toSend, health, now);
    const result = await this.transport.send(message);
    this.recordDelivery(now, message.kind, result);
    if (!result.ok) {
      this.lastSendError = result.detail ?? (result.status ? `http ${result.status}` : "send failed");
      this.backoffMs = Math.min(
        OPS_NOTIFY_BACKOFF_MAX_MS,
        Math.max(OPS_NOTIFY_BACKOFF_MIN_MS, this.backoffMs * 2),
      );
      this.nextAttemptAt = now + this.backoffMs;
      this.failureStreak += 1;
      if (this.failureStreak === 1) {
        // Warn once per streak, like ProviderStubChannel — a dead destination
        // for a day must not become a wall of identical lines.
        this.logger.warn("Ops page delivery failed — backing off", {
          format: this.transport.format,
          host: this.transport.targetHost,
          status: result.status,
          detail: result.detail,
          retryInMs: this.backoffMs,
        });
      }
      return;
    }

    for (const entry of toSend.onset) {
      entry.notifiedAt = now;
      entry.lastNotifiedAt = now;
    }
    for (const entry of toSend.reminder) entry.lastNotifiedAt = now;
    for (const entry of toSend.clear) {
      this.active.delete(entry.fingerprint);
      this.recentClears.set(entry.fingerprint, now);
    }
    this.sentTimes.push(now);
    this.lastSentAt = now;
    this.lastSendError = null;
    this.backoffMs = 0;
    this.nextAttemptAt = 0;
    this.suppressed = 0;
    if (this.failureStreak > 0) {
      this.logger.info("Ops page delivery recovered", { failedAttempts: this.failureStreak });
      this.failureStreak = 0;
    }
    this.logger.info("Ops page sent", {
      kind: message.kind,
      onset: toSend.onset.length,
      reminder: toSend.reminder.length,
      cleared: toSend.clear.length,
    });
    await this.persistState(now);
  }

  private buildMessage(transitions: Transitions, health: HealthSummary, now: number): OpsNotifyMessage {
    const where = `${this.box} (${this.role})`;
    let kind: OpsNotifyKind;
    let title: string;
    if (transitions.onset.length) {
      kind = "critical";
      title = `[NEST OPS] CRITICAL on ${where}`;
    } else if (transitions.reminder.length) {
      kind = "reminder";
      title = `[NEST OPS] STILL CRITICAL on ${where}`;
    } else {
      kind = "cleared";
      title = `[NEST OPS] CLEARED on ${where}`;
    }

    const lines: string[] = [];
    const line = (e: ActiveCritical): string =>
      ` - ${truncateLine(`${e.component}: ${e.message}`, MAX_ALERT_LINE_CHARS)}`;
    if (transitions.onset.length) {
      lines.push("NEW:");
      for (const e of transitions.onset) lines.push(line(e));
    }
    if (transitions.reminder.length) {
      const oldest = Math.min(...transitions.reminder.map((e) => e.firstSeenAt));
      lines.push(`STILL CRITICAL (since ${formatHeadAge(Math.floor((now - oldest) / 1000))}):`);
      for (const e of transitions.reminder) lines.push(line(e));
    }
    if (transitions.clear.length) {
      const oldest = Math.min(...transitions.clear.map((e) => e.firstSeenAt));
      lines.push(`CLEARED (after ${formatHeadAge(Math.floor((now - oldest) / 1000))}):`);
      for (const e of transitions.clear) lines.push(line(e));
    }
    let footer = `Health: ${health.status} (score ${health.score}) at ${formatUtc(now)}.`;
    if (this.suppressed > 0) {
      footer += ` ${this.suppressed} page${this.suppressed === 1 ? "" : "s"} suppressed by the hourly rail.`;
    }
    lines.push(footer);
    return { kind, title, body: lines.join("\n") };
  }

  private maybeHeartbeat(now: number): void {
    const url = this.config.heartbeatUrl;
    if (!url) return;
    if (now - this.lastHeartbeatAt < OPS_NOTIFY_HEARTBEAT_MIN_MS) return;
    this.lastHeartbeatAt = now;
    // Fire-and-forget: a slow check server must never hold a pass open.
    void this.heartbeat(url).catch((err: unknown) => {
      this.logger.debug("Ops heartbeat ping failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }

  /** Drop rail entries and recent clears older than the trailing hour. */
  private sweep(now: number): void {
    const cutoff = now - HOUR_MS;
    if (this.sentTimes.length > 0) this.sentTimes = this.sentTimes.filter((t) => t > cutoff);
    for (const [fp, at] of this.recentClears) {
      if (at <= cutoff) this.recentClears.delete(fp);
    }
  }

  /**
   * Written only on successful sends — a few hundred bytes a few times per
   * incident, never per pass (the box is disk-I/O-bound). Announced entries
   * only: an unconfirmed sighting is not worth surviving a restart. Tagged
   * with the destination so a later destination does not inherit it.
   */
  private async persistState(now: number): Promise<void> {
    if (!this.transport) return;
    const state: PersistedState = {
      v: OPS_NOTIFY_STATE_VERSION,
      box: this.box,
      role: this.role,
      format: this.transport.format,
      targetHost: this.transport.targetHost,
      updatedAt: now,
      active: [...this.active.values()]
        .filter((e): e is ActiveCritical & { notifiedAt: number; lastNotifiedAt: number } =>
          e.notifiedAt !== null && e.lastNotifiedAt !== null,
        )
        .map((e) => ({
          fingerprint: e.fingerprint,
          component: e.component,
          message: e.message,
          firstSeenAt: e.firstSeenAt,
          notifiedAt: e.notifiedAt,
          lastNotifiedAt: e.lastNotifiedAt,
        })),
    };
    try {
      await this.meta.set(META_OPS_NOTIFY_STATE, JSON.stringify(state));
    } catch (err) {
      // Degrades to in-memory state: at worst one duplicate onset per restart,
      // itself bounded by the rail.
      this.logger.debug("Could not persist ops notifier state", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Restored entries count as confirmed and announced, so a restart during a
   * long incident does not re-page the onset. They are NOT counted as present
   * or absent until re-sighted or until {@link OPS_NOTIFY_RESTORE_GRACE_MS}
   * has elapsed on snapshot time: an incident the restart FIXED is announced
   * CLEARED after the grace plus {@link OPS_NOTIFY_CLEAR_PASSES} absences,
   * while a stall critical that is merely re-arming after the restart is not
   * mistaken for a recovery. State announced to a different destination
   * (format or host) is discarded: that destination never heard the onset, so
   * a still-burning critical re-confirms and pages it within two passes.
   */
  private async restoreState(): Promise<void> {
    if (!this.transport) return;
    let raw: string | undefined;
    try {
      raw = await this.meta.get(META_OPS_NOTIFY_STATE);
    } catch (err) {
      this.logger.debug("Could not read ops notifier state", {
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw) as Partial<PersistedState>;
      if (parsed.v !== OPS_NOTIFY_STATE_VERSION || !Array.isArray(parsed.active)) return;
      if (parsed.format !== this.transport.format || parsed.targetHost !== this.transport.targetHost) {
        if (parsed.active.length > 0) {
          this.logger.info("Ignoring ops notifier state announced to a different destination — active criticals will be re-paged here", {
            persistedFormat: parsed.format,
            persistedHost: parsed.targetHost,
            format: this.transport.format,
            host: this.transport.targetHost,
            entries: parsed.active.length,
          });
        }
        return;
      }
      const now = this.clock();
      for (const e of parsed.active.slice(0, OPS_NOTIFY_MAX_ACTIVE)) {
        if (typeof e.fingerprint !== "string" || typeof e.notifiedAt !== "number") continue;
        this.active.set(e.fingerprint, {
          fingerprint: e.fingerprint,
          component: typeof e.component === "string" ? e.component : "unknown",
          message: typeof e.message === "string" ? e.message : e.fingerprint,
          firstSeenAt: typeof e.firstSeenAt === "number" ? e.firstSeenAt : now,
          lastSeenAt: now,
          seenPasses: OPS_NOTIFY_CONFIRM_PASSES,
          missedPasses: 0,
          notifiedAt: e.notifiedAt,
          lastNotifiedAt: typeof e.lastNotifiedAt === "number" ? e.lastNotifiedAt : e.notifiedAt,
          restoredUnseen: true,
        });
      }
    } catch (err) {
      this.logger.debug("Ignoring malformed ops notifier state", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

function truncateLine(text: string, cap: number): string {
  return text.length <= cap ? text : `${text.slice(0, cap - 1)}…`;
}

function clampDetail(detail: string): string {
  return clampUtf16(detail, STATUS_DETAIL_MAX_CHARS);
}

/** "2026-09-30 21:04 UTC" — minute precision is plenty for a page. */
function formatUtc(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

async function defaultHeartbeat(url: string): Promise<void> {
  await fetch(url, { method: "GET", signal: AbortSignal.timeout(10_000) });
}
