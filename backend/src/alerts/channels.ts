import type { ILogger } from "../interfaces";
import type { AlertChannel, AlertContact, AlertNotification, AlertRule, AlertsConfig } from "../types";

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
 */

export type DeliveryStatus = "delivered" | "disabled" | "skipped" | "failed";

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

/**
 * Drains a fired notification through the rule's channels AFTER the inbox
 * insert committed. INBOX is implicit (channel 0 — see above); the remaining
 * channels are best-effort: a failing/disabled provider never affects the fire
 * or the other channels. Per-channel delivery status persistence deliberately
 * waits until a second channel is real (avoid speculative machinery).
 */
export class ChannelDispatcher {
  private readonly logger: ILogger;
  private readonly byName = new Map<AlertChannel, NotificationChannel>();

  constructor(channels: NotificationChannel[], logger: ILogger) {
    this.logger = logger.child("alerts");
    for (const channel of channels) this.byName.set(channel.name, channel);
  }

  /** Deliver `notification` on every non-inbox channel the rule asks for. */
  public async dispatch(notification: AlertNotification, rule: AlertRule): Promise<DeliveryResult[]> {
    const results: DeliveryResult[] = [];
    for (const name of rule.channels) {
      if (name === "INBOX") continue; // channel 0 — the fire itself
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
    return results;
  }
}
