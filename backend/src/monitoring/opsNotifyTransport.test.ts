import { describe, expect, it } from "vitest";

import type { IExplorerMeta } from "../database/repositories/explorer";
import type { ILogger } from "../interfaces";
import type { OpsNotifyConfig } from "../types";
import { META_OPS_NOTIFY_STATE, OPS_NOTIFY_STATE_VERSION, OpsNotifier } from "./OpsNotifier";
import {
  FanoutTransport,
  LogTransport,
  OPS_NOTIFY_TEXT_CAPS,
  WebhookTransport,
  buildOpsNotifyChannels,
  buildOpsNotifyTransport,
  opsNotifyChannelId,
  opsNotifyChannelStatuses,
  truncateText,
  type OpsNotifyChannelTransport,
  type OpsNotifyWireFormat,
  type OpsNotifyMessage,
  type OpsNotifyTransport,
  type OpsSendResult,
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

function make(format: Exclude<OpsNotifyWireFormat, "log">, url = SECRET_URL, chatId?: string) {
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

// ------------------------------------------------------------ fan-out -----

const DC_ID = "112233445566778899";
const DC_TOKEN = "Zq7Kx2Lm9Pw4Rt6Yb1Nc8Vd3Hs5Jf0Ga-Ue_Io2Ty7Re4Wq9Lk3Mn6Bv1Cx8Zs5Ad0Fg";
const DC_URL = `https://discord.com/api/webhooks/${DC_ID}/${DC_TOKEN}`;
const TG_BOT_ID = "7123456789";
const TG_SECRET = "AAHq9Zr2Xw7Lm4Kp1Nv8Bt3Yc6Js5Df0Ge-Hu_Io";
const TG_TOKEN = `${TG_BOT_ID}:${TG_SECRET}`;
const TG_CHAT = "-1001234567890";

/** Every 5-character window of every secret: none may appear in a served string. */
function expectNoSecret(serialised: string, secrets: readonly string[]): void {
  for (const secret of secrets) {
    expect(serialised.includes(secret)).toBe(false);
    for (let i = 0; i + 5 <= secret.length; i += 1) {
      if (serialised.includes(secret.slice(i, i + 5))) {
        throw new Error(`a 5-character window of a stored secret leaked at offset ${i}`);
      }
    }
  }
}

class FakeChannel implements OpsNotifyChannelTransport {
  public readonly targetHost: string;
  public readonly sent: OpsNotifyMessage[] = [];

  constructor(
    public readonly channelId: string,
    public readonly format: OpsNotifyWireFormat,
    private readonly respond: () => Promise<OpsSendResult>,
  ) {
    this.targetHost = channelId.split("@")[1] ?? "?";
  }

  public async send(message: OpsNotifyMessage): Promise<OpsSendResult> {
    this.sent.push(message);
    return this.respond();
  }
}

const okChannel = (id: string, format: OpsNotifyWireFormat = "discord") =>
  new FakeChannel(id, format, async () => ({ ok: true, status: 204 }));
const failChannel = (id: string, detail: string, format: OpsNotifyWireFormat = "telegram") =>
  new FakeChannel(id, format, async () => ({ ok: false, status: 502, detail }));

describe("FanoutTransport", () => {
  it("delivers to every child and reports ok when ANY child delivered", async () => {
    const a = okChannel(`${DC_ID}@discord.com`);
    const b = failChannel(`${TG_BOT_ID}/${TG_CHAT}@api.telegram.org`, "http 502 — bad gateway");
    const fan = new FanoutTransport([a, b], () => 1_000);
    const result = await fan.send(MSG);
    expect(a.sent).toEqual([MSG]);
    expect(b.sent).toEqual([MSG]);
    expect(result.ok).toBe(true);
    // The sibling's failure is still told, so a dead channel is never silent.
    expect(result.detail).toBe(`${TG_BOT_ID}/${TG_CHAT}@api.telegram.org: http 502 — bad gateway`);
    expect(fan.format).toBe("multi");
  });

  it("reports ok:false with every failed child's detail joined in channel-id order", async () => {
    const fan = new FanoutTransport([
      failChannel("zzz@b.example", "http 500"),
      failChannel("aaa@a.example", "timeout"),
      new FakeChannel("mmm@m.example", "generic", async () => ({ ok: false, status: 404 })),
    ]);
    await expect(fan.send(MSG)).resolves.toEqual({
      ok: false,
      detail: "aaa@a.example: timeout; mmm@m.example: http 404; zzz@b.example: http 500",
    });
  });

  it("returns a bare ok when every child delivered", async () => {
    const fan = new FanoutTransport([okChannel("a@x"), okChannel("b@y")]);
    await expect(fan.send(MSG)).resolves.toEqual({ ok: true });
  });

  it("targetHost is the sorted channel ids joined with +, whatever the construction order", () => {
    const ids = [`${TG_BOT_ID}/${TG_CHAT}@api.telegram.org`, `${DC_ID}@discord.com`, "slack@hooks.slack.com"];
    const one = new FanoutTransport(ids.map((id) => okChannel(id)));
    const two = new FanoutTransport([...ids].reverse().map((id) => okChannel(id)));
    expect(one.targetHost).toBe([...ids].sort().join("+"));
    expect(two.targetHost).toBe(one.targetHost);
    expect(one.targetHost).toBe(`${DC_ID}@discord.com+${TG_BOT_ID}/${TG_CHAT}@api.telegram.org+slack@hooks.slack.com`);
  });

  it("settles every child: one that throws does not stop the others, and its reason is not echoed", async () => {
    const delivered = okChannel("a@x");
    const thrower = new FakeChannel("b@y", "discord", async () => {
      throw new Error(`boom at ${DC_URL}`);
    });
    const fan = new FanoutTransport([thrower, delivered]);
    const result = await fan.send(MSG);
    expect(delivered.sent).toHaveLength(1);
    expect(result).toEqual({ ok: true, detail: "b@y: transport threw" });
    expectNoSecret(JSON.stringify({ result, status: fan.status() }), [DC_TOKEN]);
  });

  it("status() lists each child with its last result, null before the first send", async () => {
    let now = 5_000;
    const fan = new FanoutTransport([okChannel("a@x"), failChannel("b@y", "http 429 — retry after 5s")], () => now);
    expect(fan.status()).toEqual([
      { channelId: "a@x", format: "discord", targetHost: "x", lastResult: null },
      { channelId: "b@y", format: "telegram", targetHost: "y", lastResult: null },
    ]);
    await fan.send(MSG);
    now = 9_000;
    expect(fan.status()).toEqual([
      { channelId: "a@x", format: "discord", targetHost: "x", lastResult: { ok: true, status: 204, at: 5_000 } },
      {
        channelId: "b@y",
        format: "telegram",
        targetHost: "y",
        lastResult: { ok: false, status: 502, detail: "http 429 — retry after 5s", at: 5_000 },
      },
    ]);
  });

  it("refuses an empty or duplicated child set", () => {
    expect(() => new FanoutTransport([])).toThrow();
    expect(() => new FanoutTransport([okChannel("a@x"), okChannel("a@x")])).toThrow();
  });
});

describe("channel ids", () => {
  it("are built from public identifiers only", () => {
    const tgUrl = `https://api.telegram.org/bot${TG_TOKEN}/sendMessage`;
    expect(opsNotifyChannelId(DC_URL, "discord", undefined)).toBe(`${DC_ID}@discord.com`);
    // The same webhook pasted another way gets the same id, so it dedupes.
    expect(opsNotifyChannelId(`https://ptb.discordapp.com/api/v10/webhooks/${DC_ID}/${DC_TOKEN}/`, "discord", undefined)).toBe(
      `${DC_ID}@discord.com`,
    );
    expect(opsNotifyChannelId("https://relay.example.test/hook/secretpath", "discord", undefined)).toBe("discord@relay.example.test");
    expect(opsNotifyChannelId(tgUrl, "telegram", TG_CHAT)).toBe(`${TG_BOT_ID}/${TG_CHAT}@api.telegram.org`);
    expect(opsNotifyChannelId("https://hooks.slack.com/services/T0/B0/xyzsecret", "slack", undefined)).toBe("slack@hooks.slack.com");
    expectNoSecret(
      JSON.stringify([opsNotifyChannelId(DC_URL, "discord", undefined), opsNotifyChannelId(tgUrl, "telegram", TG_CHAT)]),
      [DC_TOKEN, TG_SECRET],
    );
  });
});

describe("buildOpsNotifyTransport destinations", () => {
  const { logger } = recordingLogger();
  const off: OpsNotifyConfig = {
    enabled: true,
    webhookUrl: undefined,
    format: undefined,
    telegramChatId: undefined,
    remindHours: 24,
    heartbeatUrl: undefined,
  };

  it("a single legacy Discord URL stays a bare WebhookTransport tagged exactly as today", () => {
    const t = buildOpsNotifyTransport({ ...off, format: "discord", webhookUrl: DC_URL }, logger);
    expect(t).toBeInstanceOf(WebhookTransport);
    expect([t?.format, t?.targetHost]).toEqual(["discord", "discord.com"]);
  });

  it("a single dedicated Discord channel is a bare transport posting to the canonical URL", async () => {
    const { fetchImpl, calls } = fakeFetch(() => new Response(null, { status: 204 }));
    const t = buildOpsNotifyTransport(
      { ...off, discordWebhookUrl: `https://discordapp.com/api/v10/webhooks/${DC_ID}/${DC_TOKEN}/` },
      logger,
      fetchImpl,
    );
    expect(t).toBeInstanceOf(WebhookTransport);
    expect([t?.format, t?.targetHost]).toEqual(["discord", "discord.com"]);
    await t?.send(MSG);
    expect(calls[0].url).toBe(DC_URL);
  });

  it("builds the Telegram destination from token + chat id, with link previews off", async () => {
    const { fetchImpl, calls } = fakeFetch(() => new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 }));
    const t = buildOpsNotifyTransport({ ...off, telegramBotToken: TG_TOKEN, telegramChatId: TG_CHAT }, logger, fetchImpl);
    expect(t).toBeInstanceOf(WebhookTransport);
    expect([t?.format, t?.targetHost]).toEqual(["telegram", "api.telegram.org"]);
    await expect(t?.send(MSG)).resolves.toEqual({ ok: true, status: 200 });
    expect(calls[0].url).toBe(`https://api.telegram.org/bot${TG_TOKEN}/sendMessage`);
    const body = jsonBody(calls[0]);
    expect(body).toEqual({ chat_id: TG_CHAT, text: `${MSG.title}\n${MSG.body}`, link_preview_options: { is_disabled: true } });
    expect(body).not.toHaveProperty("parse_mode");
    expect(body).not.toHaveProperty("disable_web_page_preview");
  });

  it("Discord AND Telegram become one fan-out with a sorted, stable targetHost", async () => {
    const { fetchImpl, calls } = fakeFetch(() => new Response(null, { status: 204 }));
    const t = buildOpsNotifyTransport(
      { ...off, discordWebhookUrl: DC_URL, telegramBotToken: TG_TOKEN, telegramChatId: TG_CHAT },
      logger,
      fetchImpl,
    );
    expect(t).toBeInstanceOf(FanoutTransport);
    expect(t?.format).toBe("multi");
    expect(t?.targetHost).toBe(`${DC_ID}@discord.com+${TG_BOT_ID}/${TG_CHAT}@api.telegram.org`);
    await t?.send(MSG);
    expect(calls.map((c) => c.url).sort()).toEqual([DC_URL, `https://api.telegram.org/bot${TG_TOKEN}/sendMessage`].sort());
    expectNoSecret(JSON.stringify({ host: t?.targetHost, channels: opsNotifyChannelStatuses(t) }), [DC_TOKEN, TG_SECRET]);
  });

  it("the legacy leg and a dedicated channel naming the same webhook dedupe to one bare transport", () => {
    const t = buildOpsNotifyTransport(
      { ...off, format: "discord", webhookUrl: DC_URL, discordWebhookUrl: `https://ptb.discord.com/api/webhooks/${DC_ID}/${DC_TOKEN}` },
      logger,
    );
    expect(t).toBeInstanceOf(WebhookTransport);
    expect(t?.targetHost).toBe("discord.com");
  });

  it("a legacy slack URL beside a dedicated Discord channel fans out to both", () => {
    const channels = buildOpsNotifyChannels(
      { ...off, format: "slack", webhookUrl: "https://hooks.slack.com/services/T0/B0/xyzsecret", discordWebhookUrl: DC_URL },
      logger,
    );
    expect(channels.map((c) => c.channelId)).toEqual(["slack@hooks.slack.com", `${DC_ID}@discord.com`]);
  });

  it("skips a dedicated channel that fails the platform shape — never guesses", () => {
    expect(buildOpsNotifyTransport({ ...off, discordWebhookUrl: "https://evil.example.test/api/webhooks/1/2" }, logger)).toBeNull();
    expect(buildOpsNotifyTransport({ ...off, telegramBotToken: "not-a-token", telegramChatId: TG_CHAT }, logger)).toBeNull();
    expect(buildOpsNotifyTransport({ ...off, telegramBotToken: TG_TOKEN, telegramChatId: "@channel" }, logger)).toBeNull();
    expect(buildOpsNotifyTransport({ ...off, telegramBotToken: TG_TOKEN }, logger)).toBeNull();
    // A valid sibling still survives on its own, as a bare transport.
    const t = buildOpsNotifyTransport(
      { ...off, discordWebhookUrl: DC_URL, telegramBotToken: "not-a-token", telegramChatId: TG_CHAT },
      logger,
    );
    expect(t).toBeInstanceOf(WebhookTransport);
  });

  it("the log dry run wins outright and nothing is built while disabled", () => {
    const all = { ...off, discordWebhookUrl: DC_URL, telegramBotToken: TG_TOKEN, telegramChatId: TG_CHAT };
    expect(buildOpsNotifyTransport({ ...all, format: "log" }, logger)).toBeInstanceOf(LogTransport);
    expect(buildOpsNotifyTransport({ ...all, enabled: false }, logger)).toBeNull();
  });
});

describe("opsNotifyChannelStatuses", () => {
  it("one row for a bare transport, carrying its last result and never its URL", async () => {
    const { fetchImpl } = fakeFetch(() => {
      throw new Error(`request to ${DC_URL} failed`);
    });
    const { logger } = recordingLogger();
    const t = new WebhookTransport(DC_URL, "discord", undefined, logger, fetchImpl);
    expect(opsNotifyChannelStatuses(t)).toEqual([
      { channelId: `${DC_ID}@discord.com`, format: "discord", targetHost: "discord.com", lastResult: null },
    ]);
    await t.send(MSG);
    const [row] = opsNotifyChannelStatuses(t);
    expect(row.lastResult?.ok).toBe(false);
    expect(typeof row.lastResult?.at).toBe("number");
    expect(JSON.stringify(row)).not.toContain(DC_URL);
    expectNoSecret(JSON.stringify(row), [DC_TOKEN]);
  });

  it("no rows for the log dry run or no transport", () => {
    const { logger } = recordingLogger();
    expect(opsNotifyChannelStatuses(new LogTransport(logger))).toEqual([]);
    expect(opsNotifyChannelStatuses(null)).toEqual([]);
  });
});

// ------------------------------------- persisted state v2 compatibility -----

function memoryMeta(seed: Record<string, string> = {}): IExplorerMeta {
  const store = new Map<string, string>(Object.entries(seed));
  return {
    get: async (key) => store.get(key),
    set: async (key, value) => {
      store.set(key, value);
    },
    getNumber: async (key) => (store.has(key) ? Number(store.get(key)) : undefined),
    setNumber: async (key, value) => {
      store.set(key, String(value));
    },
  };
}

/** The `ops:notify:state` v2 value the deployed notifier writes for a Discord destination today. */
const TODAYS_DISCORD_STATE = JSON.stringify({
  v: 2,
  box: "node VM",
  role: "indexer",
  format: "discord",
  targetHost: "discord.com",
  updatedAt: 1_000,
  active: [
    {
      fingerprint: "critical|rpc|CHAIN HEAD IS STALE",
      component: "rpc",
      message: "CHAIN HEAD IS STALE — the node's newest block is 5d 19h old",
      firstSeenAt: 500,
      notifiedAt: 600,
      lastNotifiedAt: 600,
    },
  ],
});

const ENV_ON: OpsNotifyConfig = {
  enabled: true,
  webhookUrl: undefined,
  format: undefined,
  telegramChatId: undefined,
  remindHours: 24,
  heartbeatUrl: undefined,
};

/** Start a real notifier over today's persisted state and count what it restored as announced. */
async function restoredActive(transport: OpsNotifyTransport | null): Promise<number> {
  const { logger } = recordingLogger();
  const notifier = new OpsNotifier(
    ENV_ON,
    { cachedSnapshot: () => null },
    transport,
    memoryMeta({ [META_OPS_NOTIFY_STATE]: TODAYS_DISCORD_STATE }),
    { role: "indexer", box: "node VM" },
    logger,
    { startDelayMs: 3_600_000 },
  );
  await notifier.start();
  const active = notifier.status().active.length;
  await notifier.stop();
  return active;
}

describe("today's persisted ops:notify:state v2 across the deploy", () => {
  const { logger } = recordingLogger();

  it("pins the state version the fixture was written for", () => {
    expect(OPS_NOTIFY_STATE_VERSION).toBe(2);
  });

  it("is restored, not re-paged, for the same single Discord destination — env leg or dedicated channel", async () => {
    expect(await restoredActive(buildOpsNotifyTransport({ ...ENV_ON, format: "discord", webhookUrl: DC_URL }, logger))).toBe(1);
    expect(await restoredActive(buildOpsNotifyTransport({ ...ENV_ON, discordWebhookUrl: DC_URL }, logger))).toBe(1);
  });

  it("is discarded once a second channel joins, so the new set hears about the still-burning critical", async () => {
    const fan = buildOpsNotifyTransport(
      { ...ENV_ON, discordWebhookUrl: DC_URL, telegramBotToken: TG_TOKEN, telegramChatId: TG_CHAT },
      logger,
    );
    expect(fan).toBeInstanceOf(FanoutTransport);
    expect(await restoredActive(fan)).toBe(0);
  });
});
