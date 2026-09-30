import type { ILogger } from "../interfaces";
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

/** Truncate to `cap` characters with a trailing "…" when anything was cut. */
export function truncateText(text: string, cap: number): string {
  if (text.length <= cap) return text;
  return `${text.slice(0, Math.max(0, cap - 1))}…`;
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
 * private field and is never logged: meta is `{ format, host, status }` only.
 * Same idiom as BlockscoutClient — `fetch` with an `AbortSignal.timeout`, and
 * non-2xx or a throw both become a logged failure result.
 */
export class WebhookTransport implements OpsNotifyTransport {
  public readonly targetHost: string;
  private readonly logger: ILogger;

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
  }

  public async send(message: OpsNotifyMessage): Promise<OpsSendResult> {
    const init = this.buildRequest(message);
    try {
      const res = await this.fetchImpl(this.url, {
        ...init,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!res.ok) {
        this.logger.debug("Ops page rejected by destination", {
          format: this.format,
          host: this.targetHost,
          status: res.status,
        });
        return { ok: false, status: res.status, detail: `http ${res.status}` };
      }
      return { ok: true, status: res.status };
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this.logger.debug("Ops page delivery threw", {
        format: this.format,
        host: this.targetHost,
        error: detail,
      });
      return { ok: false, detail };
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
        return json({ content: text, allowed_mentions: { parse: [] } });
      case "slack":
        return json({ text });
      case "telegram":
        // No parse_mode: the messages carry "—", "(", "%" that Markdown mangles.
        return json({ chat_id: this.telegramChatId, text, disable_web_page_preview: true });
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
