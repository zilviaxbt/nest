import { describe, expect, it } from "vitest";

import type { ILogger } from "../interfaces";
import type { OpsNotifyConfig } from "../types";
import {
  LogTransport,
  OPS_NOTIFY_TEXT_CAPS,
  WebhookTransport,
  buildOpsNotifyTransport,
  truncateText,
  type OpsNotifyFormat,
  type OpsNotifyMessage,
} from "./opsNotifyTransport";

interface LogCall {
  level: string;
  message: string;
  meta?: Record<string, unknown>;
}

function recordingLogger(): { logger: ILogger; calls: LogCall[] } {
  const calls: LogCall[] = [];
  const mk = (level: string) => (message: string, meta?: Record<string, unknown>) => {
    calls.push({ level, message, meta });
  };
  const logger = {
    debug: mk("debug"),
    info: mk("info"),
    warn: mk("warn"),
    error: mk("error"),
    child: () => logger,
    level: "debug",
  } as unknown as ILogger;
  return { logger, calls };
}

interface Captured {
  url: string;
  init: RequestInit;
}

function fakeFetch(
  respond: () => Response | Promise<Response>,
): { fetchImpl: typeof fetch; calls: Captured[] } {
  const calls: Captured[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return respond();
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const SECRET_URL = "https://discord.com/api/webhooks/123456/AbC-secret-TOKEN";
const MSG: OpsNotifyMessage = {
  kind: "critical",
  title: "[NEST OPS] CRITICAL on node VM (indexer)",
  body: "NEW:\n - rpc: CHAIN HEAD IS STALE — the node's newest block is 5d 19h old.\nHealth: unhealthy (score 60)",
};

function make(format: Exclude<OpsNotifyFormat, "log">, url = SECRET_URL, chatId?: string) {
  const { fetchImpl, calls } = fakeFetch(() => new Response("ok", { status: 200 }));
  const { logger, calls: logs } = recordingLogger();
  const transport = new WebhookTransport(url, format, chatId, logger, fetchImpl, 1_000);
  return { transport, calls, logs };
}

function jsonBody(c: Captured): Record<string, unknown> {
  return JSON.parse(String(c.init.body)) as Record<string, unknown>;
}

function header(c: Captured, name: string): string | undefined {
  return (c.init.headers as Record<string, string>)[name];
}

describe("WebhookTransport payloads", () => {
  it("discord: JSON content with mentions disabled", async () => {
    const { transport, calls } = make("discord");
    const result = await transport.send(MSG);
    expect(result).toEqual({ ok: true, status: 200 });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(SECRET_URL);
    expect(calls[0].init.method).toBe("POST");
    expect(header(calls[0], "content-type")).toBe("application/json");
    expect(jsonBody(calls[0])).toEqual({
      content: `${MSG.title}\n${MSG.body}`,
      allowed_mentions: { parse: [] },
    });
    expect(calls[0].init.signal).toBeInstanceOf(AbortSignal);
  });

  it("slack: JSON text", async () => {
    const { transport, calls } = make("slack", "https://hooks.slack.com/services/T0/B0/xyz");
    await transport.send(MSG);
    expect(jsonBody(calls[0])).toEqual({ text: `${MSG.title}\n${MSG.body}` });
  });

  it("telegram: chat_id + text, previews off via link_preview_options, no parse_mode", async () => {
    const { transport, calls } = make("telegram", "https://api.telegram.org/botTOKEN/sendMessage", "-100123");
    await transport.send(MSG);
    const body = jsonBody(calls[0]);
    expect(body).toEqual({
      chat_id: "-100123",
      text: `${MSG.title}\n${MSG.body}`,
      link_preview_options: { is_disabled: true },
    });
    expect(body).not.toHaveProperty("parse_mode");
    // Bot API 7.0 retired this field; libraries treat it as deprecated.
    expect(body).not.toHaveProperty("disable_web_page_preview");
  });

  it("ntfy: raw text body with Title / Priority / Tags headers per kind", async () => {
    const { transport, calls } = make("ntfy", "https://ntfy.sh/nest-ops-topic");
    await transport.send(MSG);
    await transport.send({ ...MSG, kind: "reminder" });
    await transport.send({ ...MSG, kind: "cleared" });
    await transport.send({ ...MSG, kind: "test" });
    expect(String(calls[0].init.body)).toBe(MSG.body);
    expect(header(calls[0], "content-type")).toMatch(/^text\/plain/);
    expect(header(calls[0], "Title")).toBe(MSG.title);
    expect([header(calls[0], "Priority"), header(calls[0], "Tags")]).toEqual(["5", "rotating_light"]);
    expect([header(calls[1], "Priority"), header(calls[1], "Tags")]).toEqual(["5", "rotating_light"]);
    expect([header(calls[2], "Priority"), header(calls[2], "Tags")]).toEqual(["3", "white_check_mark"]);
    expect([header(calls[3], "Priority"), header(calls[3], "Tags")]).toEqual(["3", "test_tube"]);
  });

  it("generic: a nest-ops envelope with kind, title, body and sentAt", async () => {
    const { transport, calls } = make("generic", "https://receiver.example.test/hook");
    await transport.send(MSG);
    const body = jsonBody(calls[0]);
    expect(body).toMatchObject({ source: "nest-ops", kind: "critical", title: MSG.title, body: MSG.body });
    expect(typeof body.sentAt).toBe("string");
    expect(Number.isNaN(Date.parse(body.sentAt as string))).toBe(false);
  });
});

describe("WebhookTransport truncation", () => {
  const long: OpsNotifyMessage = { kind: "critical", title: "T", body: "x".repeat(10_000) };

  it("caps the text per platform with a trailing ellipsis", async () => {
    for (const format of ["discord", "slack", "telegram"] as const) {
      const { transport, calls } = make(format, "https://h.example.test/x", "1");
      await transport.send(long);
      const body = jsonBody(calls[0]);
      const text = String(format === "discord" ? body.content : body.text);
      expect(text).toHaveLength(OPS_NOTIFY_TEXT_CAPS[format]);
      expect(text.endsWith("…")).toBe(true);
    }
    const ntfy = make("ntfy", "https://ntfy.sh/t");
    await ntfy.transport.send(long);
    expect(String(ntfy.calls[0].init.body)).toHaveLength(OPS_NOTIFY_TEXT_CAPS.ntfy);
    const generic = make("generic", "https://g.example.test/h");
    await generic.transport.send(long);
    expect(String(jsonBody(generic.calls[0]).body)).toHaveLength(OPS_NOTIFY_TEXT_CAPS.generic);
  });

  it("truncateText leaves short text untouched and never exceeds the cap", () => {
    expect(truncateText("abc", 10)).toBe("abc");
    expect(truncateText("abcdef", 6)).toBe("abcdef");
    expect(truncateText("abcdefg", 6)).toBe("abcde…");
    expect(OPS_NOTIFY_TEXT_CAPS.discord).toBeLessThan(2000);
    expect(OPS_NOTIFY_TEXT_CAPS.telegram).toBeLessThan(4096);
  });

  it("truncateText never splits a surrogate pair at the cut", () => {
    // Regression: an emoji straddling the cap left a lone high surrogate before
    // the ellipsis; JSON.stringify emitted "\ud83d" and Discord 400ed the body.
    const cap = OPS_NOTIFY_TEXT_CAPS.discord;
    const out = truncateText(`${"a".repeat(cap - 2)}😀${"b".repeat(50)}`, cap);
    expect(out).toBe(`${"a".repeat(cap - 2)}…`);
    expect(out.length).toBeLessThanOrEqual(cap);
    expect(JSON.stringify(out)).not.toContain("\\ud83d");
    expect(truncateText("short 😀", cap)).toBe("short 😀");
  });

  it("the serialised discord and telegram bodies carry no lone surrogate when an emoji straddles the cap", async () => {
    for (const format of ["discord", "telegram"] as const) {
      const cap = OPS_NOTIFY_TEXT_CAPS[format];
      // title + "\n" is 2 units; the emoji then lands on units cap-2..cap-1 and the cut at cap-1 splits it.
      const msg: OpsNotifyMessage = { kind: "critical", title: "T", body: `${"a".repeat(cap - 4)}😀${"b".repeat(50)}` };
      const { transport, calls } = make(format, "https://h.example.test/x", "1");
      await transport.send(msg);
      const raw = String(calls[0].init.body);
      expect(raw).not.toContain("\\ud83d");
      const body = jsonBody(calls[0]);
      const text = String(format === "discord" ? body.content : body.text);
      expect(text).toBe(`T\n${"a".repeat(cap - 4)}…`);
      expect(text.length).toBeLessThanOrEqual(cap);
    }
  });
});

describe("WebhookTransport failure handling and secrecy", () => {
  it("returns ok:false with the status on a non-2xx and never throws", async () => {
    const { fetchImpl } = fakeFetch(() => new Response("nope", { status: 500 }));
    const { logger, calls: logs } = recordingLogger();
    const transport = new WebhookTransport(SECRET_URL, "discord", undefined, logger, fetchImpl);
    await expect(transport.send(MSG)).resolves.toEqual({ ok: false, status: 500, detail: "http 500" });
    expect(logs.length).toBeGreaterThan(0);
    for (const l of logs) {
      expect(JSON.stringify(l)).not.toContain("secret-TOKEN");
      expect(JSON.stringify(l)).not.toContain(SECRET_URL);
      expect(l.meta).toMatchObject({ format: "discord", host: "discord.com", status: 500 });
    }
  });

  it("turns a thrown AbortError (timeout) into ok:false with a detail", async () => {
    const { fetchImpl } = fakeFetch(() => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    });
    const { logger, calls: logs } = recordingLogger();
    const transport = new WebhookTransport(SECRET_URL, "discord", undefined, logger, fetchImpl);
    const result = await transport.send(MSG);
    expect(result.ok).toBe(false);
    expect(result.detail).toMatch(/timeout/i);
    expect(JSON.stringify(logs)).not.toContain("secret-TOKEN");
  });

  it("exposes only the host of the destination", () => {
    const { transport } = make("discord");
    expect(transport.targetHost).toBe("discord.com");
    expect(JSON.stringify({ host: transport.targetHost, format: transport.format })).not.toContain("secret");
  });

  it("scrubs the URL and its token out of a thrown message before it becomes detail", async () => {
    const discordUrl = `https://discord.com/api/webhooks/123456789012345678/${"T".repeat(68)}`;
    const telegramUrl = "https://api.telegram.org/bot7123456789:AAHxyz_secretpart-0123456789abcdefghij/sendMessage";
    for (const [format, url, secret] of [
      ["discord", discordUrl, "T".repeat(68)],
      ["telegram", telegramUrl, "AAHxyz_secretpart-0123456789abcdefghij"],
      ["slack", "https://hooks.slack.com/services/T0/B0/slack-secret-path", "slack-secret-path"],
    ] as const) {
      const { fetchImpl } = fakeFetch(() => {
        throw new Error(`request to ${url} failed, reason: ECONNRESET; also saw ${secret} alone`);
      });
      const { logger, calls: logs } = recordingLogger();
      const transport = new WebhookTransport(url, format, "1", logger, fetchImpl);
      const result = await transport.send(MSG);
      expect(result.ok).toBe(false);
      expect(result.detail).not.toContain(secret);
      expect(result.detail).toContain("failed, reason: ECONNRESET");
      expect(result.detail).toContain("[redacted]");
      expect(JSON.stringify(logs)).not.toContain(secret);
    }
  });

  it("discord: a dead webhook reads as Discord's code, not just http 404", async () => {
    const { fetchImpl } = fakeFetch(
      () => new Response(JSON.stringify({ message: "Unknown Webhook", code: 10015 }), { status: 404, headers: { "content-type": "application/json" } }),
    );
    const { logger } = recordingLogger();
    const transport = new WebhookTransport(SECRET_URL, "discord", undefined, logger, fetchImpl);
    await expect(transport.send(MSG)).resolves.toEqual({
      ok: false,
      status: 404,
      detail: "http 404 — discord 10015 — Unknown Webhook",
    });
  });

  it("telegram: a 429 reads with retry_after in seconds and never the token", async () => {
    const token = "7123456789:AAHxyz_secretpart-0123456789abcdefghij";
    const { fetchImpl } = fakeFetch(
      () =>
        new Response(
          JSON.stringify({ ok: false, error_code: 429, description: `Too Many Requests: retry after 5 (${token})`, parameters: { retry_after: 5 } }),
          { status: 429, headers: { "content-type": "application/json" } },
        ),
    );
    const { logger } = recordingLogger();
    const transport = new WebhookTransport(`https://api.telegram.org/bot${token}/sendMessage`, "telegram", "42", logger, fetchImpl);
    const result = await transport.send(MSG);
    expect(result.ok).toBe(false);
    expect(result.status).toBe(429);
    expect(result.detail).toContain("retry after 5s");
    expect(result.detail).not.toContain("AAHxyz_secretpart");
  });

  it("telegram: a malformed URL's one-character token is not scrubbed out of every detail string", async () => {
    // Regression: https://api.telegram.org/botX/sendMessage made the transport turn
    // "request to X failed: EXAMPLE" into "request to [redacted] failed: E[redacted]AMPLE".
    const { fetchImpl } = fakeFetch(() => {
      throw new Error("request to X failed: EXAMPLE");
    });
    const { logger } = recordingLogger();
    const transport = new WebhookTransport("https://api.telegram.org/botX/sendMessage", "telegram", "42", logger, fetchImpl);
    await expect(transport.send(MSG)).resolves.toEqual({ ok: false, detail: "request to X failed: EXAMPLE" });
  });

  it("discord: an HTML 429 from the edge never reads as 'retry after 0s'", async () => {
    const { fetchImpl } = fakeFetch(() => new Response("<html>error 1015</html>", { status: 429 }));
    const { logger } = recordingLogger();
    const transport = new WebhookTransport(SECRET_URL, "discord", undefined, logger, fetchImpl);
    await expect(transport.send(MSG)).resolves.toEqual({ ok: false, status: 429, detail: "http 429" });
  });
});

describe("LogTransport (dry run)", () => {
  it("logs the page at info level and reports success", async () => {
    const { logger, calls } = recordingLogger();
    const transport = new LogTransport(logger);
    await expect(transport.send(MSG)).resolves.toEqual({ ok: true });
    expect(transport.format).toBe("log");
    expect(calls).toHaveLength(1);
    expect(calls[0].level).toBe("info");
    expect(calls[0].meta).toMatchObject({ kind: "critical", title: MSG.title, body: MSG.body });
  });
});

describe("buildOpsNotifyTransport", () => {
  const base: OpsNotifyConfig = {
    enabled: true,
    webhookUrl: SECRET_URL,
    format: "discord",
    telegramChatId: undefined,
    remindHours: 24,
    heartbeatUrl: undefined,
  };
  const { logger } = recordingLogger();

  it("builds a webhook transport for a complete config", () => {
    const t = buildOpsNotifyTransport(base, logger);
    expect(t).toBeInstanceOf(WebhookTransport);
    expect(t?.format).toBe("discord");
    expect(t?.targetHost).toBe("discord.com");
  });

  it("returns null whenever the config cannot deliver — refuse to guess", () => {
    expect(buildOpsNotifyTransport({ ...base, enabled: false }, logger)).toBeNull();
    expect(buildOpsNotifyTransport({ ...base, webhookUrl: undefined }, logger)).toBeNull();
    expect(buildOpsNotifyTransport({ ...base, format: undefined }, logger)).toBeNull();
    expect(buildOpsNotifyTransport({ ...base, webhookUrl: "ftp://x.test/hook" }, logger)).toBeNull();
    expect(buildOpsNotifyTransport({ ...base, webhookUrl: "not a url" }, logger)).toBeNull();
    expect(buildOpsNotifyTransport({ ...base, format: "telegram", telegramChatId: undefined }, logger)).toBeNull();
    expect(buildOpsNotifyTransport({ ...base, format: "telegram", telegramChatId: "42" }, logger)).not.toBeNull();
  });

  it("builds the dry-run log transport without needing a URL", () => {
    const t = buildOpsNotifyTransport({ ...base, format: "log", webhookUrl: undefined }, logger);
    expect(t).toBeInstanceOf(LogTransport);
  });
});
