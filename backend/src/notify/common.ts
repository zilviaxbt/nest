/**
 * Shared vocabulary for the outbound notification helpers (Telegram Bot API,
 * Discord webhooks). Both the ops pager (indexer role, node VM) and the user
 * alert channels (explorer role, box B) import these — shared CODE only; the
 * two surfaces never share a token, a rate budget or a table.
 */

/**
 * How a failed delivery attempt should be treated by whoever retries:
 * - `terminal`     — the destination is gone or refuses us for good (deleted
 *                    webhook, bad token, bot blocked). Suspend, never retry.
 *                    Only the PLATFORM's own error (a Discord JSON `code`, a
 *                    Telegram envelope) earns this; a bare 401/403/404 with no
 *                    such body is an edge/WAF/proxy page and is `transient`,
 *                    because suspending a contact over a five-minute Cloudflare
 *                    block costs the user a re-link.
 * - `rate-limited` — the platform said 429; wait `retryAfterMs` when it is
 *                    set, else your own backoff curve. It is never invented:
 *                    a 429 with no usable `retry_after` leaves it undefined.
 * - `rejected`     — the platform rejected OUR request (400: malformed body,
 *                    too long). A programming error: log and drop, do not
 *                    penalise the destination.
 * - `transient`    — 5xx, network error, timeout. Back off and retry.
 */
export type NotifyFailureClass = "terminal" | "transient" | "rate-limited" | "rejected";

/** Hard cap on one HTTP round-trip; a hung platform can never hold a caller. */
export const NOTIFY_HTTP_TIMEOUT_MS = 10_000;

/** What replaces a secret in any string that may reach a log or a status page. */
export const REDACTED = "[redacted]";

/**
 * Replace every occurrence of each secret in `text`. Secrets shorter than 8
 * characters are ignored: replacing "abc" everywhere would mangle unrelated
 * words, and nothing that short is a credential we hold.
 */
export function redactAll(text: string, secrets: readonly (string | undefined)[]): string {
  let out = text;
  for (const secret of secrets) {
    if (!secret || secret.length < 8) continue;
    out = out.split(secret).join(REDACTED);
  }
  return out;
}

/**
 * Scrub a destination URL out of `text`: the whole URL becomes
 * `<host>/[redacted]`; the bare path (where Discord and Telegram carry the
 * token) and every path/query segment of 8+ characters (a Slack path is
 * nothing but secrets) are redacted even when they appear without the origin.
 * `fetch` failure messages and stack traces are the usual leak path — undici's
 * own messages do not embed the URL today, but the contract here is "never",
 * not "usually".
 */
export function redactUrlSecret(text: string, url: string): string {
  let parsed: URL | undefined;
  try {
    parsed = new URL(url);
  } catch {
    // Not a URL fetch() would have accepted; treat the raw string as the secret.
    return redactAll(text, [url]);
  }
  const host = parsed.host || "(unknown host)";
  let out = text.split(url).join(`${host}/${REDACTED}`);
  const pathAndQuery = `${parsed.pathname}${parsed.search}`;
  const segments = pathAndQuery.split(/[/?&=]/).filter((s) => s.length >= 8);
  // Longest first so a segment that contains another is replaced whole.
  segments.sort((a, b) => b.length - a.length);
  out = redactAll(out, [pathAndQuery, parsed.pathname, ...segments]);
  return out;
}

/**
 * Cut `text` to at most `cap` UTF-16 code units (the unit every platform cap
 * and `String.prototype.length` count in), appending `ellipsis` when anything
 * was cut — without ever splitting a surrogate pair. A cut that lands inside
 * an astral character (an emoji is two code units) would leave a lone high
 * surrogate before the ellipsis; `JSON.stringify` emits that as `\ud83d` and
 * Discord/Telegram answer the body with a 400, which reads as a dead
 * destination. When the last kept unit is a high surrogate (0xD800–0xDBFF) one
 * more unit is dropped, so the result is well-formed whenever the input was
 * and `result.length <= cap` always holds; a cap too small to hold the
 * ellipsis cuts bare. Text within the cap is returned untouched.
 */
export function clampUtf16(text: string, cap: number, ellipsis = "…"): string {
  if (text.length <= cap) return text;
  const tail = ellipsis.length <= cap ? ellipsis : "";
  let keep = Math.max(0, cap - tail.length);
  if (keep > 0) {
    const last = text.charCodeAt(keep - 1);
    if (last >= 0xd800 && last <= 0xdbff) keep -= 1;
  }
  return `${text.slice(0, keep)}${tail}`;
}

/** `Error.message` or a stringified value — the caller redacts the result. */
export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Read a response body as JSON when it plausibly is one. Discord answers 204
 * with no body; Telegram answers 4xx with a JSON envelope; a proxy may answer
 * with HTML. None of those may throw out of a delivery path.
 */
export async function readJsonBody(res: Response): Promise<unknown> {
  let text: string;
  try {
    text = await res.text();
  } catch {
    return undefined;
  }
  const trimmed = text.trim();
  if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== "[")) return undefined;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Convert a platform "retry after" value expressed in SECONDS (Discord sends a
 * float, Telegram an integer) to whole milliseconds, rounding up so a caller
 * that sleeps exactly this long is never early. Non-numeric or negative input
 * yields undefined — the caller then falls back to its own backoff curve.
 */
export function secondsToMs(value: unknown): number | undefined {
  const n = typeof value === "string" ? Number(value) : value;
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0) return undefined;
  return Math.ceil(n * 1000);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
