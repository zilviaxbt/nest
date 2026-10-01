import {
  NOTIFY_HTTP_TIMEOUT_MS,
  clampUtf16,
  errorMessage,
  isRecord,
  readJsonBody,
  redactAll,
  secondsToMs,
  type NotifyFailureClass,
} from "./common";

/**
 * Discord incoming-webhook primitives shared by the ops pager and the user
 * alert channel: URL validation + canonicalisation, the side-effect-free GET
 * probe, execute with mentions disabled, `X-RateLimit-*` / `retry_after`
 * parsing (retry_after is a FLOAT in SECONDS — the classic bug is reading it
 * as ms), terminal-code classification and token redaction.
 *
 * Facts pinned here (docs.discord.com/developers): execute is
 * `POST /api/webhooks/{id}/{token}` → 204 without `?wait=true`; `content` is
 * ≤ 2000 chars; `allowed_mentions: { parse: [] }` disables every ping; GET on
 * the same URL needs no auth and returns the webhook object (id, guild_id,
 * channel_id, name) without posting anything. 401/50027 = token invalid,
 * 404/10015 = webhook deleted, 404/10003 = channel gone, 403/50013 = missing
 * permissions — all terminal, and only as those status+code PAIRS: Discord's
 * API always answers with a JSON `code`, so a 401/403/404 without one is the
 * edge (Cloudflare's 1015/WAF page in front of discord.com) and must not
 * suspend anybody. Per-webhook limits are not documented; drive off the
 * headers, never a constant.
 */

/**
 * Accepts the canonical host plus the `discordapp.com`, `ptb.`, `canary.` and
 * `/api/vN` variants seen in the wild; id = 17–20 digit snowflake, token =
 * 60–80 url-safe chars. Query strings and fragments are rejected. Linear
 * pattern (no nested quantifiers), so no ReDoS surface on user input.
 */
export const DISCORD_WEBHOOK_URL_RE =
  /^https:\/\/(?:(?:canary|ptb)\.)?discord(?:app)?\.com\/api(?:\/v\d+)?\/webhooks\/(\d{17,20})\/([A-Za-z0-9_-]{60,80})\/?$/;
export const DISCORD_CANONICAL_ORIGIN = "https://discord.com";
export const DISCORD_CONTENT_MAX = 2000;
/** Message flag: suppress link embeds on this message. */
export const DISCORD_FLAG_SUPPRESS_EMBEDS = 4;

/** Discord JSON error codes this module treats specially. */
export const DISCORD_CODE_UNKNOWN_CHANNEL = 10003;
export const DISCORD_CODE_UNKNOWN_WEBHOOK = 10015;
export const DISCORD_CODE_MISSING_ACCESS = 50001;
export const DISCORD_CODE_MISSING_PERMISSIONS = 50013;
export const DISCORD_CODE_INVALID_WEBHOOK_TOKEN = 50027;

export interface DiscordWebhookRef {
  /** Snowflake id — public, safe to display and log. */
  readonly webhookId: string;
  /** The bearer secret. Never logged, never served. */
  readonly token: string;
  /** `https://discord.com/api/webhooks/{id}/{token}` — what gets stored and probed. */
  readonly url: string;
}

export function canonicalDiscordWebhookUrl(webhookId: string, token: string): string {
  return `${DISCORD_CANONICAL_ORIGIN}/api/webhooks/${webhookId}/${token}`;
}

/** Validate a pasted URL and canonicalise it; null when it is not a Discord webhook URL. */
export function parseDiscordWebhookUrl(raw: string): DiscordWebhookRef | null {
  const m = DISCORD_WEBHOOK_URL_RE.exec(raw.trim());
  if (!m) return null;
  const [, webhookId, token] = m;
  return { webhookId, token, url: canonicalDiscordWebhookUrl(webhookId, token) };
}

/**
 * Recover the token from ANY URL whose path looks like `/api/webhooks/{id}/{token}`,
 * regardless of host or length — for redaction only, where being generous costs
 * nothing and being strict could leak.
 */
export function discordTokenFromUrl(url: string): string | undefined {
  const m = /\/webhooks\/\d+\/([A-Za-z0-9_-]+)/.exec(url);
  return m?.[1];
}

/** Replace the webhook token wherever it appears with `[redacted]`. */
export function redactDiscordWebhookToken(text: string, token: string | undefined): string {
  return redactAll(text, [token]);
}

/**
 * Cut to the execute cap with a trailing ellipsis, never splitting a surrogate
 * pair (a lone half is a 400 too); never sends a 400-able length.
 */
export function clampDiscordContent(text: string, cap: number = DISCORD_CONTENT_MAX): string {
  return clampUtf16(text, cap);
}

export interface DiscordExecutePayload {
  readonly content: string;
  /** Per-message display name override (1–80 chars, may not contain "discord"/"clyde"). */
  readonly username?: string;
  readonly avatarUrl?: string;
  /** Message flags, e.g. DISCORD_FLAG_SUPPRESS_EMBEDS. */
  readonly flags?: number;
}

/** The execute body: content clamped to 2000, every mention disabled. */
export function buildDiscordExecuteBody(payload: DiscordExecutePayload): Record<string, unknown> {
  const body: Record<string, unknown> = {
    content: clampDiscordContent(payload.content),
    allowed_mentions: { parse: [] },
  };
  if (payload.username) body.username = payload.username;
  if (payload.avatarUrl) body.avatar_url = payload.avatarUrl;
  if (payload.flags !== undefined) body.flags = payload.flags;
  return body;
}

export interface DiscordRateLimitInfo {
  readonly limit?: number;
  readonly remaining?: number;
  /** `X-RateLimit-Reset-After` (seconds, decimal) → ms. */
  readonly resetAfterMs?: number;
  readonly bucket?: string;
  readonly scope?: string;
  /** `X-RateLimit-Global` present, or 429 body `global: true`. */
  readonly global: boolean;
}

function headerNumber(headers: Headers, name: string): number | undefined {
  const raw = headers.get(name);
  if (raw === null || raw.trim() === "") return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

/** Read the `X-RateLimit-*` family; absent headers leave fields undefined. */
export function parseDiscordRateLimitHeaders(headers: Headers, body?: unknown): DiscordRateLimitInfo {
  const bodyGlobal = isRecord(body) && body.global === true;
  return {
    limit: headerNumber(headers, "x-ratelimit-limit"),
    remaining: headerNumber(headers, "x-ratelimit-remaining"),
    resetAfterMs: secondsToMs(headers.get("x-ratelimit-reset-after") ?? undefined),
    bucket: headers.get("x-ratelimit-bucket") ?? undefined,
    scope: headers.get("x-ratelimit-scope") ?? undefined,
    global: bodyGlobal || headers.get("x-ratelimit-global") !== null,
  };
}

/**
 * How long to wait after a 429, in ms. The JSON `retry_after` (float SECONDS)
 * wins; then `X-RateLimit-Reset-After`; then the standard `Retry-After`
 * header (integer seconds). Undefined when Discord said nothing usable.
 */
export function parseDiscordRetryAfterMs(headers: Headers, body: unknown): number | undefined {
  if (isRecord(body)) {
    const fromBody = secondsToMs(body.retry_after);
    if (fromBody !== undefined) return fromBody;
  }
  return secondsToMs(headers.get("x-ratelimit-reset-after") ?? undefined) ?? secondsToMs(headers.get("retry-after") ?? undefined);
}

/** The status+code pairs that mean the webhook is dead. Design of record, BUILDPLAN §3. */
const DISCORD_TERMINAL_PAIRS: ReadonlySet<string> = new Set([
  `401/${DISCORD_CODE_INVALID_WEBHOOK_TOKEN}`,
  `404/${DISCORD_CODE_UNKNOWN_WEBHOOK}`,
  `404/${DISCORD_CODE_UNKNOWN_CHANNEL}`,
  `403/${DISCORD_CODE_MISSING_PERMISSIONS}`,
  `403/${DISCORD_CODE_MISSING_ACCESS}`,
]);

/**
 * Classify a failed execute/probe. Terminal means the contact must be
 * SUSPENDED, not retried, so it is earned only by a status+code pair Discord
 * itself documents for a dead webhook. Discord's API never answers 4xx without
 * a JSON `code`; a code-less 401/403/404 is therefore the edge speaking (a
 * Cloudflare challenge or the 1015 IP-ban page, both HTML) and is `transient`
 * — it clears in minutes, and the retry budget plus the fail-streak cap bound
 * the damage. A 4xx that does carry a code but is not a dead-webhook pair is
 * `rejected`: Discord refused this request, so drop it without penalising the
 * destination and without retrying it into the invalid-request IP ban.
 */
export function classifyDiscordFailure(status: number, code?: number): NotifyFailureClass {
  if (status === 429) return "rate-limited";
  if (status === 0 || status >= 500) return "transient";
  if (code === undefined) {
    return status === 401 || status === 403 || status === 404 ? "transient" : "rejected";
  }
  if (DISCORD_TERMINAL_PAIRS.has(`${status}/${code}`)) return "terminal";
  return "rejected";
}

export interface DiscordProbeInfo {
  readonly webhookId: string;
  readonly guildId?: string;
  readonly channelId?: string;
  readonly name?: string;
}

/** Outcome of one webhook call, never thrown. */
export type DiscordResult<T> =
  | { readonly ok: true; readonly status: number; readonly result: T; readonly rateLimit: DiscordRateLimitInfo }
  | {
      readonly ok: false;
      /** HTTP status; 0 when the request never got a response (network, timeout). */
      readonly status: number;
      /** Discord JSON error code when the body carried one. */
      readonly code?: number;
      /** Discord's message, already token-redacted. */
      readonly message?: string;
      readonly failure: NotifyFailureClass;
      /**
       * For `rate-limited`: Discord's `retry_after` (or the reset/Retry-After
       * headers) in ms. Undefined when the 429 carried nothing usable — an
       * HTML edge page — and the caller must use its own backoff, never 0.
       */
      readonly retryAfterMs?: number;
      readonly rateLimit: DiscordRateLimitInfo;
    };

const EMPTY_RATE_LIMIT: DiscordRateLimitInfo = { global: false };

/**
 * Turn an HTTP response into a `DiscordResult`. 204 has no body; 2xx with a
 * body (`?wait=true`, the GET probe) parses it; anything else is classified.
 * `token` is used only to redact Discord's message.
 */
export async function interpretDiscordResponse<T>(res: Response, token: string | undefined): Promise<DiscordResult<T>> {
  const body = await readJsonBody(res);
  const rateLimit = parseDiscordRateLimitHeaders(res.headers, body);
  if (res.ok) return { ok: true, status: res.status, result: body as T, rateLimit };
  const code = isRecord(body) && typeof body.code === "number" ? body.code : undefined;
  const message = isRecord(body) && typeof body.message === "string" ? redactDiscordWebhookToken(body.message, token) : undefined;
  const failure = classifyDiscordFailure(res.status, code);
  const retryAfterMs = failure === "rate-limited" ? parseDiscordRetryAfterMs(res.headers, body) : undefined;
  return {
    ok: false,
    status: res.status,
    ...(code !== undefined ? { code } : {}),
    ...(message !== undefined ? { message } : {}),
    failure,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    rateLimit,
  };
}

/** A thrown fetch (network, DNS, timeout) as a redacted transient result. */
export function discordThrowResult<T>(err: unknown, token: string | undefined): DiscordResult<T> {
  return {
    ok: false,
    status: 0,
    message: redactDiscordWebhookToken(errorMessage(err), token),
    failure: "transient",
    rateLimit: EMPTY_RATE_LIMIT,
  };
}

/** One-line, redacted summary for a status page or `lastSendError`. */
export function describeDiscordFailure(result: DiscordResult<unknown>): string {
  if (result.ok) return "ok";
  const parts = [`http ${result.status || "—"}`];
  if (result.code !== undefined) parts.push(`discord ${result.code}`);
  if (result.message) parts.push(result.message);
  if (result.failure === "rate-limited" && result.retryAfterMs !== undefined) {
    parts.push(`retry after ${Math.ceil(result.retryAfterMs / 1000)}s${result.rateLimit.global ? " (global)" : ""}`);
  }
  return parts.join(" — ");
}

/** Pull the display fields out of a webhook object; ids stay strings. */
export function toDiscordProbeInfo(webhookId: string, body: unknown): DiscordProbeInfo {
  const rec = isRecord(body) ? body : {};
  return {
    webhookId: typeof rec.id === "string" ? rec.id : webhookId,
    ...(typeof rec.guild_id === "string" ? { guildId: rec.guild_id } : {}),
    ...(typeof rec.channel_id === "string" ? { channelId: rec.channel_id } : {}),
    ...(typeof rec.name === "string" ? { name: rec.name } : {}),
  };
}

export interface DiscordWebhookClientOptions {
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

export interface DiscordExecuteOptions {
  /** `?wait=true` — return the created message instead of 204. */
  readonly wait?: boolean;
  /** Post into a thread of the webhook's channel. */
  readonly threadId?: string;
}

/**
 * Thin client over the primitives above, bound to one canonical webhook. Holds
 * the token privately; every string it returns is already redacted. Never
 * throws from a call — a thrown fetch becomes a `transient` result.
 */
export class DiscordWebhookClient {
  public readonly webhookId: string;
  private readonly url: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(ref: DiscordWebhookRef, options: DiscordWebhookClientOptions = {}) {
    this.webhookId = ref.webhookId;
    this.url = ref.url;
    this.token = ref.token;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? NOTIFY_HTTP_TIMEOUT_MS;
  }

  /** Parse + canonicalise a pasted URL into a client, or null when it is not one. */
  public static fromUrl(raw: string, options: DiscordWebhookClientOptions = {}): DiscordWebhookClient | null {
    const ref = parseDiscordWebhookUrl(raw);
    return ref ? new DiscordWebhookClient(ref, options) : null;
  }

  /** Scrub this webhook's token out of any string. */
  public redact(text: string): string {
    return redactDiscordWebhookToken(text, this.token);
  }

  /**
   * Side-effect-free validity check: GET the webhook object. Posts nothing to
   * the channel. 200 = live (with guild/channel ids and the webhook's name for
   * display); 401/50027 or 404/10015 = dead (`failure: "terminal"`); a
   * code-less 4xx is the edge, not a verdict on the webhook.
   */
  public async probe(): Promise<DiscordResult<DiscordProbeInfo>> {
    try {
      const res = await this.fetchImpl(this.url, {
        method: "GET",
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      const raw = await interpretDiscordResponse<unknown>(res, this.token);
      if (!raw.ok) return raw;
      return { ...raw, result: toDiscordProbeInfo(this.webhookId, raw.result) };
    } catch (err) {
      return discordThrowResult<DiscordProbeInfo>(err, this.token);
    }
  }

  /** Execute the webhook. Success is 204 (or the message object with `wait`). */
  public async execute(payload: DiscordExecutePayload, options: DiscordExecuteOptions = {}): Promise<DiscordResult<unknown>> {
    const query = new URLSearchParams();
    if (options.wait) query.set("wait", "true");
    if (options.threadId) query.set("thread_id", options.threadId);
    const qs = query.toString();
    try {
      const res = await this.fetchImpl(qs ? `${this.url}?${qs}` : this.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(buildDiscordExecuteBody(payload)),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      return await interpretDiscordResponse<unknown>(res, this.token);
    } catch (err) {
      return discordThrowResult<unknown>(err, this.token);
    }
  }
}
