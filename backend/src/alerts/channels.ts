import type {
  IAlertContactsRepository,
  IAlertOutboxRepository,
} from "../database/repositories/PgAlertsRepositories";
import type { ILogger } from "../interfaces";
import type {
  AlertChannel,
  AlertContact,
  AlertExternalChannel,
  AlertNotification,
  AlertRule,
  AlertsConfig,
  DeliveryStatus,
} from "../types";
import type { ExternalChannelAvailability } from "./externalChannels";

/**
 * Delivery channels for fired alerts (docs/nest-alerts-architecture.md §6).
 *
 * The inbox row IS the fire — `IAlertNotificationRepository.fire()` inserts it
 * inside the fire transaction, so {@link InboxChannel} is channel 0: always on,
 * already delivered by the time the dispatcher runs. Email/SMS are real classes
 * but config-gated stubs until the owner has a provider: absent credentials
 * mean the channel reports `disabled` and the dispatcher skips it WITHOUT
 * error (the no-treasury⇒NO_FEE refuse-to-guess pattern). When a provider
 * exists: set the env credentials + implement one `send()` body + surface the
 * contact UI. Nothing else moves.
 *
 * Telegram and Discord are CONTACT-driven (owner ruling U5): a wallet's
 * deliverable contact on an available channel receives every fire of that
 * wallet, and `rule.channels` stays {INBOX} — linking never writes it. Their
 * channels only ENQUEUE a durable outbox row; AlertOutboxWorker sends.
 */

export type { DeliveryStatus };

export interface DeliveryResult {
  readonly channel: AlertChannel;
  readonly status: DeliveryStatus;
  readonly detail?: string;
}

export interface NotificationChannel {
  readonly name: AlertChannel;
  deliver(
    notification: AlertNotification,
    rule: AlertRule,
    contact?: AlertContact,
  ): Promise<DeliveryResult>;
}

/**
 * Channel 0 — the inbox. The insert already happened inside the fire
 * transaction (that is what makes a fire atomic with its dedup/cooldown
 * bookkeeping), so delivering here is an acknowledgement, not a write.
 */
export class InboxChannel implements NotificationChannel {
  public readonly name = "INBOX" as const;

  public async deliver(): Promise<DeliveryResult> {
    return { channel: "INBOX", status: "delivered" };
  }
}

/**
 * Shared shape of the two provider stubs: fully wired into the dispatcher, but
 * `send()` does not exist yet. Disabled (flag off or credentials missing) ⇒
 * `disabled`; enabled ⇒ log the missing implementation ONCE and report
 * `skipped` — never throw, never block the inbox.
 */
abstract class ProviderStubChannel implements NotificationChannel {
  private warnedOnce = false;

  protected constructor(
    public readonly name: AlertChannel,
    private readonly enabled: boolean,
    private readonly logger: ILogger,
  ) {}

  public async deliver(): Promise<DeliveryResult> {
    if (!this.enabled) return { channel: this.name, status: "disabled" };
    if (!this.warnedOnce) {
      this.warnedOnce = true;
      // TODO(provider): implement send() against the configured provider URL/key.
      this.logger.warn("Channel enabled but no provider send() is implemented yet — skipping", {
        channel: this.name,
      });
    }
    return { channel: this.name, status: "skipped", detail: "provider send() not implemented" };
  }
}

/** Email — enabled only when the flag AND both provider credentials are set. */
export class EmailChannel extends ProviderStubChannel {
  constructor(config: AlertsConfig, logger: ILogger) {
    super(
      "EMAIL",
      config.emailEnabled && Boolean(config.emailProviderUrl) && Boolean(config.emailProviderKey),
      logger.child("alerts"),
    );
  }
}

/** SMS — enabled only when the flag AND both provider credentials are set. */
export class SmsChannel extends ProviderStubChannel {
  constructor(config: AlertsConfig, logger: ILogger) {
    super(
      "SMS",
      config.smsEnabled && Boolean(config.smsProviderUrl) && Boolean(config.smsProviderKey),
      logger.child("alerts"),
    );
  }
}

// ----------------------------- external channels -----------------------------

const EXTERNAL_CHANNELS: ReadonlySet<AlertChannel> = new Set<AlertChannel>(["TELEGRAM", "DISCORD"]);

export function isExternalChannel(name: AlertChannel): name is AlertExternalChannel {
  return EXTERNAL_CHANNELS.has(name);
}

/**
 * The AGE GATE: a fire whose chain time is more than `maxAgeSec` behind the
 * wall clock never leaves for an external channel. After a node freeze the
 * evaluator replays millions of blocks; every replayed fire still lands in the
 * inbox, but none of them may reach a phone. Exactly `maxAgeSec` old is fresh.
 * Checked at enqueue here and again at send (AlertOutboxWorker), so a fire
 * that ages while queued is dropped, not sent late.
 */
export function isStaleForExternal(firedAtSec: number, nowSec: number, maxAgeSec: number): boolean {
  return nowSec - firedAtSec > maxAgeSec;
}

/** The predicate the repository's CONTACT_DELIVERABLE spells in SQL, in memory. */
export function isDeliverableContact(contact: AlertContact): boolean {
  return contact.verified && contact.enabled && contact.suspendedAt === null;
}

/**
 * Telegram/Discord on the fire path: age-gate, then ENQUEUE one outbox row and
 * return `queued`. Nothing here talks to a platform — a rate-limited or dead
 * destination can never hold the evaluator's pass.
 */
export class ExternalOutboxChannel implements NotificationChannel {
  constructor(
    public readonly name: AlertExternalChannel,
    private readonly outbox: Pick<IAlertOutboxRepository, "enqueue">,
    private readonly maxAgeSec: number,
    private readonly nowMs: () => number = Date.now,
  ) {}

  public async deliver(
    notification: AlertNotification,
    _rule: AlertRule,
    contact?: AlertContact,
  ): Promise<DeliveryResult> {
    if (!contact || contact.channel !== this.name || !isDeliverableContact(contact)) {
      return { channel: this.name, status: "skipped", detail: "no deliverable contact" };
    }
    const nowSec = Math.floor(this.nowMs() / 1000);
    if (isStaleForExternal(notification.firedAt, nowSec, this.maxAgeSec)) {
      return { channel: this.name, status: "skipped", detail: "older than the external age gate" };
    }
    await this.outbox.enqueue({
      notificationId: notification.id,
      owner: notification.owner,
      channel: this.name,
      kind: "fire",
      now: nowSec,
    });
    return { channel: this.name, status: "queued" };
  }
}

export class TelegramChannel extends ExternalOutboxChannel {
  constructor(outbox: Pick<IAlertOutboxRepository, "enqueue">, config: AlertsConfig, nowMs?: () => number) {
    super("TELEGRAM", outbox, config.externalMaxAgeSec, nowMs);
  }
}

export class DiscordChannel extends ExternalOutboxChannel {
  constructor(outbox: Pick<IAlertOutboxRepository, "enqueue">, config: AlertsConfig, nowMs?: () => number) {
    super("DISCORD", outbox, config.externalMaxAgeSec, nowMs);
  }
}

/** The enqueue-only channels THIS process can serve (flag on and configured). */
export function externalOutboxChannels(
  availability: ExternalChannelAvailability,
  outbox: Pick<IAlertOutboxRepository, "enqueue">,
  config: AlertsConfig,
): NotificationChannel[] {
  return [
    ...(availability.TELEGRAM.available ? [new TelegramChannel(outbox, config)] : []),
    ...(availability.DISCORD.available ? [new DiscordChannel(outbox, config)] : []),
  ];
}

/**
 * Which external channels one fire goes to, given the owner's contacts:
 * INBOX is implicit; every deliverable contact on a registered channel, unless
 * the rule names external channels itself (the v1.1 per-rule path), in which
 * case only those — intersected with the contacts. A stored `NONE` means
 * inbox-only (reserved for v1.1). v1 rules are {INBOX}: contact-driven.
 */
export function selectExternalContacts(
  rule: AlertRule,
  contacts: readonly AlertContact[],
  registered: ReadonlySet<AlertExternalChannel>,
): AlertContact[] {
  const named = rule.channels as readonly string[];
  if (named.includes("NONE")) return [];
  const explicit = rule.channels.filter(isExternalChannel);
  return contacts.filter(
    (c) =>
      isExternalChannel(c.channel) &&
      registered.has(c.channel) &&
      isDeliverableContact(c) &&
      (explicit.length === 0 || explicit.includes(c.channel)),
  );
}

export interface ExternalDispatchOptions {
  /** One lookup per pass over the owners that fired. */
  readonly contacts: Pick<IAlertContactsRepository, "listActiveByOwners">;
  /** ALERTS_EXTERNAL_MAX_AGE_SEC. */
  readonly maxAgeSec: number;
  readonly nowMs?: () => number;
  /** How long an owner's contact set is reused; default 60 s. */
  readonly memoTtlMs?: number;
}

/**
 * Contact memo lifetime. A wallet that links (or unlinks) a destination may
 * miss — or still be sent — fires for up to this long, because the owner's
 * previous answer (including "no contacts") is reused. The worker re-reads the
 * contact before every send, so an unlinked destination is never sent to.
 */
export const CONTACT_MEMO_TTL_MS = 60_000;

/** At most one age-gate summary line per this interval (a replay fires for hours). */
const AGE_GATE_LOG_INTERVAL_MS = 60_000;

interface PendingFire {
  readonly notification: AlertNotification;
  readonly rule: AlertRule;
}

/** Counters since process start — the age gate's metric. */
export interface ExternalDispatchStats {
  /** Fires that skipped external delivery for age. */
  readonly ageGated: number;
  /** Outbox rows enqueued. */
  readonly queued: number;
  /** Contact lookups issued (one per pass at most). */
  readonly lookups: number;
}

/**
 * Drains a fired notification through the rule's channels AFTER the inbox
 * insert committed. INBOX is implicit (channel 0 — see above); the remaining
 * channels are best-effort: a failing/disabled provider never affects the fire
 * or the other channels.
 *
 * External (Telegram/Discord) delivery is deferred to {@link flush}, which the
 * evaluator calls once at the end of each pass: one contact lookup for the
 * owners that fired (memoised for CONTACT_MEMO_TTL_MS), then one enqueue per
 * fire per effective channel. With no external channel registered — both
 * flags off, or neither configured — `dispatch` is exactly the inbox+stub loop
 * it always was and `flush` does nothing.
 */
export class ChannelDispatcher {
  private readonly logger: ILogger;
  private readonly byName = new Map<AlertChannel, NotificationChannel>();
  private readonly external = new Map<AlertExternalChannel, NotificationChannel>();
  private readonly options: ExternalDispatchOptions | undefined;
  private readonly nowMs: () => number;
  private readonly memoTtlMs: number;
  private pending: PendingFire[] = [];
  private readonly memo = new Map<string, { contacts: AlertContact[]; at: number }>();
  private counters = { ageGated: 0, queued: 0, lookups: 0 };
  private ageGatedSinceLog = 0;
  private lastAgeGateLogAt = 0;

  constructor(channels: NotificationChannel[], logger: ILogger, external?: ExternalDispatchOptions) {
    this.logger = logger.child("alerts");
    for (const channel of channels) {
      this.byName.set(channel.name, channel);
      if (isExternalChannel(channel.name)) this.external.set(channel.name, channel);
    }
    this.options = external;
    this.nowMs = external?.nowMs ?? Date.now;
    this.memoTtlMs = external?.memoTtlMs ?? CONTACT_MEMO_TTL_MS;
  }

  /** True when this process delivers to at least one external channel. */
  public get externalActive(): boolean {
    return this.options !== undefined && this.external.size > 0;
  }

  public stats(): ExternalDispatchStats {
    return { ...this.counters };
  }

  /** Deliver `notification` on every non-inbox channel the rule asks for. */
  public async dispatch(notification: AlertNotification, rule: AlertRule): Promise<DeliveryResult[]> {
    const externalActive = this.externalActive;
    const results: DeliveryResult[] = [];
    for (const name of rule.channels) {
      if (name === "INBOX") continue; // channel 0 — the fire itself
      // Contact-driven channels go through flush(), never through the rule.
      if (externalActive && isExternalChannel(name)) continue;
      const channel = this.byName.get(name);
      if (!channel) {
        // Unknown value in a stored rule (e.g. reserved WEB_PUSH) — data, not a
        // crash. Report and move on.
        results.push({ channel: name, status: "disabled", detail: "no such channel" });
        continue;
      }
      try {
        results.push(await channel.deliver(notification, rule));
      } catch (err) {
        // Channels must not throw, but a future send() body might — contain it.
        this.logger.warn("Channel delivery failed", {
          channel: name,
          ruleId: rule.id,
          error: err instanceof Error ? err.message : String(err),
        });
        results.push({
          channel: name,
          status: "failed",
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (externalActive) this.pending.push({ notification, rule });
    return results;
  }

  /**
   * Enqueue the external sends of every fire dispatched since the last flush.
   * Never throws: a failed lookup or enqueue costs those external messages,
   * never the inbox rows (already committed) or the evaluator's pass.
   */
  public async flush(): Promise<DeliveryResult[]> {
    if (!this.pending.length || !this.options) return [];
    const batch = this.pending;
    this.pending = [];
    const now = this.nowMs();
    const nowSec = Math.floor(now / 1000);

    // Age gate first: a replaying evaluator costs no contact lookup at all.
    const fresh: PendingFire[] = [];
    let oldestAgeSec = 0;
    for (const fire of batch) {
      if (isStaleForExternal(fire.notification.firedAt, nowSec, this.options.maxAgeSec)) {
        oldestAgeSec = Math.max(oldestAgeSec, nowSec - fire.notification.firedAt);
        this.ageGatedSinceLog += 1;
        this.counters.ageGated += 1;
      } else {
        fresh.push(fire);
      }
    }
    this.logAgeGate(now, oldestAgeSec);
    if (!fresh.length) return [];

    const contactsByOwner = await this.contactsFor(fresh.map((f) => f.notification.owner), now);
    const registered = new Set(this.external.keys());
    const results: DeliveryResult[] = [];
    for (const { notification, rule } of fresh) {
      const contacts = contactsByOwner.get(notification.owner) ?? [];
      for (const contact of selectExternalContacts(rule, contacts, registered)) {
        const channel = this.external.get(contact.channel as AlertExternalChannel);
        if (!channel) continue;
        try {
          const result = await channel.deliver(notification, rule, contact);
          if (result.status === "queued") this.counters.queued += 1;
          results.push(result);
        } catch (err) {
          this.logger.warn("External enqueue failed", {
            channel: contact.channel,
            ruleId: rule.id,
            error: err instanceof Error ? err.message : String(err),
          });
          results.push({
            channel: contact.channel,
            status: "failed",
            detail: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
    return results;
  }

  /** Deliverable contacts per owner: memo hits first, ONE lookup for the rest. */
  private async contactsFor(owners: readonly string[], now: number): Promise<Map<string, AlertContact[]>> {
    for (const [owner, entry] of this.memo) {
      if (now - entry.at >= this.memoTtlMs) this.memo.delete(owner);
    }
    const out = new Map<string, AlertContact[]>();
    const missing: string[] = [];
    for (const owner of new Set(owners)) {
      const hit = this.memo.get(owner);
      if (hit) out.set(owner, hit.contacts);
      else missing.push(owner);
    }
    if (!missing.length || !this.options) return out;
    this.counters.lookups += 1;
    try {
      const rows = await this.options.contacts.listActiveByOwners(missing);
      for (const owner of missing) out.set(owner, []);
      for (const row of rows) out.get(row.owner)?.push(row);
      for (const owner of missing) this.memo.set(owner, { contacts: out.get(owner) ?? [], at: now });
    } catch (err) {
      // Not memoised: the next pass asks again.
      this.logger.warn("Contact lookup failed — external delivery skipped this pass", {
        owners: missing.length,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return out;
  }

  private logAgeGate(now: number, oldestAgeSec: number): void {
    if (this.ageGatedSinceLog === 0 || now - this.lastAgeGateLogAt < AGE_GATE_LOG_INTERVAL_MS) return;
    this.logger.info("External delivery age-gated replayed fires (inbox unaffected)", {
      skipped: this.ageGatedSinceLog,
      totalSkipped: this.counters.ageGated,
      oldestAgeSec,
      maxAgeSec: this.options?.maxAgeSec,
    });
    this.ageGatedSinceLog = 0;
    this.lastAgeGateLogAt = now;
  }
}
