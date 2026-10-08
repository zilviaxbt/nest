import type {
  IAlertContactsRepository,
  IAlertNotificationRepository,
  IAlertOutboxRepository,
  IAlertsRepositories,
} from "../database/repositories/PgAlertsRepositories";
import { isDexLiveTailBehind } from "../indexer/dexLivePriority";
import type { IChainClient, ILifecycle, ILogger, IMetaRepository } from "../interfaces";
import { BackgroundWork } from "../lifecycle/BackgroundWork";
import { REDACTED, redactUrlSecret } from "../notify/common";
import {
  DISCORD_FLAG_SUPPRESS_EMBEDS,
  DiscordWebhookClient,
  describeDiscordFailure,
  parseDiscordWebhookUrl,
  type DiscordExecutePayload,
  type DiscordResult,
  type DiscordWebhookRef,
} from "../notify/discordWebhookApi";
import { TelegramBotApi, describeTelegramFailure, type TelegramResult } from "../notify/telegramApi";
import type {
  AlertContact,
  AlertExternalChannel,
  AlertNotification,
  AlertOutboxItem,
  AlertsConfig,
  NestRole,
} from "../types";
import {
  externalOutboxChannels,
  isStaleForExternal,
  type ExternalDispatchOptions,
  type NotificationChannel,
} from "./channels";
import { ContactCrypto, ContactCryptoError, contactDestinationHash, resolveContactCrypto } from "./contactCrypto";
import { resolveExternalChannels } from "./externalChannels";
import { renderDigestText, renderFireText, renderTestText, type RenderFlavor } from "./render";

/**
 * Sends what the fire path (and the api role's test/verify routes) queued in
 * alert_outbox — explorer role only, one instance per process, a 1 s tick on
 * an unref'd timer. Each tick: one read for due rows; nothing due ⇒ done. Due
 * rows ⇒ consult the DEX live-lag gate (dexLivePriority — the live tail always
 * wins; a behind tail skips the tick), claim with FOR UPDATE SKIP LOCKED,
 * render (render.ts) and send through the shared notify clients.
 *
 * Rails (owner rulings U6/U7, design SURFACE 2 item 3):
 *  - The age gate again, at send: a fire whose chain time is more than
 *    ALERTS_EXTERNAL_MAX_AGE_SEC behind this tick's clock is dropped, however
 *    it aged in the queue (the DEX gate held, the explorer crash-looped, a flag
 *    was rolled back and re-enabled). The outbox's durability covers only an
 *    outage that fits inside that window. Tests carry no fire time and are not
 *    age-gated.
 *  - Telegram: 1 message/s per chat, 25/s for the bot; a 429 pauses every
 *    Telegram send for `retryAfterMs`, or for this worker's own backoff when
 *    the platform gave no usable value (never 0).
 *  - Discord: 1 message per 2 s per webhook, at most 4 in flight,
 *    ALERTS_DISCORD_GLOBAL_PER_MIN box-wide; `X-RateLimit-Remaining: 0` holds
 *    that webhook for `Reset-After`; a 429 holds that webhook, or — with
 *    `global: true` — every Discord send.
 *  - At most one message per destination per tick; a destination with more
 *    than DIGEST_AFTER fires queued gets ONE digest for all of them.
 *  - ALERTS_EXTERNAL_PER_OWNER_PER_HOUR messages per wallet (fires and digests;
 *    tests are user-requested and capped by their own route): the overflow is
 *    dropped and its count rides the destination's next message.
 *  - Classification (notify/common NotifyFailureClass): `terminal` suspends
 *    the contact (Telegram: every wallet behind that chat, queues purged);
 *    `rejected` is our own request — dropped and logged, nobody penalised;
 *    `transient` retries after 1 s / 4 s / 16 s, then drops and bumps the
 *    contact's fail streak, which suspends it as `unreachable` at
 *    ALERTS_EXTERNAL_SUSPEND_AFTER_FAILS. A Telegram 401/404 envelope is the
 *    BOT's token failing, not a chat: it drops and pauses, suspends nobody.
 *  - ALERTS_EXTERNAL_DRY_RUN: everything above runs, the send does not; rows
 *    are marked sent with a dry-run note and the text is logged.
 *
 * Waits are never held: a row that must wait is put back with markRetry
 * (`failed` false for pacing and rate limits, so only transient failures spend
 * its retry budget), and the claim lease covers only the one attempt. The
 * per-wallet hour window, the fold counts and the pacing slots live in this
 * process's memory; a restart forgets them (at worst one more hour's budget).
 *
 * Logs carry the wallet, channel, row ids and the clients' redacted failure
 * text — never a bot token, a webhook URL or a chat id.
 */

export const OUTBOX_TICK_MS = 1_000;
/** Rows per claim; with one message per destination per tick, also the per-tick ceiling. */
export const OUTBOX_CLAIM_LIMIT = 100;
/** More than this many fires queued for one destination become one digest. */
export const DIGEST_AFTER = 5;
/** Transient retry delays; the attempt after the last one that fails drops the message. */
export const TRANSIENT_RETRY_DELAYS_SEC = [1, 4, 16] as const;
export const TELEGRAM_PER_CHAT_INTERVAL_MS = 1_000;
export const TELEGRAM_GLOBAL_PER_SEC = 25;
export const TELEGRAM_MAX_IN_FLIGHT = 8;
export const DISCORD_PER_WEBHOOK_INTERVAL_MS = 2_000;
export const DISCORD_MAX_IN_FLIGHT = 4;
/** This worker's own 429 curve when the platform names no wait: 2 s doubling to 5 min. */
export const RATE_LIMIT_BACKOFF_BASE_MS = 2_000;
export const RATE_LIMIT_BACKOFF_MAX_MS = 5 * 60_000;
/** How long Telegram sends stop after the Bot API rejects the bot's own token. */
export const TELEGRAM_BOT_REJECTED_PAUSE_MS = 10 * 60_000;
const OWNER_WINDOW_MS = 3_600_000;
const GATE_ERROR_LOG_INTERVAL_MS = 60_000;
/** At most one age-gate summary line per this interval (a held queue drains in one burst). */
const AGE_GATE_LOG_INTERVAL_MS = 60_000;
export const AGE_GATE_DROP_REASON = "older than the external age gate";

export interface TelegramSender {
  sendMessage(chatId: string, text: string): Promise<TelegramResult<unknown>>;
}

export type DiscordSenderFactory = (ref: DiscordWebhookRef) => {
  execute(payload: DiscordExecutePayload): Promise<DiscordResult<unknown>>;
};

export interface AlertOutboxWorkerDeps {
  readonly outbox: Pick<IAlertOutboxRepository, "hasDue" | "claimDue" | "markSent" | "markDropped" | "markRetry">;
  readonly contacts: Pick<
    IAlertContactsRepository,
    "findActive" | "suspend" | "suspendByDestination" | "recordDelivered" | "bumpFailStreak"
  >;
  readonly notifications: Pick<IAlertNotificationRepository, "getByIds">;
  readonly crypto: ContactCrypto;
  /** The channels this process serves (flag on and configured here); rows for any other are dropped. */
  readonly served: readonly AlertExternalChannel[];
  readonly telegram?: TelegramSender;
  readonly discord?: DiscordSenderFactory;
  /** The DEX live-lag gate: true ⇒ yield this tick. Throwing counts as true. */
  readonly liveTailBehind: () => Promise<boolean>;
  readonly config: Pick<
    AlertsConfig,
    | "externalDryRun"
    | "externalMaxAgeSec"
    | "externalPerOwnerPerHour"
    | "externalSuspendAfterFails"
    | "discordGlobalPerMin"
    | "discordUsername"
    | "discordAvatarUrl"
    | "publicBaseUrl"
  >;
  readonly logger: ILogger;
  readonly nowMs?: () => number;
}

export interface AlertOutboxStats {
  readonly sent: number;
  readonly digests: number;
  readonly dropped: number;
  /** Of `dropped`: fires that aged past ALERTS_EXTERNAL_MAX_AGE_SEC while queued. */
  readonly ageGated: number;
  readonly retried: number;
  readonly capped: number;
  readonly suspended: number;
  readonly yielded: number;
}

/** What one destination sends this tick. */
type Message =
  | { readonly kind: "fire"; readonly rows: readonly AlertOutboxItem[]; readonly notification: AlertNotification }
  | { readonly kind: "digest" | "test"; readonly rows: readonly AlertOutboxItem[] };

interface SendJob {
  readonly channel: AlertExternalChannel;
  readonly owner: string;
  readonly destKey: string;
  /** Pacing key: the destination itself, so two wallets on one chat or webhook share its bucket. */
  readonly paceKey: string;
  readonly contact: AlertContact;
  readonly message: Message;
}

type SendResult =
  | { readonly ok: true; readonly resetAfterMs?: number }
  | {
      readonly ok: false;
      readonly failure: "terminal" | "transient" | "rate-limited" | "rejected";
      readonly detail: string;
      readonly retryAfterMs?: number;
      /** Discord `global: true`. */
      readonly global?: boolean;
      /** The Bot API rejected the bot's own token (Telegram 401/404 envelope). */
      readonly botRejected?: boolean;
      /** Telegram 403: the user blocked the bot. */
      readonly blocked?: boolean;
    };

function paceKeyOf(contact: AlertContact): string {
  return `${contact.channel}#${contact.destinationHash ?? contact.owner}`;
}

function destKeyOf(channel: AlertExternalChannel, owner: string): string {
  return `${channel}:${owner}`;
}

function toSec(ms: number): number {
  return Math.ceil(ms / 1000);
}

/** Run `fn` over `items` with at most `limit` in flight. `fn` must not throw. */
async function runLimited<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next];
      next += 1;
      await fn(item);
    }
  });
  await Promise.all(lanes);
}

export class AlertOutboxWorker implements ILifecycle {
  private readonly logger: ILogger;
  private readonly nowMs: () => number;
  private readonly served: ReadonlySet<AlertExternalChannel>;
  private running = false;
  private ticking = false;
  private timer: NodeJS.Timeout | undefined;
  /** The drain in flight, for stop() to wait on. */
  private readonly background = new BackgroundWork();
  private yielding = false;
  private lastGateErrorLogAt = 0;

  /** Earliest next send per destination (pacing, Reset-After, per-webhook 429), by pace key. */
  private readonly destNext = new Map<string, number>();
  /** Channel-wide holds: a Telegram 429, a Discord global 429, a rejected bot token. */
  private readonly pausedUntil: Record<AlertExternalChannel, number> = { TELEGRAM: 0, DISCORD: 0 };
  /** Consecutive 429s without a usable wait, per channel — this worker's own curve. */
  private readonly rateBackoffStreak: Record<AlertExternalChannel, number> = { TELEGRAM: 0, DISCORD: 0 };
  /** Send timestamps inside each channel's global window. */
  private readonly globalWindow: Record<AlertExternalChannel, number[]> = { TELEGRAM: [], DISCORD: [] };
  /** Message timestamps per wallet inside the hour window. */
  private readonly ownerWindow = new Map<string, number[]>();
  /** Messages the hourly cap dropped per destination since its last send. */
  private readonly folded = new Map<string, number>();
  private counters = { sent: 0, digests: 0, dropped: 0, ageGated: 0, retried: 0, capped: 0, suspended: 0, yielded: 0 };
  private ageGatedSinceLog = 0;
  private oldestAgeGatedSec = 0;
  private lastAgeGateLogAt = 0;

  constructor(private readonly deps: AlertOutboxWorkerDeps) {
    this.logger = deps.logger.child("alert-outbox");
    this.nowMs = deps.nowMs ?? Date.now;
    this.served = new Set(deps.served);
  }

  public async start(): Promise<void> {
    this.running = true;
    this.background.reset();
    this.logger.info("started", {
      channels: [...this.served],
      dryRun: this.deps.config.externalDryRun,
      perOwnerPerHour: this.deps.config.externalPerOwnerPerHour,
    });
    this.schedule();
  }

  /** Resolves once the drain in flight has settled the rows it claimed (sent, deferred or dropped). */
  public async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    await this.background.settle();
  }

  public stats(): AlertOutboxStats {
    return { ...this.counters };
  }

  private schedule(): void {
    if (!this.running) return;
    this.timer = setTimeout(() => {
      this.background.run(() => this.tick().finally(() => this.schedule()));
    }, OUTBOX_TICK_MS);
    this.timer.unref?.();
  }

  /** One drain. Public so tests drive it without timers. Never throws. */
  public async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const now = this.nowMs();
      if (!(await this.deps.outbox.hasDue(Math.floor(now / 1000)))) return;
      if (await this.tailBehind(now)) return;
      const rows = await this.deps.outbox.claimDue(OUTBOX_CLAIM_LIMIT, Math.floor(now / 1000));
      if (rows.length) await this.drain(rows, now);
    } catch (err) {
      // Claimed rows not yet settled stay leased and come due again.
      this.background.logFailure(this.logger, "warn", "Outbox tick failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.ticking = false;
    }
  }

  private async tailBehind(now: number): Promise<boolean> {
    let behind: boolean;
    try {
      behind = await this.deps.liveTailBehind();
    } catch (err) {
      behind = true;
      if (now - this.lastGateErrorLogAt >= GATE_ERROR_LOG_INTERVAL_MS) {
        this.lastGateErrorLogAt = now;
        this.logger.warn("Live-lag probe failed — outbox waits", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (behind) {
      this.counters.yielded += 1;
      if (!this.yielding) {
        this.yielding = true;
        this.logger.info("paused — yielding to the DEX live tail");
      }
      return true;
    }
    if (this.yielding) {
      this.yielding = false;
      this.logger.info("resumed — DEX live lag within budget");
    }
    return false;
  }

  private async drain(rows: readonly AlertOutboxItem[], now: number): Promise<void> {
    this.sweep(now);
    const fireIds = rows.filter((r) => r.kind === "fire" && r.notificationId !== null).map((r) => r.notificationId as number);
    const notifications = new Map((await this.deps.notifications.getByIds(fireIds)).map((n) => [n.id, n]));

    const groups = new Map<string, AlertOutboxItem[]>();
    for (const row of rows) {
      const key = destKeyOf(row.channel, row.owner);
      const list = groups.get(key);
      if (list) list.push(row);
      else groups.set(key, [row]);
    }

    const jobs: SendJob[] = [];
    for (const [destKey, group] of groups) {
      const job = await this.plan(destKey, group, notifications, now);
      if (job) jobs.push(job);
    }
    this.logAgeGate(now);
    await Promise.all([
      runLimited(
        jobs.filter((j) => j.channel === "TELEGRAM"),
        TELEGRAM_MAX_IN_FLIGHT,
        (job) => this.send(job, now),
      ),
      runLimited(
        jobs.filter((j) => j.channel === "DISCORD"),
        DISCORD_MAX_IN_FLIGHT,
        (job) => this.send(job, now),
      ),
    ]);
  }

  /**
   * Settle everything in one destination's group that is NOT sent this tick
   * (dropped or put back), and return the one message that is, if any.
   */
  private async plan(
    destKey: string,
    group: readonly AlertOutboxItem[],
    notifications: ReadonlyMap<number, AlertNotification>,
    now: number,
  ): Promise<SendJob | null> {
    const { channel, owner } = group[0];
    if (!this.served.has(channel)) {
      await this.dropAll(group, `${channel} is not served by this process`);
      return null;
    }

    // Before the pause and the contact read: a queue held for hours drains as
    // drops without a contact lookup per destination.
    const nowSec = Math.floor(now / 1000);
    const fires: Array<{ row: AlertOutboxItem; notification: AlertNotification }> = [];
    const tests: AlertOutboxItem[] = [];
    for (const row of group) {
      if (row.kind === "test") tests.push(row);
      else if (row.kind === "fire") {
        const notification = row.notificationId === null ? undefined : notifications.get(row.notificationId);
        if (!notification) await this.drop(row, "notification no longer exists");
        else if (isStaleForExternal(notification.firedAt, nowSec, this.deps.config.externalMaxAgeSec)) {
          await this.dropAgeGated(row, nowSec - notification.firedAt);
        } else fires.push({ row, notification });
      } else {
        // Verification codes are stored hashed; the outbox row carries no
        // plaintext to render, so a verify row is our own request and is refused.
        await this.drop(row, `${row.kind} rows are not rendered by this worker`);
      }
    }
    if (!fires.length && !tests.length) return null;
    const live = [...fires.map((f) => f.row), ...tests];

    if (this.pausedUntil[channel] > now) {
      await this.deferAll(live, this.pausedUntil[channel], `waiting: ${channel} paused`);
      return null;
    }
    const contact = await this.deps.contacts.findActive(owner, channel);
    if (!contact) {
      this.folded.delete(destKey);
      await this.dropAll(live, "no deliverable contact");
      return null;
    }

    const paceKey = paceKeyOf(contact);
    const slot = this.destNext.get(paceKey) ?? 0;
    if (slot > now) {
      await this.deferAll(live, slot, "waiting: destination pacing");
      return null;
    }

    let message: Message | null;
    let rest: AlertOutboxItem[];
    if (fires.length > 0 && !this.ownerBudgetLeft(owner, now)) {
      // Over the hour: every fire in hand is dropped and folded into the
      // destination's next message.
      for (const { row } of fires) await this.drop(row, "per-wallet hourly cap");
      this.counters.capped += fires.length;
      this.folded.set(destKey, (this.folded.get(destKey) ?? 0) + fires.length);
      fires.length = 0;
    }
    if (fires.length > DIGEST_AFTER) {
      message = { kind: "digest", rows: fires.map((f) => f.row) };
      rest = tests;
    } else {
      const ordered: Array<{ id: number; message: Message }> = [
        ...fires.map((f) => ({
          id: f.row.id,
          message: { kind: "fire" as const, rows: [f.row], notification: f.notification },
        })),
        ...tests.map((t) => ({ id: t.id, message: { kind: "test" as const, rows: [t] } })),
      ];
      ordered.sort((a, b) => a.id - b.id);
      message = ordered[0]?.message ?? null;
      rest = ordered.slice(1).flatMap((o) => [...o.message.rows]);
    }
    if (!message) return null;

    const globalSlot = this.globalSlot(channel, now);
    if (globalSlot > now) {
      await this.deferAll([...message.rows, ...rest], globalSlot, `waiting: ${channel} global rate`);
      return null;
    }

    this.globalWindow[channel].push(now);
    if (message.kind !== "test") this.reserveOwner(owner, now);
    const nextSlot = now + (channel === "TELEGRAM" ? TELEGRAM_PER_CHAT_INTERVAL_MS : DISCORD_PER_WEBHOOK_INTERVAL_MS);
    this.destNext.set(paceKey, nextSlot);
    await this.deferAll(rest, nextSlot, "waiting: destination pacing");
    return { channel, owner, destKey, paceKey, contact, message };
  }

  /** Render, send (or log, in dry run) and settle one message. Never throws. */
  private async send(job: SendJob, now: number): Promise<void> {
    const { channel, owner, destKey, contact, message } = job;
    try {
      const flavor: RenderFlavor = channel === "TELEGRAM" ? "telegram" : "discord";
      const options = {
        flavor,
        ...(this.deps.config.publicBaseUrl ? { baseUrl: this.deps.config.publicBaseUrl } : {}),
        ...(this.folded.get(destKey) ? { suppressed: this.folded.get(destKey) } : {}),
      };
      const text =
        message.kind === "fire"
          ? renderFireText(message.notification.condition, message.notification.payload, options)
          : message.kind === "test"
            ? renderTestText(owner, options)
            : renderDigestText(message.rows.length, options);

      let destination: string;
      try {
        destination = this.deps.crypto.decodeDestination(owner, channel, contact.destination).plaintext;
      } catch (err) {
        const code = err instanceof ContactCryptoError ? err.code : "error";
        this.releaseOwner(owner, message);
        await this.dropAll(message.rows, `stored destination did not open (${code})`);
        this.logger.warn("Stored destination did not open — dropped", { owner, channel, code });
        return;
      }

      if (this.deps.config.externalDryRun) {
        this.logger.info("Dry run — external alert rendered, not sent", {
          owner,
          channel,
          kind: message.kind,
          rows: message.rows.map((r) => r.id),
          text,
        });
        for (const row of message.rows) await this.deps.outbox.markSent(row.id, "dry run — not sent");
        this.counters.sent += 1;
        if (message.kind === "digest") this.counters.digests += 1;
        this.folded.delete(destKey);
        return;
      }

      const result = channel === "TELEGRAM" ? await this.sendTelegram(destination, text) : await this.sendDiscord(destination, text);
      await this.settle(job, result, destination, now);
    } catch (err) {
      // A settle write failed mid-way: the rows stay leased and come due again.
      this.logger.warn("Outbox send failed unexpectedly", {
        owner,
        channel,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async sendTelegram(chatId: string, text: string): Promise<SendResult> {
    if (!this.deps.telegram) return { ok: false, failure: "rejected", detail: "no Telegram client" };
    const result = await this.deps.telegram.sendMessage(chatId, text);
    if (result.ok) return { ok: true };
    const botRejected = result.failure === "terminal" && (result.errorCode === 401 || result.errorCode === 404);
    // The client already took the token out; the chat id comes out here.
    const detail = chatId.length >= 5 ? describeTelegramFailure(result).split(chatId).join(REDACTED) : describeTelegramFailure(result);
    return {
      ok: false,
      failure: result.failure,
      detail,
      ...(result.retryAfterMs !== undefined ? { retryAfterMs: result.retryAfterMs } : {}),
      ...(botRejected ? { botRejected } : {}),
      ...(result.errorCode === 403 ? { blocked: true } : {}),
    };
  }

  private async sendDiscord(url: string, text: string): Promise<SendResult> {
    const ref = parseDiscordWebhookUrl(url);
    if (!ref) return { ok: false, failure: "rejected", detail: "stored destination is not a Discord webhook URL" };
    if (!this.deps.discord) return { ok: false, failure: "rejected", detail: "no Discord client" };
    const payload: DiscordExecutePayload = {
      content: text,
      username: this.deps.config.discordUsername,
      ...(this.deps.config.discordAvatarUrl ? { avatarUrl: this.deps.config.discordAvatarUrl } : {}),
      flags: DISCORD_FLAG_SUPPRESS_EMBEDS,
    };
    const result = await this.deps.discord(ref).execute(payload);
    if (result.ok) {
      const exhausted = result.rateLimit.remaining === 0 && result.rateLimit.resetAfterMs !== undefined;
      return exhausted ? { ok: true, resetAfterMs: result.rateLimit.resetAfterMs } : { ok: true };
    }
    return {
      ok: false,
      failure: result.failure,
      // The client already took the token out; the rest of the URL comes out here.
      detail: redactUrlSecret(describeDiscordFailure(result), url),
      ...(result.retryAfterMs !== undefined ? { retryAfterMs: result.retryAfterMs } : {}),
      ...(result.rateLimit.global ? { global: true } : {}),
    };
  }

  private async settle(job: SendJob, result: SendResult, destination: string, now: number): Promise<void> {
    const { channel, owner, destKey, paceKey, contact, message } = job;
    const nowSec = Math.floor(now / 1000);
    if (result.ok) {
      for (const row of message.rows) await this.deps.outbox.markSent(row.id);
      this.counters.sent += 1;
      if (message.kind === "digest") this.counters.digests += 1;
      this.folded.delete(destKey);
      this.rateBackoffStreak[channel] = 0;
      if (result.resetAfterMs !== undefined) {
        this.destNext.set(paceKey, Math.max(this.destNext.get(paceKey) ?? 0, now + result.resetAfterMs));
      }
      await this.deps.contacts.recordDelivered(owner, channel, nowSec);
      return;
    }

    this.releaseOwner(owner, message);
    switch (result.failure) {
      case "rate-limited": {
        const wait = this.rateLimitWait(channel, result.retryAfterMs);
        const until = now + wait;
        if (channel === "DISCORD" && !result.global) {
          this.destNext.set(paceKey, Math.max(this.destNext.get(paceKey) ?? 0, until));
        } else {
          this.pausedUntil[channel] = Math.max(this.pausedUntil[channel], until);
        }
        await this.deferAll(message.rows, until, `rate limited: ${result.detail}`);
        this.logger.info("Rate limited — holding", {
          channel,
          scope: channel === "DISCORD" && !result.global ? "webhook" : "channel",
          waitMs: wait,
        });
        return;
      }
      case "terminal": {
        if (result.botRejected) {
          this.pausedUntil.TELEGRAM = now + TELEGRAM_BOT_REJECTED_PAUSE_MS;
          await this.dropAll(message.rows, `bot token rejected: ${result.detail}`);
          this.logger.error("Telegram rejected the bot's own token — sends paused, no contact touched", {
            detail: result.detail,
            pauseMs: TELEGRAM_BOT_REJECTED_PAUSE_MS,
          });
          return;
        }
        const reason = channel === "TELEGRAM" && result.blocked ? "blocked" : "revoked";
        if (channel === "TELEGRAM") {
          // One chat may serve several wallets: suspend (and purge) them all.
          const hash = contact.destinationHash ?? contactDestinationHash(destination);
          const hit = await this.deps.contacts.suspendByDestination(hash, reason, nowSec);
          this.counters.suspended += hit.length;
          for (const h of hit) this.folded.delete(destKeyOf(channel, h.owner));
        } else if (await this.deps.contacts.suspend(owner, channel, reason, nowSec)) {
          this.counters.suspended += 1;
        }
        this.folded.delete(destKey);
        this.destNext.delete(paceKey);
        await this.dropAll(message.rows, `destination refused: ${result.detail}`);
        this.logger.warn("Destination refused for good — contact suspended", {
          owner,
          channel,
          reason,
          detail: result.detail,
        });
        return;
      }
      case "rejected": {
        await this.dropAll(message.rows, `rejected: ${result.detail}`);
        this.logger.warn("Platform rejected our request — dropped, destination not penalised", {
          owner,
          channel,
          kind: message.kind,
          detail: result.detail,
        });
        return;
      }
      case "transient": {
        const failures = Math.max(...message.rows.map((r) => r.failures)) + 1;
        if (failures <= TRANSIENT_RETRY_DELAYS_SEC.length) {
          const until = now + TRANSIENT_RETRY_DELAYS_SEC[failures - 1] * 1000;
          this.destNext.set(paceKey, Math.max(this.destNext.get(paceKey) ?? 0, until));
          for (const row of message.rows) {
            await this.deps.outbox.markRetry(row.id, toSec(until), `transient: ${result.detail}`, true);
          }
          this.counters.retried += message.rows.length;
          return;
        }
        await this.dropAll(message.rows, `gave up after ${failures} attempts: ${result.detail}`);
        const streak = await this.deps.contacts.bumpFailStreak(
          owner,
          channel,
          nowSec,
          this.deps.config.externalSuspendAfterFails,
        );
        if (streak?.suspended) {
          this.counters.suspended += 1;
          this.folded.delete(destKey);
          this.logger.warn("Destination unreachable — contact suspended", {
            owner,
            channel,
            failStreak: streak.failStreak,
          });
        }
        return;
      }
    }
  }

  /** The platform's wait when it named one (> 0), else this worker's doubling curve. */
  private rateLimitWait(channel: AlertExternalChannel, retryAfterMs: number | undefined): number {
    if (retryAfterMs !== undefined && retryAfterMs > 0) {
      this.rateBackoffStreak[channel] = 0;
      return retryAfterMs;
    }
    const streak = this.rateBackoffStreak[channel];
    this.rateBackoffStreak[channel] = streak + 1;
    return Math.min(RATE_LIMIT_BACKOFF_MAX_MS, RATE_LIMIT_BACKOFF_BASE_MS * 2 ** streak);
  }

  /** When the channel's global budget next has room (≤ now ⇒ now). */
  private globalSlot(channel: AlertExternalChannel, now: number): number {
    const span = channel === "TELEGRAM" ? 1_000 : 60_000;
    const limit = channel === "TELEGRAM" ? TELEGRAM_GLOBAL_PER_SEC : Math.max(1, this.deps.config.discordGlobalPerMin);
    const window = this.globalWindow[channel].filter((t) => now - t < span);
    this.globalWindow[channel] = window;
    return window.length < limit ? now : window[window.length - limit] + span;
  }

  private ownerBudgetLeft(owner: string, now: number): boolean {
    const window = (this.ownerWindow.get(owner) ?? []).filter((t) => now - t < OWNER_WINDOW_MS);
    if (window.length) this.ownerWindow.set(owner, window);
    else this.ownerWindow.delete(owner);
    return window.length < this.deps.config.externalPerOwnerPerHour;
  }

  private reserveOwner(owner: string, now: number): void {
    const window = this.ownerWindow.get(owner) ?? [];
    window.push(now);
    this.ownerWindow.set(owner, window);
  }

  /** Give back the hour slot a message that was not delivered had reserved. */
  private releaseOwner(owner: string, message: Message): void {
    if (message.kind === "test") return;
    const window = this.ownerWindow.get(owner);
    window?.pop();
  }

  /** Drop expired pacing slots and empty hour windows (bounded memory). */
  private sweep(now: number): void {
    for (const [key, at] of this.destNext) if (at <= now) this.destNext.delete(key);
    for (const owner of [...this.ownerWindow.keys()]) this.ownerBudgetLeft(owner, now);
  }

  private async drop(row: AlertOutboxItem, reason: string): Promise<boolean> {
    const dropped = await this.deps.outbox.markDropped(row.id, reason);
    if (dropped) this.counters.dropped += 1;
    return dropped;
  }

  private async dropAgeGated(row: AlertOutboxItem, ageSec: number): Promise<void> {
    if (!(await this.drop(row, AGE_GATE_DROP_REASON))) return;
    this.counters.ageGated += 1;
    this.ageGatedSinceLog += 1;
    this.oldestAgeGatedSec = Math.max(this.oldestAgeGatedSec, ageSec);
  }

  private logAgeGate(now: number): void {
    if (this.ageGatedSinceLog === 0 || now - this.lastAgeGateLogAt < AGE_GATE_LOG_INTERVAL_MS) return;
    this.logger.info("Queued fires aged past the external age gate — dropped, not sent (inbox unaffected)", {
      dropped: this.ageGatedSinceLog,
      totalDropped: this.counters.ageGated,
      oldestAgeSec: this.oldestAgeGatedSec,
      maxAgeSec: this.deps.config.externalMaxAgeSec,
    });
    this.ageGatedSinceLog = 0;
    this.oldestAgeGatedSec = 0;
    this.lastAgeGateLogAt = now;
  }

  private async dropAll(rows: readonly AlertOutboxItem[], reason: string): Promise<void> {
    for (const row of rows) await this.drop(row, reason);
  }

  private async deferAll(rows: readonly AlertOutboxItem[], untilMs: number, reason: string): Promise<void> {
    for (const row of rows) await this.deps.outbox.markRetry(row.id, toSec(untilMs), reason, false);
  }
}

/** Everything the explorer role wires for external delivery. */
export interface ExternalDelivery {
  /** Enqueue-only channels for the dispatcher; empty with both flags off. */
  readonly channels: NotificationChannel[];
  readonly dispatch: ExternalDispatchOptions;
  /** Undefined when this process serves no channel: nothing is constructed, nothing runs. */
  readonly worker: AlertOutboxWorker | undefined;
  /** The DEX live-lag gate, for the pruner's delivery drains. */
  readonly liveTailBehind: () => Promise<boolean>;
}

export function buildExternalDelivery(args: {
  readonly config: AlertsConfig;
  readonly role: NestRole;
  readonly repos: IAlertsRepositories;
  readonly client: IChainClient;
  readonly dexMeta: IMetaRepository;
  readonly logger: ILogger;
}): ExternalDelivery {
  const { config, role, repos, client, dexMeta, logger } = args;
  const availability = resolveExternalChannels(config, role);
  const liveTailBehind = (): Promise<boolean> => isDexLiveTailBehind(client, dexMeta);
  const served = (["TELEGRAM", "DISCORD"] as const).filter((c) => availability[c].available);
  const dispatch: ExternalDispatchOptions = { contacts: repos.contacts, maxAgeSec: config.externalMaxAgeSec };
  const channels = externalOutboxChannels(availability, repos.outbox, config);
  if (!served.length) return { channels, dispatch, worker: undefined, liveTailBehind };
  const { crypto } = resolveContactCrypto({ key: config.contactKey, prevKey: config.contactKeyPrev });
  const worker = new AlertOutboxWorker({
    outbox: repos.outbox,
    contacts: repos.contacts,
    notifications: repos.notifications,
    crypto,
    served,
    ...(availability.TELEGRAM.available && config.telegramBotToken
      ? { telegram: new TelegramBotApi(config.telegramBotToken) }
      : {}),
    ...(availability.DISCORD.available ? { discord: (ref: DiscordWebhookRef) => new DiscordWebhookClient(ref) } : {}),
    liveTailBehind,
    config,
    logger,
  });
  return { channels, dispatch, worker, liveTailBehind };
}
