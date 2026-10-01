import type { ILogger } from "../interfaces";
import { clampUtf16, errorMessage, redactUrlSecret } from "../notify/common";
import {
  buildDiscordExecuteBody,
  describeDiscordFailure,
  discordTokenFromUrl,
  interpretDiscordResponse,
  redactDiscordWebhookToken,
} from "../notify/discordWebhookApi";
import {
  buildTelegramSendMessageBody,
  describeTelegramFailure,
  interpretTelegramResponse,
  parseTelegramBotUrl,
  redactTelegramToken,
} from "../notify/telegramApi";
import type { OpsNotifyConfig, OpsNotifyFormat } from "../types";

export type { OpsNotifyFormat } from "../types";

/** What a page is about — drives ntfy priority/tags and the generic envelope. */
export type OpsNotifyKind = "critical" | "cleared" | "reminder" | "test";

export interface OpsNotifyMessage {
  readonly title: string;
  readonly body: string;
  readonly kind: OpsNotifyKind;
}

/**
 * Outcome of one delivery attempt. Deliberately NOT the user-alerts
 * `DeliveryResult` — that one is typed to inbox/email/SMS channels and bound to
 * a rule; this is a webhook that has no rule and no inbox row.
 */
export interface OpsSendResult {
  readonly ok: boolean;
  readonly status?: number;
  readonly detail?: string;
}

export interface OpsNotifyTransport {
  readonly format: OpsNotifyFormat;
  /** Host of the destination — the ONLY thing about the URL that may be logged or served. */
  readonly targetHost: string;
  /** Never throws: every failure becomes `{ ok: false }`. */
  send(message: OpsNotifyMessage): Promise<OpsSendResult>;
}

/** Hard cap on one delivery attempt; a hung destination can never hold a pass open. */
export const OPS_NOTIFY_SEND_TIMEOUT_MS = 10_000;

/**
 * Per-platform text caps, each a little under the documented limit so the
 * trailing ellipsis never tips a message over. Discord rejects >2000 with a
 * 400 (which would read as a dead destination); Telegram rejects >4096.
 */
export const OPS_NOTIFY_TEXT_CAPS: Readonly<Record<OpsNotifyFormat, number>> = {
  discord: 1900,
  slack: 3800,
  telegram: 4000,
  ntfy: 4000,
  generic: 8000,
  log: 8000,
};

/**
 * Truncate to `cap` UTF-16 units with a trailing "…" when anything was cut,
 * never splitting a surrogate pair (a lone half in the JSON body is a 400).
 */
export function truncateText(text: string, cap: number): string {
  return clampUtf16(text, cap);
}

const NTFY_TAGS: Readonly<Record<OpsNotifyKind, string>> = {
  critical: "rotating_light",
  reminder: "rotating_light",
  cleared: "white_check_mark",
  test: "test_tube",
};

/** ntfy priority 5 (max) bypasses DND on the phone; 3 is the default. */
function ntfyPriority(kind: OpsNotifyKind): string {
  return kind === "critical" || kind === "reminder" ? "5" : "3";
}

/**
 * Host of a URL for logs/status, or a placeholder when unparsable. Never
 * returns the path/query — Discord and Telegram URLs carry the secret there.
 */
export function urlHost(url: string): string {
  try {
    return new URL(url).host || "(unknown host)";
  } catch {
    return "(invalid url)";
  }
}

/**
 * One HTTP delivery path for every webhook-style destination. The URL is a
 * private field and is never logged: meta is `{ format, host, status }` only,
 * and every `detail` string is scrubbed of the URL and of the platform token
 * embedded in it before it can reach `lastSendError` or the dashboard.
 * Same idiom as BlockscoutClient — `fetch` with an `AbortSignal.timeout`, and
 * non-2xx or a throw both become a logged failure result.
 *
 * Discord and Telegram bodies and rejection readings come from the shared
 * `notify/*` helpers the user alert channels use too; the transport keeps
 * posting to whatever URL it was given (an operator may point the telegram
 * format at a local Bot API server, or any format at a relay), so the strict
 * platform URL regexes are not enforced here.
 */
export class WebhookTransport implements OpsNotifyTransport {
  public readonly targetHost: string;
  private readonly logger: ILogger;
  /** Platform token recovered from the URL, for redaction only. */
  private readonly embeddedToken: string | undefined;

  constructor(
    private readonly url: string,
    public readonly format: Exclude<OpsNotifyFormat, "log">,
    private readonly telegramChatId: string | undefined,
    logger: ILogger,
    private readonly fetchImpl: typeof fetch = globalThis.fetch,
    private readonly timeoutMs: number = OPS_NOTIFY_SEND_TIMEOUT_MS,
  ) {
    this.logger = logger.child("ops-notify");
    this.targetHost = urlHost(url);
    this.embeddedToken =
      format === "discord" ? discordTokenFromUrl(url) : format === "telegram" ? parseTelegramBotUrl(url)?.token : undefined;
  }

  public async send(message: OpsNotifyMessage): Promise<OpsSendResult> {
    const init = this.buildRequest(message);
    try {
      const res = await this.fetchImpl(this.url, {
        ...init,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!res.ok) {
        const detail = this.redact(await this.describeRejection(res));
        this.logger.debug("Ops page rejected by destination", {
          format: this.format,
          host: this.targetHost,
          status: res.status,
        });
        return { ok: false, status: res.status, detail };
      }
      return { ok: true, status: res.status };
    } catch (err) {
      const detail = this.redact(errorMessage(err));
      this.logger.debug("Ops page delivery threw", {
        format: this.format,
        host: this.targetHost,
        error: detail,
      });
      return { ok: false, detail };
    }
  }

  /** Scrub the destination URL and its embedded token out of any string. */
  private redact(text: string): string {
    let out = redactUrlSecret(text, this.url);
    if (this.format === "discord") out = redactDiscordWebhookToken(out, this.embeddedToken);
    if (this.format === "telegram") out = redactTelegramToken(out, this.embeddedToken);
    return out;
  }

  /**
   * `http <status>` plus whatever the platform said, when it said anything
   * readable: Discord's `{ code, message }` (10015 = the webhook was deleted)
   * and Telegram's `{ error_code, description, parameters.retry_after }`. A
   * dead destination and a rate limit must read differently on the dashboard.
   */
  private async describeRejection(res: Response): Promise<string> {
    switch (this.format) {
      case "discord": {
        const result = await interpretDiscordResponse<unknown>(res, this.embeddedToken);
        return describeDiscordFailure(result);
      }
      case "telegram": {
        const result = await interpretTelegramResponse<unknown>(res, this.embeddedToken);
        return describeTelegramFailure(result);
      }
      default:
        return `http ${res.status}`;
    }
  }

  private buildRequest(message: OpsNotifyMessage): RequestInit {
    const cap = OPS_NOTIFY_TEXT_CAPS[this.format];
    const text = truncateText(`${message.title}\n${message.body}`, cap);
    const json = (payload: unknown): RequestInit => ({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    switch (this.format) {
      case "discord":
        // allowed_mentions: [] — alert text can never @-ping anyone by accident.
        return json(buildDiscordExecuteBody({ content: text }));
      case "slack":
        return json({ text });
      case "telegram":
        // No parse_mode: the messages carry "—", "(", "%" that Markdown mangles.
        // Previews off via link_preview_options (Bot API 7.0 retired
        // disable_web_page_preview).
        return json(buildTelegramSendMessageBody(this.telegramChatId ?? "", text));
      case "ntfy":
        return {
          method: "POST",
          headers: {
            "content-type": "text/plain; charset=utf-8",
            Title: truncateText(message.title, 250),
            Priority: ntfyPriority(message.kind),
            Tags: NTFY_TAGS[message.kind],
          },
          body: truncateText(message.body, cap),
        };
      case "generic":
        return json({
          source: "nest-ops",
          kind: message.kind,
          title: message.title,
          body: truncateText(message.body, cap),
          sentAt: new Date().toISOString(),
        });
    }
  }
}

/**
 * Dry-run transport (OPS_NOTIFY_FORMAT=log): writes every would-be page to the
 * process log at info level and reports success, so the confirm/clear/remind
 * state machine can be watched in a real deployment before a destination
 * exists. Nothing leaves the box.
 */
export class LogTransport implements OpsNotifyTransport {
  public readonly format = "log" as const;
  public readonly targetHost = "(log only)";
  private readonly logger: ILogger;

  constructor(logger: ILogger) {
    this.logger = logger.child("ops-notify");
  }

  public async send(message: OpsNotifyMessage): Promise<OpsSendResult> {
    this.logger.info("Ops page (dry run — OPS_NOTIFY_FORMAT=log)", {
      kind: message.kind,
      title: message.title,
      body: truncateText(message.body, OPS_NOTIFY_TEXT_CAPS.log),
    });
    return { ok: true };
  }
}

/**
 * Build the transport the config describes, or null when the config cannot
 * deliver (disabled, no URL, unknown format, telegram without a chat id, or a
 * URL fetch() would not accept). `loadConfig` already warned at boot for each
 * of these; here the decision is simply "no transport" — the notifier then
 * reports disabled and never reads a snapshot. Refuse to guess, never guess.
 */
export function buildOpsNotifyTransport(
  config: OpsNotifyConfig,
  logger: ILogger,
  fetchImpl: typeof fetch = globalThis.fetch,
): OpsNotifyTransport | null {
  if (!config.enabled || !config.format) return null;
  if (config.format === "log") return new LogTransport(logger);
  const url = config.webhookUrl;
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  } catch {
    return null;
  }
  if (config.format === "telegram" && !config.telegramChatId) return null;
  return new WebhookTransport(url, config.format, config.telegramChatId, logger, fetchImpl);
}
