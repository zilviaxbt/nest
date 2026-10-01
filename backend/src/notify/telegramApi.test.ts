import { describe, expect, it } from "vitest";

import {
  TELEGRAM_BOT_TOKEN_RE,
  TELEGRAM_CHAT_ID_RE,
  TELEGRAM_TEXT_MAX,
  TelegramBotApi,
  type TelegramResult,
  buildTelegramSendMessageBody,
  clampTelegramText,
  classifyTelegramFailure,
  classifyTelegramHttpFailure,
  describeTelegramFailure,
  interpretTelegramResponse,
  parseTelegramBotToken,
  parseTelegramBotUrl,
  parseTelegramRetryAfterMs,
  redactTelegramToken,
  telegramMethodUrl,
} from "./telegramApi";

const BOT_ID = "7123456789";
const SECRET = "AAHxyz_secretpart-0123456789abcdefghij";
const TOKEN = `${BOT_ID}:${SECRET}`;

interface Captured {
  url: string;
  init: RequestInit;
}

function fakeFetch(respond: (c: Captured) => Response | Promise<Response>): { fetchImpl: typeof fetch; calls: Captured[] } {
  const calls: Captured[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const c = { url: String(input), init: init ?? {} };
    calls.push(c);
    return respond(c);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

/** Narrow a result to its failure arm, failing the test if it succeeded. */
function failed<T>(result: TelegramResult<T>): Extract<TelegramResult<T>, { ok: false }> {
  if (result.ok) throw new Error("expected a failed result");
  return result;
}

describe("token and chat id shapes", () => {
  it.each([
    [TOKEN, true],
    ["123456:" + "a".repeat(30), true],
    ["123456789012:" + "Z_-".repeat(16) + "aa", true],
    ["12345:" + "a".repeat(35), false], // bot id too short
    ["1234567890123:" + "a".repeat(35), false], // bot id too long
    [`${BOT_ID}:short`, false],
    [`${BOT_ID}:${"a".repeat(51)}`, false],
    [`${BOT_ID}:${"a".repeat(30)}!`, false],
    [`bot${TOKEN}`, false],
    ["", false],
  ])("token %j → %s", (token, ok) => {
    expect(TELEGRAM_BOT_TOKEN_RE.test(token)).toBe(ok);
  });

  it("parses the public bot id and the secret half", () => {
    expect(parseTelegramBotToken(TOKEN)).toEqual({ botId: BOT_ID, secret: SECRET });
    expect(parseTelegramBotToken(` ${TOKEN} `)).toEqual({ botId: BOT_ID, secret: SECRET });
    expect(parseTelegramBotToken("garbage")).toBeNull();
  });

  it.each([
    ["42", true],
    ["-100123456789", true],
    ["-1", true],
    ["0", true],
    ["+42", false],
    ["12a", false],
    ["", false],
    ["-", false],
    ["1".repeat(21), false],
  ])("chat id %j → %s", (id, ok) => {
    expect(TELEGRAM_CHAT_ID_RE.test(id)).toBe(ok);
  });
});

describe("URLs", () => {
  it("builds and parses /bot<token>/<method>", () => {
    const url = telegramMethodUrl(TOKEN, "sendMessage");
    expect(url).toBe(`https://api.telegram.org/bot${TOKEN}/sendMessage`);
    expect(parseTelegramBotUrl(url)).toEqual({ token: TOKEN, method: "sendMessage", origin: "https://api.telegram.org" });
    expect(parseTelegramBotUrl(`http://127.0.0.1:8081/bot${TOKEN}/sendMessage/`)).toEqual({
      token: TOKEN,
      method: "sendMessage",
      origin: "http://127.0.0.1:8081",
    });
    expect(parseTelegramBotUrl("https://hooks.slack.com/services/T0/B0/x")).toBeNull();
    expect(parseTelegramBotUrl("not a url")).toBeNull();
  });
});

describe("sendMessage body", () => {
  it("uses link_preview_options, never the retired disable_web_page_preview, and no parse_mode", () => {
    const body = buildTelegramSendMessageBody("-100123", "hello — 100% (ok)");
    expect(body).toEqual({
      chat_id: "-100123",
      text: "hello — 100% (ok)",
      link_preview_options: { is_disabled: true },
    });
    expect(body).not.toHaveProperty("disable_web_page_preview");
    expect(body).not.toHaveProperty("parse_mode");
  });

  it("adds the optional fields only when asked and clamps the text at 4096", () => {
    const body = buildTelegramSendMessageBody("42", "x".repeat(5000), { disableNotification: true, messageThreadId: 7 });
    expect(body.disable_notification).toBe(true);
    expect(body.message_thread_id).toBe(7);
    expect(String(body.text)).toHaveLength(TELEGRAM_TEXT_MAX);
    expect(String(body.text).endsWith("…")).toBe(true);
  });

  it("clamps without splitting a surrogate pair: an emoji straddling the 4096 cut is dropped whole", () => {
    // Regression: slice() cut between the two UTF-16 units of "😀" at 4095,
    // leaving a lone high surrogate before the ellipsis; JSON.stringify emitted
    // "\ud83d" in the body and the Bot API answered 400.
    const out = clampTelegramText(`${"a".repeat(4094)}😀zzz`);
    expect(out).toBe(`${"a".repeat(4094)}…`);
    expect(out.length).toBeLessThanOrEqual(TELEGRAM_TEXT_MAX);
    expect(JSON.stringify(out)).not.toContain("\\ud83d");
    const body = buildTelegramSendMessageBody("42", `${"a".repeat(4094)}😀zzz`);
    expect(JSON.stringify(body)).not.toContain("\\ud83d");
    expect(String(body.text).length).toBeLessThanOrEqual(TELEGRAM_TEXT_MAX);
    // Short text is untouched; plain over-long ASCII still ends with the ellipsis at the cap.
    expect(clampTelegramText("short 😀")).toBe("short 😀");
    const ascii = clampTelegramText("x".repeat(5000));
    expect(ascii).toHaveLength(TELEGRAM_TEXT_MAX);
    expect(ascii.endsWith("…")).toBe(true);
  });
});

describe("retry_after and classification", () => {
  it("reads parameters.retry_after as SECONDS and returns milliseconds", () => {
    expect(parseTelegramRetryAfterMs({ ok: false, error_code: 429, parameters: { retry_after: 3 } })).toBe(3000);
    expect(parseTelegramRetryAfterMs({ ok: false, error_code: 429, parameters: { retry_after: 0.5 } })).toBe(500);
    expect(parseTelegramRetryAfterMs({ ok: false, error_code: 429, parameters: {} })).toBeUndefined();
    expect(parseTelegramRetryAfterMs({ ok: false, error_code: 429 })).toBeUndefined();
    expect(parseTelegramRetryAfterMs(undefined)).toBeUndefined();
  });

  it.each([
    [429, "Too Many Requests: retry after 5", "rate-limited"],
    [403, "Forbidden: bot was blocked by the user", "terminal"],
    [403, "Forbidden: user is deactivated", "terminal"],
    [403, "Forbidden: bot can't initiate conversation with a user", "terminal"],
    [401, "Unauthorized", "terminal"],
    [404, "Not Found", "terminal"],
    [400, "Bad Request: chat not found", "terminal"],
    [400, "Bad Request: group chat was upgraded to a supergroup chat", "terminal"],
    [400, "Bad Request: message is too long", "rejected"],
    [400, "Bad Request: text must be non-empty", "rejected"],
    [500, "Internal Server Error", "transient"],
    [502, "Bad Gateway", "transient"],
    [undefined, "fetch failed", "transient"],
  ])("error_code %s %j → %s", (code, description, expected) => {
    expect(classifyTelegramFailure(code, description)).toBe(expected);
  });

  it.each([
    [429, "rate-limited"],
    [403, "transient"], // an edge 403 page is not "bot was blocked by the user"
    [401, "transient"],
    [404, "transient"],
    [400, "transient"],
    [502, "transient"],
    [0, "transient"],
  ])("non-envelope http %s → %s (never terminal)", (status, expected) => {
    expect(classifyTelegramHttpFailure(status)).toBe(expected);
  });
});

describe("redaction", () => {
  it("scrubs the token and its secret half out of a thrown URL", () => {
    const thrown = `request to https://api.telegram.org/bot${TOKEN}/sendMessage failed, reason: ECONNRESET`;
    const out = redactTelegramToken(thrown, TOKEN);
    expect(out).not.toContain(SECRET);
    expect(out).toContain(`bot${BOT_ID}:[redacted]/sendMessage`);
    expect(redactTelegramToken(`bare ${SECRET} here`, TOKEN)).toBe("bare [redacted] here");
    expect(redactTelegramToken("nothing here", TOKEN)).toBe("nothing here");
    expect(redactTelegramToken("no token known", undefined)).toBe("no token known");
  });

  it("still redacts a token that does not match the strict shape", () => {
    expect(redactTelegramToken("saw weird-token-shape-1234 once", "weird-token-shape-1234")).toBe("saw [redacted] once");
  });

  it("does not replace a malformed token shorter than 8 chars — the redactAll floor applies to the whole token too", () => {
    // Regression: a WebhookTransport built from https://api.telegram.org/botX/sendMessage
    // turned "request to X failed: EXAMPLE" into "request to [redacted] failed: E[redacted]AMPLE".
    expect(redactTelegramToken("request to X failed: EXAMPLE", "X")).toBe("request to X failed: EXAMPLE");
    expect(redactTelegramToken("saw 1234567 here", "1234567")).toBe("saw 1234567 here");
    expect(redactTelegramToken("saw 12345678 here", "12345678")).toBe("saw [redacted] here");
  });

  it("still fully redacts a well-formed token, bare and embedded in a URL", () => {
    const out = redactTelegramToken(`GET https://api.telegram.org/bot${TOKEN}/getMe then ${TOKEN} again`, TOKEN);
    expect(out).toBe(`GET https://api.telegram.org/bot${BOT_ID}:[redacted]/getMe then ${BOT_ID}:[redacted] again`);
    expect(out).not.toContain(SECRET);
  });
});

describe("interpretTelegramResponse", () => {
  it("prefers the envelope over the HTTP status, on 4xx too", async () => {
    const res = json({ ok: false, error_code: 429, description: "Too Many Requests: retry after 7", parameters: { retry_after: 7 } }, 429);
    const result = await interpretTelegramResponse(res, TOKEN);
    expect(result).toMatchObject({ ok: false, status: 429, errorCode: 429, failure: "rate-limited", retryAfterMs: 7000 });
    expect(describeTelegramFailure(result)).toBe("http 429 — Too Many Requests: retry after 7 — retry after 7s");
  });

  it("surfaces migrate_to_chat_id as a string", async () => {
    const res = json(
      { ok: false, error_code: 400, description: "Bad Request: group chat was upgraded to a supergroup chat", parameters: { migrate_to_chat_id: -1001234567890 } },
      400,
    );
    const result = await interpretTelegramResponse(res, TOKEN);
    expect(result).toMatchObject({ ok: false, failure: "terminal", migrateToChatId: "-1001234567890" });
  });

  it("falls back to the status when the body is not an envelope", async () => {
    const result = await interpretTelegramResponse(new Response("<html>bad gateway</html>", { status: 502 }), TOKEN);
    expect(result).toMatchObject({ ok: false, status: 502, failure: "transient" });
    expect(describeTelegramFailure(result)).toBe("http 502");
    const okNoBody = await interpretTelegramResponse(new Response(null, { status: 200 }), TOKEN);
    expect(okNoBody.ok).toBe(true);
  });

  it.each([401, 403, 404])("treats a non-envelope %s as transient with no errorCode, never terminal", async (status) => {
    // Regression: an HTML 403 from the edge used to classify as "terminal" and
    // would have suspended + purged the contact under the worker's 403 rule.
    const result = failed(await interpretTelegramResponse(new Response("<html>blocked</html>", { status }), TOKEN));
    expect(result).toMatchObject({ status, failure: "transient" });
    expect(result.errorCode).toBeUndefined();
    expect(describeTelegramFailure(result)).toBe(`http ${status}`);
  });

  it("leaves retryAfterMs undefined on a non-envelope 429 with no Retry-After (never 0)", async () => {
    const result = failed(await interpretTelegramResponse(new Response("<html>429</html>", { status: 429 }), TOKEN));
    expect(result).toMatchObject({ status: 429, failure: "rate-limited" });
    expect(result.retryAfterMs).toBeUndefined();
    expect("retryAfterMs" in result).toBe(false);
    expect(describeTelegramFailure(result)).toBe("http 429");
  });

  it("honours a Retry-After header on a non-envelope 429", async () => {
    const result = failed(await interpretTelegramResponse(new Response("", { status: 429, headers: { "retry-after": "30" } }), TOKEN));
    expect(result).toMatchObject({ failure: "rate-limited", retryAfterMs: 30_000 });
    expect(describeTelegramFailure(result)).toBe("http 429 — retry after 30s");
  });

  it("leaves retryAfterMs undefined on an envelope 429 that carries no parameters.retry_after", async () => {
    const result = failed(await interpretTelegramResponse(json({ ok: false, error_code: 429, description: "Too Many Requests" }, 429), TOKEN));
    expect(result).toMatchObject({ errorCode: 429, failure: "rate-limited" });
    expect(result.retryAfterMs).toBeUndefined();
    expect(describeTelegramFailure(result)).toBe("http 429 — Too Many Requests");
  });

  it("redacts the token from a description", async () => {
    const res = json({ ok: false, error_code: 401, description: `Unauthorized: bot${TOKEN} rejected` }, 401);
    const result = await interpretTelegramResponse(res, TOKEN);
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });
});

describe("TelegramBotApi", () => {
  it("posts sendMessage to /bot<token>/sendMessage with the shared body and returns the message", async () => {
    const { fetchImpl, calls } = fakeFetch(() => json({ ok: true, result: { message_id: 9, chat: { id: 42, type: "private" } } }));
    const api = new TelegramBotApi(TOKEN, { fetchImpl, timeoutMs: 1000 });
    expect(api.botId).toBe(BOT_ID);
    const result = await api.sendMessage("42", "hi");
    expect(result).toMatchObject({ ok: true, status: 200, result: { message_id: 9 } });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`https://api.telegram.org/bot${TOKEN}/sendMessage`);
    expect(calls[0].init.method).toBe("POST");
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ chat_id: "42", text: "hi", link_preview_options: { is_disabled: true } });
    expect(calls[0].init.signal).toBeInstanceOf(AbortSignal);
  });

  it("getMe and getChat hit their methods; getChat carries the chat id", async () => {
    const { fetchImpl, calls } = fakeFetch((c) =>
      c.url.endsWith("/getMe")
        ? json({ ok: true, result: { id: 7123456789, is_bot: true, first_name: "Nest", username: "NestOpsBot" } })
        : json({ ok: true, result: { id: -100123, type: "supergroup", title: "ops" } }),
    );
    const api = new TelegramBotApi(TOKEN, { fetchImpl });
    const me = await api.getMe();
    expect(me.ok && me.result.username).toBe("NestOpsBot");
    const chat = await api.getChat("-100123");
    expect(chat.ok && chat.result.type).toBe("supergroup");
    expect(JSON.parse(String(calls[1].init.body))).toEqual({ chat_id: "-100123" });
  });

  it("never throws: a network failure is a redacted transient result", async () => {
    const { fetchImpl } = fakeFetch((c) => {
      throw new Error(`request to ${c.url} failed`);
    });
    const api = new TelegramBotApi(TOKEN, { fetchImpl });
    const result = await api.sendMessage("42", "hi");
    expect(result).toMatchObject({ ok: false, status: 0, failure: "transient" });
    expect(!result.ok && result.description).not.toContain(SECRET);
    expect(!result.ok && result.description).toContain("[redacted]");
    expect(api.redact(`x ${TOKEN} y`)).toBe(`x ${BOT_ID}:[redacted] y`);
  });

  it("builds from a method URL, honouring a local Bot API origin", async () => {
    const { fetchImpl, calls } = fakeFetch(() => json({ ok: true, result: {} }));
    const api = TelegramBotApi.fromMethodUrl(`http://127.0.0.1:8081/bot${TOKEN}/sendMessage`, { fetchImpl });
    expect(api).not.toBeNull();
    await api!.getMe();
    expect(calls[0].url).toBe(`http://127.0.0.1:8081/bot${TOKEN}/getMe`);
    expect(TelegramBotApi.fromMethodUrl("https://ntfy.sh/topic")).toBeNull();
  });
});
