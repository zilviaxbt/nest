import {
  NOTIFY_HTTP_TIMEOUT_MS,
  REDACTED,
  clampUtf16,
  errorMessage,
  isRecord,
  readJsonBody,
  redactAll,
  secondsToMs,
  type NotifyFailureClass,
} from "./common";

/**
 * Telegram Bot API primitives shared by the ops pager and the user alert
 * channel: request shapes, response envelope, error classification, the
 * `retry_after` (SECONDS) parse and token redaction. Plain text only — no
 * `parse_mode`: token symbols are user-supplied bytes and every escaping bug
 * is a lost alert. Link previews are disabled through `link_preview_options`
 * (Bot API 7.0 replaced `disable_web_page_preview`).
 *
 * Facts pinned here (core.telegram.org/bots/api): `text` is 1–4096 chars;
 * responses are `{ ok, result }` or `{ ok:false, error_code, description,
 * parameters?: { retry_after?, migrate_to_chat_id? } }` — on 4xx too;
 * `retry_after` is in seconds; 403 = blocked / deactivated / never started;
 * 400 "chat not found" = wrong or deleted chat id. Every Bot API error carries
 * the envelope, so a 4xx WITHOUT one is a proxy or edge page (Cloudflare in
 * front of api.telegram.org) and never a verdict on the chat or the token.
 */

export const TELEGRAM_API_ORIGIN = "https://api.telegram.org";
export const TELEGRAM_TEXT_MAX = 4096;
/** BotFather token: `<bot id>:<secret>`. The id is public, the secret is not. */
export const TELEGRAM_BOT_TOKEN_RE = /^(\d{6,12}):([A-Za-z0-9_-]{30,50})$/;
/** A chat id: positive for a user DM, negative for a group, `-100…` for a supergroup. */
export const TELEGRAM_CHAT_ID_RE = /^-?\d{1,20}$/;

export interface TelegramApiError {
  readonly ok: false;
  readonly error_code: number;
  readonly description: string;
  readonly parameters?: {
    readonly retry_after?: number;
    readonly migrate_to_chat_id?: number;
  };
}

export type TelegramResponse<T> = { readonly ok: true; readonly result: T } | TelegramApiError;

export interface TelegramUser {
  readonly id: number;
  readonly is_bot: boolean;
  readonly first_name: string;
  readonly username?: string;
}

export interface TelegramChat {
  readonly id: number;
  readonly type: "private" | "group" | "supergroup" | "channel";
  readonly title?: string;
  readonly username?: string;
  readonly first_name?: string;
}

export interface TelegramMessage {
  readonly message_id: number;
  readonly chat: TelegramChat;
}

/** Outcome of one Bot API call, never thrown. */
export type TelegramResult<T> =
  | { readonly ok: true; readonly status: number; readonly result: T }
  | {
      readonly ok: false;
      /** HTTP status; 0 when the request never got a response (network, timeout). */
      readonly status: number;
      readonly errorCode?: number;
      /** Telegram's description, already token-redacted. */
      readonly description?: string;
      readonly failure: NotifyFailureClass;
      /**
       * For `rate-limited`: `parameters.retry_after` seconds → ms (or a
       * `Retry-After` header on a non-envelope 429). Undefined when Telegram
       * gave nothing usable — the caller must use its own backoff, never 0.
       */
      readonly retryAfterMs?: number;
      /** Set when Telegram reports the group moved to a supergroup. */
      readonly migrateToChatId?: string;
    };

/** Parse a bot token into its public id and its secret half, or null. */
export function parseTelegramBotToken(token: string): { botId: string; secret: string } | null {
  const m = TELEGRAM_BOT_TOKEN_RE.exec(token.trim());
  return m ? { botId: m[1], secret: m[2] } : null;
}

/** `https://api.telegram.org/bot<token>/<method>` */
export function telegramMethodUrl(token: string, method: string, origin: string = TELEGRAM_API_ORIGIN): string {
  return `${origin}/bot${token}/${method}`;
}

/**
 * Recover the token (and method, origin) from a Bot API URL such as the
 * ops pager's `OPS_NOTIFY_WEBHOOK_URL`. Accepts any origin: a local Bot API
 * server is a legitimate destination. Null when the path is not `/bot…/…`.
 */
export function parseTelegramBotUrl(url: string): { token: string; method: string; origin: string } | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const m = /^\/bot([^/]+)\/([A-Za-z]+)\/?$/.exec(parsed.pathname);
  if (!m) return null;
  return { token: m[1], method: m[2], origin: parsed.origin };
}

/**
 * Replace the token wherever it appears with `<bot id>:[redacted]`, and the
 * secret half on its own too. The bot id is public (it is in every `from.id`).
 * A token that does not parse is replaced whole only when it is 8+ characters
 * — the floor `redactAll` applies — because a malformed ops URL such as
 * `/botX/sendMessage` would otherwise turn every literal `X` in a detail string
 * into `[redacted]`, and nothing that short is a credential we hold.
 */
export function redactTelegramToken(text: string, token: string | undefined): string {
  if (!token) return text;
  const parsed = parseTelegramBotToken(token);
  if (!parsed) return redactAll(text, [token]);
  // A token that parses is 37+ chars, so the whole-token replacement needs no floor.
  return redactAll(text.split(token).join(`${parsed.botId}:${REDACTED}`), [parsed.secret]);
}

/**
 * Cut to the Bot API cap with a trailing ellipsis, never splitting a surrogate
 * pair (a lone half is a 400 too); never sends a 400-able length.
 */
export function clampTelegramText(text: string, cap: number = TELEGRAM_TEXT_MAX): string {
  return clampUtf16(text, cap);
}

export interface TelegramSendMessageOptions {
  /** Deliver silently (no sound). Default false — a page must ring. */
  readonly disableNotification?: boolean;
  /** Forum topic id inside a supergroup. */
  readonly messageThreadId?: number;
}

/** The sendMessage body: plain text, previews off via `link_preview_options`. */
export function buildTelegramSendMessageBody(
  chatId: string,
  text: string,
  options: TelegramSendMessageOptions = {},
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    chat_id: chatId,
    text: clampTelegramText(text),
    link_preview_options: { is_disabled: true },
  };
  if (options.disableNotification) body.disable_notification = true;
  if (options.messageThreadId !== undefined) body.message_thread_id = options.messageThreadId;
  return body;
}

/**
 * Classify a Bot API failure FROM ITS ENVELOPE. Branch on `error_code` first;
 * descriptions are not an enumerated contract, so they are matched loosely and
 * only to split the 400 family (our bug vs. a dead chat id). Only call this
 * with an `error_code` Telegram sent: a bare HTTP status from a non-envelope
 * response goes through `classifyTelegramHttpFailure`, because a 403 page from
 * the edge must not read as "bot blocked by the user".
 */
export function classifyTelegramFailure(errorCode: number | undefined, description = ""): NotifyFailureClass {
  const d = description.toLowerCase();
  if (errorCode === 429) return "rate-limited";
  // Blocked by the user, user deactivated, bot can't initiate conversation.
  if (errorCode === 403) return "terminal";
  // Unauthorized / Not Found: the token itself is wrong or revoked.
  if (errorCode === 401 || errorCode === 404) return "terminal";
  if (errorCode === 400) {
    if (d.includes("chat not found") || d.includes("chat_id is empty") || d.includes("peer_id_invalid")) return "terminal";
    if (d.includes("upgraded to a supergroup") || d.includes("group chat was")) return "terminal";
    if (d.includes("bot was kicked") || d.includes("have no rights") || d.includes("not enough rights")) return "terminal";
    return "rejected";
  }
  if (errorCode === undefined || errorCode >= 500) return "transient";
  return "rejected";
}

/**
 * Classify a response that carried NO envelope. Telegram always sends one, so
 * this is a proxy/edge page or an empty body: 429 is still a rate limit (the
 * edge is throttling us), 5xx/network is transient, and every other 4xx is
 * transient too — it says nothing about the chat or the token, and suspending
 * or purging a contact on it would cost the user a re-link over a block that
 * clears in minutes.
 */
export function classifyTelegramHttpFailure(status: number): NotifyFailureClass {
  return status === 429 ? "rate-limited" : "transient";
}

/** `parameters.retry_after` (seconds) → ms, or undefined when absent. */
export function parseTelegramRetryAfterMs(envelope: unknown): number | undefined {
  if (!isRecord(envelope) || !isRecord(envelope.parameters)) return undefined;
  return secondsToMs(envelope.parameters.retry_after);
}

/**
 * The wait Telegram actually asked for on a 429, in ms: the envelope's
 * `retry_after`, else a standard `Retry-After` header (what an edge sends),
 * else undefined so the caller falls back to its own curve. Never 0 by default.
 */
function telegramRetryAfterMs(res: Response, envelope: unknown): number | undefined {
  return parseTelegramRetryAfterMs(envelope) ?? secondsToMs(res.headers.get("retry-after") ?? undefined);
}

/** Type guard for the envelope shape; anything else is treated as "no envelope". */
export function isTelegramEnvelope(value: unknown): value is TelegramResponse<unknown> {
  return isRecord(value) && typeof value.ok === "boolean";
}

/**
 * Turn an HTTP response into a `TelegramResult`. Telegram sends the envelope
 * on 4xx as well, so the envelope wins over the status when both are present;
 * a non-envelope body (proxy page, empty) falls back to the status alone.
 * `token` is used only to redact the description.
 */
export async function interpretTelegramResponse<T>(res: Response, token: string | undefined): Promise<TelegramResult<T>> {
  const body = await readJsonBody(res);
  if (isTelegramEnvelope(body)) {
    if (body.ok) return { ok: true, status: res.status, result: body.result as T };
    const errorCode = typeof body.error_code === "number" ? body.error_code : res.status;
    const description = redactTelegramToken(typeof body.description === "string" ? body.description : "", token);
    const failure = classifyTelegramFailure(errorCode, description);
    const migrate = body.parameters?.migrate_to_chat_id;
    const retryAfterMs = failure === "rate-limited" ? telegramRetryAfterMs(res, body) : undefined;
    return {
      ok: false,
      status: res.status,
      errorCode,
      description,
      failure,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      ...(typeof migrate === "number" ? { migrateToChatId: String(migrate) } : {}),
    };
  }
  if (res.ok) return { ok: true, status: res.status, result: undefined as T };
  // No envelope: the edge or a proxy answered, not the Bot API. No errorCode
  // is reported — there is none — so nobody downstream can mistake the HTTP
  // status for Telegram's verdict.
  const failure = classifyTelegramHttpFailure(res.status);
  const retryAfterMs = failure === "rate-limited" ? telegramRetryAfterMs(res, undefined) : undefined;
  return {
    ok: false,
    status: res.status,
    description: `http ${res.status}`,
    failure,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  };
}

/** A thrown fetch (network, DNS, timeout) as a redacted transient result. */
export function telegramThrowResult<T>(err: unknown, token: string | undefined): TelegramResult<T> {
  return { ok: false, status: 0, description: redactTelegramToken(errorMessage(err), token), failure: "transient" };
}

/** One-line, redacted summary for a status page or `lastSendError`. */
export function describeTelegramFailure(result: TelegramResult<unknown>): string {
  if (result.ok) return "ok";
  const parts = [`http ${result.status || "—"}`];
  if (result.errorCode !== undefined && result.errorCode !== result.status) parts.push(`tg ${result.errorCode}`);
  if (result.description && result.description !== `http ${result.status}`) parts.push(result.description);
  if (result.failure === "rate-limited" && result.retryAfterMs !== undefined) {
    parts.push(`retry after ${Math.ceil(result.retryAfterMs / 1000)}s`);
  }
  return parts.join(" — ");
}

export interface TelegramBotApiOptions {
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  /** Override for a local Bot API server; default api.telegram.org. */
  readonly origin?: string;
}

/**
 * Thin client over the primitives above. Holds the token privately; every
 * string it returns is already redacted. Never throws from a call — a thrown
 * fetch becomes a `transient` result.
 */
export class TelegramBotApi {
  public readonly botId: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly origin: string;

  constructor(
    private readonly token: string,
    options: TelegramBotApiOptions = {},
  ) {
    this.botId = parseTelegramBotToken(token)?.botId ?? "(unknown bot)";
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? NOTIFY_HTTP_TIMEOUT_MS;
    this.origin = options.origin ?? TELEGRAM_API_ORIGIN;
  }

  /** Build from a `/bot<token>/sendMessage`-style URL, or null when it is not one. */
  public static fromMethodUrl(url: string, options: TelegramBotApiOptions = {}): TelegramBotApi | null {
    const parsed = parseTelegramBotUrl(url);
    if (!parsed) return null;
    return new TelegramBotApi(parsed.token, { ...options, origin: options.origin ?? parsed.origin });
  }

  /** Scrub this bot's token out of any string. */
  public redact(text: string): string {
    return redactTelegramToken(text, this.token);
  }

  public async call<T>(method: string, body: Record<string, unknown>): Promise<TelegramResult<T>> {
    try {
      const res = await this.fetchImpl(telegramMethodUrl(this.token, method, this.origin), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      return await interpretTelegramResponse<T>(res, this.token);
    } catch (err) {
      return telegramThrowResult<T>(err, this.token);
    }
  }

  public sendMessage(chatId: string, text: string, options: TelegramSendMessageOptions = {}): Promise<TelegramResult<TelegramMessage>> {
    return this.call<TelegramMessage>("sendMessage", buildTelegramSendMessageBody(chatId, text, options));
  }

  /** Validates the token; the result carries the bot's public username. */
  public getMe(): Promise<TelegramResult<TelegramUser>> {
    return this.call<TelegramUser>("getMe", {});
  }

  /**
   * Side-effect-free probe that the bot can see `chatId` (nothing is posted).
   * 400 "chat not found" means the user never pressed Start or the id is wrong.
   */
  public getChat(chatId: string): Promise<TelegramResult<TelegramChat>> {
    return this.call<TelegramChat>("getChat", { chat_id: chatId });
  }
}
