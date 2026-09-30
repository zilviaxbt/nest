import os from "node:os";

import type { IExplorerMeta } from "../database/repositories/explorer";
import type { ILifecycle, ILogger } from "../interfaces";
import type { OpsNotifyConfig, OpsNotifyFormat } from "../types";
import { formatHeadAge } from "./MetricsService";
import type { OpsNotifyKind, OpsNotifyMessage, OpsNotifyTransport, OpsSendResult } from "./opsNotifyTransport";
import type { Alert, HealthSummary } from "./types";

// Cadence and hysteresis are pinned constants, deliberately NOT env knobs: the
// values below are what make a page trustworthy (a confirmed condition, a
// confirmed recovery), and a knob would invite tuning them into noise.

/** Same cadence as MetricsHistory — the snapshot it reads is cached at that rhythm anyway. */
export const OPS_NOTIFY_POLL_MS = 30_000;
/** First pass lands after MetricsHistory's 15s first sample has warmed the cache. */
export const OPS_NOTIFY_START_DELAY_MS = 20_000;
/** ~60s of continuous critical before an onset page. */
export const OPS_NOTIFY_CONFIRM_PASSES = 2;
/** ~2min of continuous absence before a clear page. */
export const OPS_NOTIFY_CLEAR_PASSES = 4;
/** Rail against a flapping rule; drops are counted and confessed, never silent. */
export const OPS_NOTIFY_MAX_SENDS_PER_HOUR = 6;
export const OPS_NOTIFY_BACKOFF_MIN_MS = 30_000;
export const OPS_NOTIFY_BACKOFF_MAX_MS = 600_000;
/** Dead-man ping cadence floor. */
export const OPS_NOTIFY_HEARTBEAT_MIN_MS = 60_000;
/** Memory bound on tracked fingerprints; MetricsService has ~12 critical sites. */
export const OPS_NOTIFY_MAX_ACTIVE = 50;
/** Explorer-meta key holding the announced set (survives restarts). */
export const META_OPS_NOTIFY_STATE = "ops:notify:state";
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

/** The narrow slice of MetricsService the notifier reads; tests need no full MetricsSnapshot. */
export interface OpsNotifySource {
  snapshot(): Promise<{ timestamp: number; stale?: boolean; health: HealthSummary }>;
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
}

/** Persisted shape under META_OPS_NOTIFY_STATE — announced entries only. */
interface PersistedState {
  v: 1;
  box: string;
  role: string;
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
}

interface Transitions {
  onset: ActiveCritical[];
  reminder: ActiveCritical[];
  clear: ActiveCritical[];
}

/**
 * Pages the owner when the health summary's critical tier changes. Reads the
 * same cached `MetricsService.snapshot()` the dashboard and MetricsHistory
 * already make every 30s (coalesced — no new DB/RPC load), fingerprints the
 * critical alerts, and sends ONE message per pass covering every transition:
 * onset after {@link OPS_NOTIFY_CONFIRM_PASSES} consecutive sightings, clear
 * after {@link OPS_NOTIFY_CLEAR_PASSES} consecutive absences, and a reminder
 * once per `remindHours` while a critical persists.
 *
 * The ingestion guarantee: it shares nothing with the live tail — no poller,
 * no watermark, no gate, one meta key written only on transitions. Every pass
 * is wrapped, `send()` never throws, delivery has a hard timeout, timers are
 * unref'd, a dead destination backs off to one attempt per 10 minutes, a
 * flapping rule is railed at {@link OPS_NOTIFY_MAX_SENDS_PER_HOUR} pages, and
 * memory is bounded. Each failure mode degrades to "no page + one warn line".
 */
export class OpsNotifier implements ILifecycle {
  private readonly logger: ILogger;
  private readonly clock: () => number;
  private readonly heartbeat: (url: string) => Promise<void>;
  private readonly pollMs: number;
  private readonly startDelayMs: number;
  private readonly box: string;
  private readonly role: string;

  private readonly active = new Map<string, ActiveCritical>();
  private sentTimes: number[] = [];
  private suppressed = 0;
  private backoffMs = 0;
  private nextAttemptAt = 0;
  private failureStreak = 0;
  private lastSentAt: number | null = null;
  private lastSendError: string | null = null;
  private lastHeartbeatAt = 0;
  private warnedCapacity = false;

  private firstTimer: NodeJS.Timeout | undefined;
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;
  private running = false;

  constructor(
    private readonly config: OpsNotifyConfig,
    private readonly source: OpsNotifySource,
    private readonly transport: OpsNotifyTransport | null,
    private readonly meta: IExplorerMeta,
    identity: OpsNotifyIdentity,
    logger: ILogger,
    options: OpsNotifierOptions = {},
  ) {
    this.logger = logger.child("ops-notify");
    this.clock = options.clock ?? (() => Date.now());
    this.heartbeat = options.heartbeat ?? defaultHeartbeat;
    this.pollMs = options.pollMs ?? OPS_NOTIFY_POLL_MS;
    this.startDelayMs = options.startDelayMs ?? OPS_NOTIFY_START_DELAY_MS;
    this.box = identity.box?.trim() || os.hostname();
    this.role = identity.role;
  }

  /** True when a transport exists and the switch is on — the only state that pages. */
  public get available(): boolean {
    return this.config.enabled && this.transport !== null;
  }

  public async start(): Promise<void> {
    if (!this.available) {
      this.logger.info("Ops notifications disabled (OPS_NOTIFY_ENABLED=false or no destination)");
      return;
    }
    this.stopped = false;
    await this.restoreState();
    this.logger.info("Ops notifier started", {
      format: this.transport?.format,
      host: this.transport?.targetHost,
      remindHours: this.config.remindHours,
      heartbeat: Boolean(this.config.heartbeatUrl),
      restored: this.active.size,
    });
    this.firstTimer = setTimeout(() => {
      this.firstTimer = undefined;
      void this.pass();
      if (this.stopped) return;
      this.timer = setInterval(() => void this.pass(), this.pollMs);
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
    // exactly what the external heartbeat check exists to notice.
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
    };
  }

  /**
   * Operator-requested test page. Bypasses the rail and the backoff (someone is
   * watching the result) and touches no state — a test must never mask or
   * mimic a real transition.
   */
  public async sendTest(): Promise<OpsSendResult> {
    if (!this.transport || !this.config.enabled) {
      return { ok: false, detail: "ops notifications are not enabled" };
    }
    const at = new Date(this.clock()).toISOString();
    return this.transport.send({
      kind: "test",
      title: `[NEST OPS] TEST from ${this.box} (${this.role})`,
      body: `Test page requested from the ops dashboard at ${at}`,
    });
  }

  /** Guarded timer entry: never overlaps, never throws. */
  private async pass(): Promise<void> {
    if (this.running || this.stopped) return;
    this.running = true;
    try {
      await this.runOnce();
    } catch (err) {
      this.logger.warn("Ops notifier pass failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.running = false;
    }
  }

  /** One evaluation pass. Public so tests drive it directly with a fake clock. */
  public async runOnce(now: number = this.clock()): Promise<void> {
    if (!this.config.enabled || !this.transport) return;

    let snap: { timestamp: number; stale?: boolean; health: HealthSummary };
    try {
      snap = await this.source.snapshot();
    } catch (err) {
      // State untouched: a wedged builder must not read as "everything cleared".
      this.logger.debug("Ops notifier could not read the metrics snapshot", {
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    this.observe(snap.health.alerts, now);
    const transitions = this.collectTransitions(now);

    if (transitions.onset.length || transitions.reminder.length || transitions.clear.length) {
      await this.deliver(transitions, snap.health, now);
    }

    this.maybeHeartbeat(now);
    this.sweep(now);
  }

  private observe(alerts: Alert[], now: number): void {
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
      });
    }

    for (const entry of this.active.values()) {
      if (!present.has(entry.fingerprint)) entry.missedPasses += 1;
    }
  }

  private collectTransitions(now: number): Transitions {
    const out: Transitions = { onset: [], reminder: [], clear: [] };
    const remindMs = this.config.remindHours * HOUR_MS;
    for (const entry of [...this.active.values()]) {
      if (entry.notifiedAt === null) {
        if (entry.missedPasses >= OPS_NOTIFY_CLEAR_PASSES) {
          // A blip that never confirmed: forget it silently.
          this.active.delete(entry.fingerprint);
        } else if (entry.seenPasses >= OPS_NOTIFY_CONFIRM_PASSES && entry.missedPasses === 0) {
          out.onset.push(entry);
        }
        continue;
      }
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
    if (this.sentTimes.length >= OPS_NOTIFY_MAX_SENDS_PER_HOUR) {
      this.suppressed += 1;
      return;
    }
    if (now < this.nextAttemptAt) return;

    const message = this.buildMessage(transitions, health, now);
    const result = await this.transport.send(message);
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

    for (const entry of transitions.onset) {
      entry.notifiedAt = now;
      entry.lastNotifiedAt = now;
    }
    for (const entry of transitions.reminder) entry.lastNotifiedAt = now;
    for (const entry of transitions.clear) this.active.delete(entry.fingerprint);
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
      onset: transitions.onset.length,
      reminder: transitions.reminder.length,
      cleared: transitions.clear.length,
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

  /** Drop rail entries older than the trailing hour. */
  private sweep(now: number): void {
    if (this.sentTimes.length === 0) return;
    const cutoff = now - HOUR_MS;
    this.sentTimes = this.sentTimes.filter((t) => t > cutoff);
  }

  /**
   * Written only on successful sends — a few hundred bytes a few times per
   * incident, never per pass (the box is disk-I/O-bound). Announced entries
   * only: an unconfirmed sighting is not worth surviving a restart.
   */
  private async persistState(now: number): Promise<void> {
    const state: PersistedState = {
      v: 1,
      box: this.box,
      role: this.role,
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
   * Restored entries count as confirmed and present, so a restart during a
   * long incident does not re-page the onset, while an incident the restart
   * FIXED reads as absent from pass one and is announced CLEARED after
   * {@link OPS_NOTIFY_CLEAR_PASSES}.
   */
  private async restoreState(): Promise<void> {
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
      if (parsed.v !== 1 || !Array.isArray(parsed.active)) return;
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

/** "2026-09-30 21:04 UTC" — minute precision is plenty for a page. */
function formatUtc(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

async function defaultHeartbeat(url: string): Promise<void> {
  await fetch(url, { method: "GET", signal: AbortSignal.timeout(10_000) });
}
