import type { ILogger } from "../interfaces";
import { clampUtf16, errorMessage, redactUrlSecret } from "../notify/common";
import {
  buildDiscordExecuteBody,
  describeDiscordFailure,
  discordTokenFromUrl,
  interpretDiscordResponse,
  parseDiscordWebhookUrl,
  redactDiscordWebhookToken,
} from "../notify/discordWebhookApi";
import {
  TELEGRAM_API_ORIGIN,
  TELEGRAM_CHAT_ID_RE,
  buildTelegramSendMessageBody,
  describeTelegramFailure,
  interpretTelegramResponse,
  parseTelegramBotToken,
  parseTelegramBotUrl,
  redactTelegramToken,
  telegramMethodUrl,
} from "../notify/telegramApi";
import type { OpsNotifyConfig, OpsNotifyFormat, OpsNotifyWireFormat } from "../types";

export type { OpsNotifyFormat, OpsNotifyWireFormat } from "../types";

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
  /**
   * Identity of the destination — the ONLY thing about it that may be logged
   * or served. A single destination reports its URL host; a fan-out reports
   * its children's channel ids. It tags the persisted announced state, so any
   * change of it re-pages still-burning criticals to the new destination.
   */
  readonly targetHost: string;
  /** Never throws: every failure becomes `{ ok: false }`. */
  send(message: OpsNotifyMessage): Promise<OpsSendResult>;
}

/** One delivery attempt's outcome, kept per channel for the status surface. */
export interface OpsNotifyChannelResult extends OpsSendResult {
  readonly at: number;
}

/** A single wire destination that can sit inside a fan-out. */
export interface OpsNotifyChannelTransport extends OpsNotifyTransport {
  readonly format: OpsNotifyWireFormat;
  /** `<id>@<host>` — public identifiers only (see {@link opsNotifyChannelId}). */
  readonly channelId: string;
}

/** Per-channel row for GET /controls.json. Never carries a URL or token. */
export interface OpsNotifyChannelStatus {
  readonly channelId: string;
  readonly format: OpsNotifyWireFormat;
  readonly targetHost: string;
  readonly lastResult: OpsNotifyChannelResult | null;
}

/** Hard cap on one delivery attempt; a hung destination can never hold a pass open. */
export const OPS_NOTIFY_SEND_TIMEOUT_MS = 10_000;

/**
 * Per-platform text caps, each a little under the documented limit so the
 * trailing ellipsis never tips a message over. Discord rejects >2000 with a
 * 400 (which would read as a dead destination); Telegram rejects >4096.
 */
export const OPS_NOTIFY_TEXT_CAPS: Readonly<Record<OpsNotifyWireFormat, number>> = {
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
 * `<id>@<host>` for one destination, built from public identifiers only:
 * Discord → `<webhook id>@discord.com` for a strict Discord webhook URL (host
 * canonicalised, so the same webhook pasted two ways dedupes), else
 * `discord@<host>` (a relay); Telegram → `<bot id>/<chat id>@<host>` (both
 * are identifiers — a different chat is a different recipient, so it must
 * change the tag); every other format → `<format>@<host>`, because their
 * paths are nothing but secret.
 */
export function opsNotifyChannelId(
  url: string,
  format: Exclude<OpsNotifyWireFormat, "log">,
  telegramChatId: string | undefined,
): string {
  const host = urlHost(url);
  if (format === "discord") {
    const strict = parseDiscordWebhookUrl(url);
    return strict ? `${strict.webhookId}@${urlHost(strict.url)}` : `discord@${host}`;
  }
  if (format === "telegram") {
    const token = parseTelegramBotUrl(url)?.token;
    const botId = token ? parseTelegramBotToken(token)?.botId : undefined;
    return `${botId ?? "bot"}/${telegramChatId ?? "?"}@${host}`;
  }
  return `${format}@${host}`;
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
export class WebhookTransport implements OpsNotifyChannelTransport {
  public readonly targetHost: string;
  public readonly channelId: string;
  private readonly logger: ILogger;
  /** Platform token recovered from the URL, for redaction only. */
  private readonly embeddedToken: string | undefined;
  private last: OpsNotifyChannelResult | null = null;

  constructor(
    private readonly url: string,
    public readonly format: Exclude<OpsNotifyWireFormat, "log">,
    private readonly telegramChatId: string | undefined,
    logger: ILogger,
    private readonly fetchImpl: typeof fetch = globalThis.fetch,
    private readonly timeoutMs: number = OPS_NOTIFY_SEND_TIMEOUT_MS,
  ) {
    this.logger = logger.child("ops-notify");
    this.targetHost = urlHost(url);
    this.channelId = opsNotifyChannelId(url, format, telegramChatId);
    this.embeddedToken =
      format === "discord" ? discordTokenFromUrl(url) : format === "telegram" ? parseTelegramBotUrl(url)?.token : undefined;
  }

  /** Outcome of the latest send (pages and tests alike); null before the first. */
  public get lastResult(): OpsNotifyChannelResult | null {
    return this.last;
  }

  public async send(message: OpsNotifyMessage): Promise<OpsSendResult> {
    const result = await this.attempt(message);
    this.last = { ...result, at: Date.now() };
    return result;
  }

  private async attempt(message: OpsNotifyMessage): Promise<OpsSendResult> {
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

/** What a fan-out records for a child whose send() broke its never-throws contract. */
const FANOUT_CHILD_THREW = "transport threw";

/** One child's result from a fan-out dispatch. */
export interface OpsNotifyChannelOutcome {
  readonly channelId: string;
  readonly format: OpsNotifyWireFormat;
  readonly result: OpsSendResult;
}

/** `detail`, else `http <status>`, else a generic phrase — never empty. */
export function describeSendFailure(result: OpsSendResult): string {
  return result.detail ?? (result.status ? `http ${result.status}` : "send failed");
}

/**
 * Sends every page to two or more wire destinations at once. A page counts as
 * delivered when ANY child delivered it: the notifier's state then advances,
 * so a dead sibling never causes a re-page storm on the live one — its failure
 * is surfaced per channel in {@link FanoutTransport.status} and in `detail`.
 * There is no per-child redelivery (deferred to v1.1).
 *
 * `targetHost` is the children's channel ids, sorted and joined with `+`, so
 * adding or removing a channel changes the persisted-state tag and re-pages
 * still-burning criticals to the new set. Built only for two or more
 * children: a single destination stays a bare {@link WebhookTransport}.
 */
export class FanoutTransport implements OpsNotifyTransport {
  public readonly format = "multi" as const;
  public readonly targetHost: string;
  private readonly children: readonly OpsNotifyChannelTransport[];
  private readonly lastResults = new Map<string, OpsNotifyChannelResult>();

  constructor(
    children: readonly OpsNotifyChannelTransport[],
    private readonly clock: () => number = () => Date.now(),
  ) {
    if (children.length === 0) throw new Error("FanoutTransport needs at least one child");
    const sorted = [...children].sort((a, b) => (a.channelId < b.channelId ? -1 : a.channelId > b.channelId ? 1 : 0));
    for (let i = 1; i < sorted.length; i += 1) {
      if (sorted[i].channelId === sorted[i - 1].channelId) {
        throw new Error("FanoutTransport children must have distinct channel ids");
      }
    }
    this.children = sorted;
    this.targetHost = sorted.map((c) => c.channelId).join("+");
  }

  public async send(message: OpsNotifyMessage): Promise<OpsSendResult> {
    const outcomes = await this.dispatch(this.children, message);
    const failures: string[] = [];
    let delivered = false;
    for (const outcome of outcomes) {
      if (outcome.result.ok) {
        delivered = true;
      } else {
        failures.push(`${outcome.channelId}: ${describeSendFailure(outcome.result)}`);
      }
    }
    return failures.length > 0 ? { ok: delivered, detail: failures.join("; ") } : { ok: true };
  }

  /** The children's public identities, in channel-id order. */
  public channels(): Array<{ readonly channelId: string; readonly format: OpsNotifyWireFormat }> {
    return this.children.map((child) => ({ channelId: child.channelId, format: child.format }));
  }

  /**
   * Send to the named children only (an operator's per-channel test page),
   * recording each result exactly as {@link send} does. Unknown ids are ignored.
   */
  public async sendTo(message: OpsNotifyMessage, channelIds: readonly string[]): Promise<OpsNotifyChannelOutcome[]> {
    return this.dispatch(
      this.children.filter((child) => channelIds.includes(child.channelId)),
      message,
    );
  }

  private async dispatch(
    children: readonly OpsNotifyChannelTransport[],
    message: OpsNotifyMessage,
  ): Promise<OpsNotifyChannelOutcome[]> {
    const settled = await Promise.allSettled(children.map((child) => child.send(message)));
    const at = this.clock();
    return settled.map((outcome, i) => {
      const child = children[i];
      // A rejection's reason is not passed through: only the child can redact
      // its own URL/token, and a throw means it never got the chance.
      const result: OpsSendResult =
        outcome.status === "fulfilled" ? outcome.value : { ok: false, detail: FANOUT_CHILD_THREW };
      this.lastResults.set(child.channelId, { ...result, at });
      return { channelId: child.channelId, format: child.format, result };
    });
  }

  /** Per-channel rows in channel-id order; `lastResult` is null until a send. */
  public status(): OpsNotifyChannelStatus[] {
    return this.children.map((child) => ({
      channelId: child.channelId,
      format: child.format,
      targetHost: child.targetHost,
      lastResult: this.lastResults.get(child.channelId) ?? null,
    }));
  }
}

/**
 * Per-channel rows for any transport: a fan-out's children, a single wire
 * destination as one row, nothing for the log dry run or no transport.
 */
export function opsNotifyChannelStatuses(transport: OpsNotifyTransport | null): OpsNotifyChannelStatus[] {
  if (transport instanceof FanoutTransport) return transport.status();
  if (transport instanceof WebhookTransport) {
    return [
      {
        channelId: transport.channelId,
        format: transport.format,
        targetHost: transport.targetHost,
        lastResult: transport.lastResult,
      },
    ];
  }
  return [];
}

function isHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * The Telegram destination built from a bot token and a chat id (not a URL).
 * Null unless both match the shared Bot API shapes. Posts to the public Bot
 * API origin; a local Bot API server stays reachable through the
 * OPS_NOTIFY_WEBHOOK_URL leg.
 */
export function buildTelegramOpsTransport(
  botToken: string,
  chatId: string,
  logger: ILogger,
  fetchImpl: typeof fetch = globalThis.fetch,
): WebhookTransport | null {
  const token = botToken.trim();
  const chat = chatId.trim();
  if (!parseTelegramBotToken(token) || !TELEGRAM_CHAT_ID_RE.test(chat)) return null;
  return new WebhookTransport(telegramMethodUrl(token, "sendMessage", TELEGRAM_API_ORIGIN), "telegram", chat, logger, fetchImpl);
}

/** The Discord destination from a strict webhook URL, posted to its canonical form. Null otherwise. */
export function buildDiscordOpsTransport(
  webhookUrl: string,
  logger: ILogger,
  fetchImpl: typeof fetch = globalThis.fetch,
): WebhookTransport | null {
  const ref = parseDiscordWebhookUrl(webhookUrl);
  return ref ? new WebhookTransport(ref.url, "discord", undefined, logger, fetchImpl) : null;
}

/**
 * Every destination the config describes, deduplicated by channel id, in
 * this order: the OPS_NOTIFY_WEBHOOK_URL leg first (so a single legacy
 * destination keeps exactly today's URL and host), then the dedicated Discord
 * and Telegram channels. A destination that cannot deliver (no URL, non-http,
 * telegram without a chat id, a token or URL failing the platform shape) is
 * skipped — `loadConfig` warned at boot — never guessed at.
 */
export function buildOpsNotifyChannels(
  config: OpsNotifyConfig,
  logger: ILogger,
  fetchImpl: typeof fetch = globalThis.fetch,
): WebhookTransport[] {
  const out: WebhookTransport[] = [];
  const add = (t: WebhookTransport | null): void => {
    if (t && !out.some((existing) => existing.channelId === t.channelId)) out.push(t);
  };
  const { format, webhookUrl } = config;
  if (format && format !== "log" && webhookUrl && isHttpUrl(webhookUrl)) {
    if (format !== "telegram" || config.telegramChatId) {
      add(new WebhookTransport(webhookUrl, format, config.telegramChatId, logger, fetchImpl));
    }
  }
  if (config.discordWebhookUrl) add(buildDiscordOpsTransport(config.discordWebhookUrl, logger, fetchImpl));
  if (config.telegramBotToken && config.telegramChatId) {
    add(buildTelegramOpsTransport(config.telegramBotToken, config.telegramChatId, logger, fetchImpl));
  }
  return out;
}

/**
 * Build the transport the config describes, or null when the config cannot
 * deliver (disabled, or no destination survives {@link buildOpsNotifyChannels}).
 * `log` is a dry run and wins outright: nothing leaves the box, whatever else
 * is set. ONE destination is returned as a bare {@link WebhookTransport}, so
 * its format and host — the tag on today's persisted `ops:notify:state` v2 —
 * are exactly what they were before fan-out existed; two or more become a
 * {@link FanoutTransport}. The notifier with no transport reports disabled and
 * never reads a snapshot. Refuse to guess, never guess.
 */
export function buildOpsNotifyTransport(
  config: OpsNotifyConfig,
  logger: ILogger,
  fetchImpl: typeof fetch = globalThis.fetch,
): OpsNotifyTransport | null {
  if (!config.enabled) return null;
  if (config.format === "log") return new LogTransport(logger);
  const channels = buildOpsNotifyChannels(config, logger, fetchImpl);
  if (channels.length === 0) return null;
  if (channels.length === 1) return channels[0];
  return new FanoutTransport(channels);
}
