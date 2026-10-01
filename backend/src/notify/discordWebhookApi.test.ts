import { describe, expect, it } from "vitest";

import {
  DISCORD_CODE_INVALID_WEBHOOK_TOKEN,
  DISCORD_CODE_MISSING_ACCESS,
  DISCORD_CODE_MISSING_PERMISSIONS,
  DISCORD_CODE_UNKNOWN_CHANNEL,
  DISCORD_CODE_UNKNOWN_WEBHOOK,
  DISCORD_CONTENT_MAX,
  DISCORD_WEBHOOK_URL_RE,
  type DiscordResult,
  DiscordWebhookClient,
  buildDiscordExecuteBody,
  canonicalDiscordWebhookUrl,
  clampDiscordContent,
  classifyDiscordFailure,
  describeDiscordFailure,
  discordTokenFromUrl,
  interpretDiscordResponse,
  parseDiscordRateLimitHeaders,
  parseDiscordRetryAfterMs,
  parseDiscordWebhookUrl,
  redactDiscordWebhookToken,
} from "./discordWebhookApi";

const ID = "123456789012345678";
const TOKEN = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdEfGhIjKlMnOpQrStUvWxYz0123"; // 68 chars
const CANONICAL = `https://discord.com/api/webhooks/${ID}/${TOKEN}`;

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
function failed<T>(result: DiscordResult<T>): Extract<DiscordResult<T>, { ok: false }> {
  if (result.ok) throw new Error("expected a failed result");
  return result;
}

describe("webhook URL regex", () => {
  it.each([
    [CANONICAL, true],
    [`${CANONICAL}/`, true],
    [`https://discordapp.com/api/webhooks/${ID}/${TOKEN}`, true],
    [`https://ptb.discord.com/api/webhooks/${ID}/${TOKEN}`, true],
    [`https://canary.discord.com/api/webhooks/${ID}/${TOKEN}`, true],
    [`https://canary.discordapp.com/api/v10/webhooks/${ID}/${TOKEN}`, true],
    [`https://discord.com/api/v9/webhooks/${ID}/${TOKEN}`, true],
    [`https://discord.com/api/webhooks/12345678901234567/${TOKEN}`, true], // 17-digit id
    [`https://discord.com/api/webhooks/12345678901234567890/${TOKEN}`, true], // 20-digit id
    [`https://discord.com/api/webhooks/${ID}/${"a".repeat(60)}`, true],
    [`https://discord.com/api/webhooks/${ID}/${"a".repeat(80)}`, true],
    // rejects
    [`${CANONICAL}?wait=true`, false],
    [`${CANONICAL}#frag`, false],
    [`http://discord.com/api/webhooks/${ID}/${TOKEN}`, false],
    [`https://discord.com.evil.test/api/webhooks/${ID}/${TOKEN}`, false],
    [`https://evil.test/discord.com/api/webhooks/${ID}/${TOKEN}`, false],
    [`https://beta.discord.com/api/webhooks/${ID}/${TOKEN}`, false],
    [`https://discord.gg/api/webhooks/${ID}/${TOKEN}`, false],
    [`https://discord.com/webhooks/${ID}/${TOKEN}`, false],
    [`https://discord.com/api/webhooks/${ID}`, false],
    [`https://discord.com/api/webhooks/${ID}/${TOKEN}/messages/1`, false],
    [`https://discord.com/api/webhooks/1234567890123456/${TOKEN}`, false], // 16-digit id
    [`https://discord.com/api/webhooks/123456789012345678901/${TOKEN}`, false], // 21-digit id
    [`https://discord.com/api/webhooks/${ID}/${"a".repeat(59)}`, false],
    [`https://discord.com/api/webhooks/${ID}/${"a".repeat(81)}`, false],
    [`https://discord.com/api/webhooks/${ID}/${"a".repeat(60)}.`, false],
    [`https://discord.com/api/webhooks/abc/${TOKEN}`, false],
    ["", false],
    ["https://hooks.slack.com/services/T0/B0/x", false],
  ])("%s → %s", (url, ok) => {
    expect(DISCORD_WEBHOOK_URL_RE.test(url)).toBe(ok);
    expect(parseDiscordWebhookUrl(url) !== null).toBe(ok);
  });

  it("canonicalises every accepted variant to https://discord.com/api/webhooks/{id}/{token}", () => {
    for (const url of [
      `https://ptb.discord.com/api/v10/webhooks/${ID}/${TOKEN}/`,
      `https://discordapp.com/api/webhooks/${ID}/${TOKEN}`,
      `  ${CANONICAL}  `,
    ]) {
      expect(parseDiscordWebhookUrl(url)).toEqual({ webhookId: ID, token: TOKEN, url: CANONICAL });
    }
    expect(canonicalDiscordWebhookUrl(ID, TOKEN)).toBe(CANONICAL);
  });
});

describe("redaction", () => {
  it("recovers the token from any webhook-looking URL and scrubs it out of a thrown message", () => {
    expect(discordTokenFromUrl(CANONICAL)).toBe(TOKEN);
    expect(discordTokenFromUrl("https://relay.example.test/api/webhooks/1/shorttoken")).toBe("shorttoken");
    expect(discordTokenFromUrl("https://ntfy.sh/topic")).toBeUndefined();
    const thrown = `request to ${CANONICAL}?wait=true failed, reason: ECONNRESET`;
    const out = redactDiscordWebhookToken(thrown, TOKEN);
    expect(out).not.toContain(TOKEN);
    expect(out).toBe(`request to https://discord.com/api/webhooks/${ID}/[redacted]?wait=true failed, reason: ECONNRESET`);
    expect(redactDiscordWebhookToken("nothing", undefined)).toBe("nothing");
  });
});

describe("execute body", () => {
  it("disables every mention and clamps content to 2000", () => {
    expect(buildDiscordExecuteBody({ content: "hi @everyone <@123>" })).toEqual({
      content: "hi @everyone <@123>",
      allowed_mentions: { parse: [] },
    });
    const long = buildDiscordExecuteBody({ content: "x".repeat(5000), username: "Nest Alerts", flags: 4 });
    expect(String(long.content)).toHaveLength(DISCORD_CONTENT_MAX);
    expect(String(long.content).endsWith("…")).toBe(true);
    expect(long.username).toBe("Nest Alerts");
    expect(long.flags).toBe(4);
    expect(long).not.toHaveProperty("avatar_url");
  });

  it("clamps without splitting a surrogate pair: an emoji straddling the cut is dropped whole", () => {
    // Regression: slice() cut between the two UTF-16 units of "😀" at 1999,
    // leaving a lone high surrogate before the ellipsis; JSON.stringify emitted
    // "\ud83d" in the body and Discord answered 400.
    const out = clampDiscordContent(`${"a".repeat(1998)}😀${"b".repeat(50)}`);
    expect(out).toBe(`${"a".repeat(1998)}…`);
    expect(out.length).toBeLessThanOrEqual(DISCORD_CONTENT_MAX);
    expect(JSON.stringify(out)).not.toContain("\\ud83d");
    // Through the body builder too, which is what execute() actually serialises.
    const body = buildDiscordExecuteBody({ content: `${"a".repeat(1998)}😀${"b".repeat(50)}` });
    expect(JSON.stringify(body)).not.toContain("\\ud83d");
    expect(String(body.content).length).toBeLessThanOrEqual(DISCORD_CONTENT_MAX);
    // Short text is untouched; plain over-long ASCII still ends with the ellipsis at the cap.
    expect(clampDiscordContent("short 😀")).toBe("short 😀");
    const ascii = clampDiscordContent("x".repeat(2500));
    expect(ascii).toHaveLength(DISCORD_CONTENT_MAX);
    expect(ascii.endsWith("…")).toBe(true);
  });
});

describe("rate limit parsing", () => {
  it("reads retry_after as float SECONDS → ms, never as ms", () => {
    const h = new Headers();
    expect(parseDiscordRetryAfterMs(h, { message: "You are being rate limited.", retry_after: 1.234, global: false })).toBe(1234);
    expect(parseDiscordRetryAfterMs(h, { retry_after: 64.57 })).toBe(64570);
    expect(parseDiscordRetryAfterMs(h, { retry_after: 2 })).toBe(2000);
    expect(parseDiscordRetryAfterMs(h, { retry_after: "0.25" })).toBe(250);
  });

  it("falls back to X-RateLimit-Reset-After, then Retry-After, then undefined", () => {
    expect(parseDiscordRetryAfterMs(new Headers({ "x-ratelimit-reset-after": "0.75" }), undefined)).toBe(750);
    expect(parseDiscordRetryAfterMs(new Headers({ "retry-after": "3" }), undefined)).toBe(3000);
    expect(parseDiscordRetryAfterMs(new Headers(), undefined)).toBeUndefined();
    expect(parseDiscordRetryAfterMs(new Headers(), { retry_after: -1 })).toBeUndefined();
  });

  it("reads the X-RateLimit-* family and the global flag", () => {
    const headers = new Headers({
      "x-ratelimit-limit": "5",
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset-after": "1.5",
      "x-ratelimit-bucket": "abc123",
      "x-ratelimit-scope": "shared",
    });
    expect(parseDiscordRateLimitHeaders(headers)).toEqual({
      limit: 5,
      remaining: 0,
      resetAfterMs: 1500,
      bucket: "abc123",
      scope: "shared",
      global: false,
    });
    expect(parseDiscordRateLimitHeaders(new Headers({ "x-ratelimit-global": "true" })).global).toBe(true);
    expect(parseDiscordRateLimitHeaders(new Headers(), { global: true }).global).toBe(true);
    expect(parseDiscordRateLimitHeaders(new Headers())).toEqual({ global: false });
  });
});

describe("classification", () => {
  it.each([
    [401, DISCORD_CODE_INVALID_WEBHOOK_TOKEN, "terminal"],
    [404, DISCORD_CODE_UNKNOWN_WEBHOOK, "terminal"],
    [404, DISCORD_CODE_UNKNOWN_CHANNEL, "terminal"],
    [403, DISCORD_CODE_MISSING_PERMISSIONS, "terminal"],
    [403, DISCORD_CODE_MISSING_ACCESS, "terminal"],
    // No JSON code = not Discord speaking (Cloudflare challenge / 1015 page): never suspend.
    [401, undefined, "transient"],
    [404, undefined, "transient"],
    [403, undefined, "transient"],
    // A Discord code that is not a dead-webhook pair: refused, dropped, not suspended.
    [401, 0, "rejected"], // "401: Unauthorized" generic envelope
    [404, 10004, "rejected"], // unknown guild — not a pinned pair
    [404, 0, "rejected"], // "404: Not Found" — wrong route, our bug
    [403, DISCORD_CODE_UNKNOWN_WEBHOOK, "rejected"], // code from another status family
    [429, undefined, "rate-limited"],
    [429, 0, "rate-limited"],
    [400, 50006, "rejected"], // empty message — our bug
    [400, 50035, "rejected"], // invalid form body — our bug
    [400, undefined, "rejected"],
    [500, undefined, "transient"],
    [502, undefined, "transient"],
    [0, undefined, "transient"],
    [418, undefined, "rejected"],
  ])("http %s code %s → %s", (status, code, expected) => {
    expect(classifyDiscordFailure(status, code)).toBe(expected);
  });
});

describe("interpretDiscordResponse", () => {
  it("treats 204 with no body as success", async () => {
    const result = await interpretDiscordResponse(new Response(null, { status: 204 }), TOKEN);
    expect(result).toMatchObject({ ok: true, status: 204 });
  });

  it("carries Discord's code and message on a dead webhook", async () => {
    const result = await interpretDiscordResponse(json({ message: "Unknown Webhook", code: 10015 }, 404), TOKEN);
    expect(result).toMatchObject({ ok: false, status: 404, code: 10015, message: "Unknown Webhook", failure: "terminal" });
    expect(describeDiscordFailure(result)).toBe("http 404 — discord 10015 — Unknown Webhook");
  });

  it("carries retryAfterMs in seconds→ms and the global flag on a 429", async () => {
    const res = json(
      { message: "You are being rate limited.", retry_after: 2.5, global: true },
      429,
      { "x-ratelimit-global": "true", "x-ratelimit-scope": "global" },
    );
    const result = await interpretDiscordResponse(res, TOKEN);
    expect(result).toMatchObject({ ok: false, status: 429, failure: "rate-limited", retryAfterMs: 2500 });
    expect(result.rateLimit.global).toBe(true);
    expect(describeDiscordFailure(result)).toBe("http 429 — You are being rate limited. — retry after 3s (global)");
  });

  it("describes a bare non-JSON failure as http <status>", async () => {
    const result = await interpretDiscordResponse(new Response("nope", { status: 500 }), TOKEN);
    expect(describeDiscordFailure(result)).toBe("http 500");
  });

  it("leaves retryAfterMs undefined on a 429 that carried no retry value (Cloudflare 1015 page)", async () => {
    // Regression: this used to come back as retryAfterMs: 0, which a worker
    // honouring the contract would sleep for and re-send at once, in a loop.
    const result = failed(await interpretDiscordResponse(new Response("<html>error 1015</html>", { status: 429 }), TOKEN));
    expect(result).toMatchObject({ status: 429, failure: "rate-limited" });
    expect(result.retryAfterMs).toBeUndefined();
    expect("retryAfterMs" in result).toBe(false);
    expect(describeDiscordFailure(result)).toBe("http 429");
  });

  it("honours a standard Retry-After header on a 429 with no JSON body", async () => {
    const result = await interpretDiscordResponse(new Response("", { status: 429, headers: { "retry-after": "12" } }), TOKEN);
    expect(result).toMatchObject({ ok: false, failure: "rate-limited", retryAfterMs: 12_000 });
    expect(describeDiscordFailure(result)).toBe("http 429 — retry after 12s");
  });

  it.each([401, 403, 404])("classifies a code-less HTML %s as transient, never terminal", async (status) => {
    // Regression: an edge/WAF page in front of discord.com used to suspend the contact.
    const result = failed(await interpretDiscordResponse(new Response("<html>blocked</html>", { status }), TOKEN));
    expect(result).toMatchObject({ status, failure: "transient" });
    expect(result.code).toBeUndefined();
    expect(describeDiscordFailure(result)).toBe(`http ${status}`);
  });

  it("still suspends on the documented status+code pairs, and only on those", async () => {
    const dead = await interpretDiscordResponse(json({ message: "Invalid Webhook Token", code: 50027 }, 401), TOKEN);
    expect(dead).toMatchObject({ failure: "terminal", code: 50027 });
    const generic = await interpretDiscordResponse(json({ message: "401: Unauthorized", code: 0 }, 401), TOKEN);
    expect(generic).toMatchObject({ failure: "rejected", code: 0 });
  });

  it("redacts the token from Discord's message", async () => {
    const result = await interpretDiscordResponse(json({ message: `bad ${TOKEN}`, code: 50027 }, 401), TOKEN);
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  });
});

describe("DiscordWebhookClient", () => {
  it("probe is a GET with no body and returns display ids only", async () => {
    const { fetchImpl, calls } = fakeFetch(() =>
      json({ id: ID, type: 1, guild_id: "999888777666555444", channel_id: "111222333444555666", name: "nest-alerts", token: TOKEN, url: CANONICAL }),
    );
    const client = DiscordWebhookClient.fromUrl(`https://ptb.discord.com/api/v10/webhooks/${ID}/${TOKEN}`, { fetchImpl, timeoutMs: 1000 });
    expect(client).not.toBeNull();
    const result = await client!.probe();
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(CANONICAL);
    expect(calls[0].init.method).toBe("GET");
    expect(calls[0].init.body).toBeUndefined();
    expect(result.ok && result.result).toEqual({
      webhookId: ID,
      guildId: "999888777666555444",
      channelId: "111222333444555666",
      name: "nest-alerts",
    });
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  });

  it("probe reports a dead webhook as terminal with Discord's code", async () => {
    const { fetchImpl } = fakeFetch(() => json({ message: "Invalid Webhook Token", code: 50027 }, 401));
    const result = await DiscordWebhookClient.fromUrl(CANONICAL, { fetchImpl })!.probe();
    expect(result).toMatchObject({ ok: false, status: 401, code: 50027, failure: "terminal" });
  });

  it("execute POSTs the shared body to the canonical URL and treats 204 as ok", async () => {
    const { fetchImpl, calls } = fakeFetch(() => new Response(null, { status: 204, headers: { "x-ratelimit-remaining": "4" } }));
    const client = DiscordWebhookClient.fromUrl(CANONICAL, { fetchImpl })!;
    const result = await client.execute({ content: "Nest alert — CASHCAT/WETH" });
    expect(result.ok).toBe(true);
    expect(result.rateLimit.remaining).toBe(4);
    expect(calls[0].url).toBe(CANONICAL);
    expect(calls[0].init.method).toBe("POST");
    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      content: "Nest alert — CASHCAT/WETH",
      allowed_mentions: { parse: [] },
    });
    await client.execute({ content: "x" }, { wait: true, threadId: "42" });
    expect(calls[1].url).toBe(`${CANONICAL}?wait=true&thread_id=42`);
  });

  it("never throws: a thrown fetch becomes a redacted transient result", async () => {
    const { fetchImpl } = fakeFetch((c) => {
      throw new Error(`request to ${c.url} failed`);
    });
    const client = DiscordWebhookClient.fromUrl(CANONICAL, { fetchImpl })!;
    const result = await client.execute({ content: "x" });
    expect(result).toMatchObject({ ok: false, status: 0, failure: "transient" });
    expect(!result.ok && result.message).not.toContain(TOKEN);
    expect(!result.ok && result.message).toContain("[redacted]");
    expect(client.redact(`x ${TOKEN} y`)).toBe("x [redacted] y");
    expect(client.webhookId).toBe(ID);
  });

  it("fromUrl refuses anything the regex refuses", () => {
    expect(DiscordWebhookClient.fromUrl(`${CANONICAL}?wait=true`)).toBeNull();
    expect(DiscordWebhookClient.fromUrl("https://hooks.slack.com/services/T0/B0/x")).toBeNull();
  });
});
