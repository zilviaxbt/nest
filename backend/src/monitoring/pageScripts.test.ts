import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { makeHarness, T0 } from "../test/metricsHarness";
import { DASHBOARD_HTML } from "./dashboard";
import type { OpsNotifyView } from "./MonitoringServer";
import type { MetricsSnapshot } from "./types";
import { WARROOM_HTML } from "./warroomPage";
import { DB_LOOKUP_HTML } from "./dbLookupPage";

/**
 * The ops pages are giant TypeScript template literals whose inline <script>
 * is authored as a string — so tsc can NOT see syntax errors in the emitted
 * JavaScript. A `\"` inside the outer literal, for example, collapses to `"`
 * and truncates the emitted JS string mid-expression; the browser then kills
 * the ENTIRE script on a SyntaxError and the page renders as a dead shell
 * (2026-08-25: the dashboard went data-blank in production exactly this way).
 *
 * Parsing each inline script with the Function constructor catches that class
 * at test time. Parse only — nothing is executed.
 */
function inlineScripts(html: string): string[] {
  const out: string[] = [];
  const re = /<script>([\s\S]*?)<\/script>/g;
  for (let m = re.exec(html); m; m = re.exec(html)) out.push(m[1]);
  return out;
}

describe("generated ops pages", () => {
  const pages: Array<[string, string]> = [
    ["dashboard", DASHBOARD_HTML],
    ["warroom", WARROOM_HTML],
    ["db-lookup", DB_LOOKUP_HTML],
  ];

  it.each(pages)("%s inline scripts are syntactically valid JavaScript", (_name, html) => {
    const scripts = inlineScripts(html);
    expect(scripts.length).toBeGreaterThan(0);
    for (const src of scripts) {
      // Compiling IS the assertion: `new Function` parses the source and
      // throws SyntaxError on invalid JS without ever executing the body —
      // which is exactly how this test catches a broken inline dashboard
      // script before it ships. The no-implied-eval rule exists to stop
      // untrusted strings becoming code; this string is our own generated
      // HTML, and nothing here is ever called.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      expect(() => new Function(src)).not.toThrow();
    }
  });
});

/*
 * Parsing proves syntax only; the 2026-08-25 blank page was a runtime
 * TypeError on a missing field. This runs the dashboard script for real
 * against a DOM/canvas stub that answers every property, feeds it snapshots
 * through a fake fetch, and reads the live pill: render() throwing lands in
 * tick()'s catch, which writes "Unreachable · <error>" there.
 */
type Stub = Record<string | symbol, unknown>;

function stub(): Stub {
  const store: Record<string | symbol, unknown> = {};
  const target = function () {} as unknown as Stub;
  return new Proxy(target, {
    get(_t, prop) {
      if (prop in store) return store[prop];
      switch (prop) {
        case Symbol.toPrimitive:
          return () => 0;
        case "__isStub":
          return true;
        case "then":
          return undefined;
        case "innerHTML":
        case "textContent":
        case "className":
        case "value":
          return "";
        case "addEventListener":
          // Recorded so a test can fire what the page wired (the stub DOM has no events).
          return (type: string, fn: unknown) => {
            store[`__listener_${type}`] = fn;
          };
        case "clientWidth":
          return 300;
        case "clientHeight":
          return 100;
        case "querySelectorAll":
          return () => [];
        case "getAttribute":
          return () => null;
        case "getBoundingClientRect":
          return () => ({ top: 0, left: 0, width: 300, height: 100 });
        case "hidden":
        case "checked":
        case "disabled":
          return false;
        default: {
          const child = stub();
          store[prop] = child;
          return child;
        }
      }
    },
    set(_t, prop, value) {
      store[prop] = value;
      return true;
    },
    apply() {
      return stub();
    },
  });
}

async function runDashboard(metrics: unknown): Promise<string> {
  return (await renderDashboard(metrics)).live;
}

async function renderDashboard(metrics: unknown): Promise<{ live: string; html: (id: string) => string }> {
  const page = await bootDashboard(metrics);
  return { live: page.live(), html: page.html };
}

type PostReply = { status: number; json: unknown };
interface RecordedPost {
  url: string;
  body: unknown;
  headers: Record<string, string>;
}

/** A booted dashboard script with a scriptable /controls.json and POST replies. */
interface Page {
  live(): string;
  html(id: string): string;
  text(id: string): string;
  el(id: string): Stub;
  readonly posts: RecordedPost[];
  setControls(controls: unknown): void;
  replyToPosts(fn: (url: string, body: unknown) => PostReply): void;
  /** Run the page's 3s tick once (metrics + controls fetch) and settle. */
  refresh(): Promise<void>;
  /** Call a handler the page assigned (onclick / oninput / onchange / a recorded listener). */
  fire(id: string, handler: string): Promise<void>;
  /** Every string the stub DOM holds: markup, text, input values, placeholders. */
  allText(): string;
}

async function bootDashboard(metrics: unknown, controls: unknown = {}): Promise<Page> {
  const src = inlineScripts(DASHBOARD_HTML).join("\n");
  const byId = new Map<string, Stub>();
  let currentControls = controls;
  let postReply: (url: string, body: unknown) => PostReply = () => ({ status: 200, json: {} });
  const posts: RecordedPost[] = [];
  const getById = (id: string): Stub => {
    let s = byId.get(id);
    if (!s) {
      s = stub();
      byId.set(id, s);
    }
    return s;
  };
  const document = {
    getElementById: getById,
    createElement: () => stub(),
    querySelectorAll: () => [],
    querySelector: () => stub(),
  };
  const window = {
    devicePixelRatio: 1,
    addEventListener: () => {},
    sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    prompt: () => null,
  };
  const respond = (url: string): unknown =>
    url.startsWith("metrics.json")
      ? metrics
      : url.startsWith("metrics/history.json")
        ? { points: [] }
        : url.startsWith("controls.json")
          ? currentControls
          : {};
  const reply = (status: number, json: unknown) =>
    Promise.resolve({ ok: status >= 200 && status < 300, status, json: () => Promise.resolve(json) });
  const fetch = (url: string, init?: { method?: string; body?: string; headers?: Record<string, string> }) => {
    if (init?.method === "POST") {
      const body: unknown = init.body ? JSON.parse(init.body) : undefined;
      posts.push({ url, body, headers: init.headers ?? {} });
      const r = postReply(url, body);
      return reply(r.status, r.json);
    }
    return reply(200, respond(url));
  };
  let tick: (() => void) | undefined;
  const setInterval = (fn: () => void) => {
    tick = fn;
    return 0;
  };
  const settle = async () => {
    for (let i = 0; i < 60; i++) await Promise.resolve();
  };
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const run = new Function("window", "document", "fetch", "setInterval", src) as (
    ...args: unknown[]
  ) => void;
  run(window, document, fetch, setInterval);
  await settle();
  const read = (id: string, prop: string): string => {
    const v = getById(id)[prop];
    return typeof v === "string" ? v : "";
  };
  return {
    live: () => read("liveText", "textContent"),
    html: (id) => read(id, "innerHTML"),
    text: (id) => read(id, "textContent"),
    el: getById,
    posts,
    setControls: (c) => {
      currentControls = c;
    },
    replyToPosts: (fn) => {
      postReply = fn;
    },
    refresh: async () => {
      tick?.();
      await settle();
    },
    fire: async (id, handler) => {
      const fn: unknown = getById(id)[handler];
      // An unassigned handler reads back as a child stub (callable, so typeof alone cannot tell).
      if (typeof fn !== "function" || (fn as unknown as Stub).__isStub === true) {
        throw new Error(`#${id} has no ${handler} handler`);
      }
      (fn as () => void)();
      await settle();
    },
    allText: () => {
      const parts: string[] = [];
      for (const s of byId.values()) {
        for (const prop of ["innerHTML", "textContent", "value", "placeholder", "title"]) {
          const v = s[prop];
          if (typeof v === "string") parts.push(v);
        }
      }
      return parts.join("\n");
    },
  };
}

describe("dashboard script renders real snapshots", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const asJson = (s: MetricsSnapshot): unknown => JSON.parse(JSON.stringify(s));

  it("renders the bootstrap snapshot and the full 09-30 parked snapshot without a TypeError", async () => {
    const h = makeHarness();
    const boot = await h.seam.buildBootstrapSnapshot();
    expect(await runDashboard(asJson(boot))).toMatch(/^Live/);
    const full = await h.seam.buildSnapshot();
    expect(full.chain?.pipelines.dex.state).toBe("parked-above-node");
    expect(await runDashboard(asJson(full))).toMatch(/^Live/);
  });

  it("renders a snapshot from a build without the chain block, or with a partial one", async () => {
    const h = makeHarness();
    const full = asJson(await h.seam.buildSnapshot()) as Record<string, unknown>;
    expect(await runDashboard({ ...full, chain: undefined })).toMatch(/^Live/);
    expect(await runDashboard({ ...full, chain: { node: { state: null } } })).toMatch(/^Live/);
    expect(await runDashboard({ ...full, chain: null })).toMatch(/^Live/);
  });

  it("the copy sites say the state words, never Synced", async () => {
    const h = makeHarness();
    const page = await renderDashboard(asJson(await h.seam.buildSnapshot()));
    const hero = page.html("hero");
    expect(hero).toContain("Node re-executing");
    expect(hero).toContain("DEX parked above node");
    expect(hero).toContain("Explorer parked above node");
    expect(hero).toContain("RPC calls healthy");
    expect(hero).not.toContain("Indexer synced");
    const sync = page.html("syncCard");
    expect(sync).toContain("parked above node");
    expect(sync).toContain("AHEAD of the node");
    expect(sync).not.toContain("Caught up");
    const explorer = page.html("explorerBody");
    expect(explorer).toContain("Parked above node head");
    expect(explorer).not.toContain("Synced to head");
    expect(page.html("explorerHint")).toContain("Live tail parked above node");
  });

  it("the harness itself catches a render-time TypeError", async () => {
    const h = makeHarness();
    const full = asJson(await h.seam.buildSnapshot()) as Record<string, unknown>;
    expect(await runDashboard({ ...full, ingestion: null })).toMatch(/^Unreachable/);
  });
});

/*
 * Ops pages panel (#opsNotify) against /controls.json fixtures typed as the
 * server's OpsNotifyView, so a server-side shape change breaks these first.
 * The secrets below are what an operator would paste; no fixture the server
 * could send contains them, and no rendered string may ever contain them.
 */
const SECRET_TOKEN_PART = "test-key-0000-not-real";
const DISCORD_URL = `https://discord.com/api/webhooks/123456789012345678/${SECRET_TOKEN_PART}-${"x".repeat(37)}4821`;
const TELEGRAM_TOKEN = `123456789:${SECRET_TOKEN_PART}-${"y".repeat(12)}9876`;
const LOCKED_SENTENCE = "Set MONITOR_INGEST_TOKEN on the indexer box to edit here; env-only until then.";
const ENV_HINT = "Values come from backend/.env; saving here overrides them until Reset.";
const CHANNEL_HINT = "Adding or removing a destination re-pages any still-active critical to the new set within about a minute.";

type MaskedConfig = OpsNotifyView["config"];

const DISCORD_MASKED = { enabled: true, set: true, host: "discord.com", webhookId: "123456789012345678", last4: "4821" };
const TELEGRAM_MASKED = { enabled: true, set: true, botId: "123456789", last4: "9876", chatId: "-1001234567890" };
const TELEGRAM_UNSET = { enabled: false, set: false, botId: null, last4: null, chatId: null };

function maskedConfig(over: Partial<MaskedConfig> = {}): MaskedConfig {
  return {
    source: "meta",
    keyStatus: "ok",
    recordState: "applied",
    keyId: "abcd1234",
    enabled: true,
    remindHours: 6,
    heartbeat: false,
    channels: { discord: DISCORD_MASKED, telegram: TELEGRAM_MASKED },
    webhook: null,
    record: { updatedAt: T0 - 3_600_000, updatedBy: "dashboard", keyId: "abcd1234" },
    ...over,
  };
}

function opsView(over: Partial<OpsNotifyView> = {}): OpsNotifyView {
  const config = over.config ?? maskedConfig();
  return {
    enabled: true,
    format: "multi",
    targetHost: "123456789012345678@discord.com+123456789/-1001234567890@api.telegram.org",
    heartbeat: false,
    active: [],
    lastSentAt: T0 - 120_000,
    lastSendError: null,
    suppressedThisHour: 0,
    channels: [
      {
        channelId: "123456789012345678@discord.com",
        format: "discord",
        targetHost: "discord.com",
        lastResult: { ok: true, status: 204, at: T0 - 120_000 },
      },
      {
        channelId: "123456789/-1001234567890@api.telegram.org",
        format: "telegram",
        targetHost: "api.telegram.org",
        lastResult: { ok: false, status: 401, detail: "Unauthorized <script>alert(1)</script>", at: T0 - 120_000 },
      },
    ],
    deliveries: [{ at: T0 - 120_000, kind: "critical", ok: true, status: 204 }],
    configPending: false,
    source: config.source,
    keyStatus: config.keyStatus,
    editable: true,
    editableReason: "MONITOR_INGEST_TOKEN is set; controls accept writes carrying x-nest-ops-token.",
    ...over,
    config,
  };
}

/** The env leg on a box with no token: Discord only, nothing editable. */
function envLockedView(editableReason = ""): OpsNotifyView {
  return opsView({
    format: "discord",
    targetHost: "discord.com",
    heartbeat: true,
    active: [{ component: "indexer", headline: "DEX LIVE TAIL STALLED", since: T0 - 60_000, lastNotifiedAt: T0 - 30_000 }],
    lastSentAt: T0 - 30_000,
    suppressedThisHour: 2,
    channels: [
      {
        channelId: "123456789012345678@discord.com",
        format: "discord",
        targetHost: "discord.com",
        lastResult: { ok: true, status: 204, at: T0 - 30_000 },
      },
    ],
    editable: false,
    editableReason,
    config: maskedConfig({
      source: "env",
      keyStatus: "none",
      recordState: "absent",
      keyId: null,
      heartbeat: true,
      channels: { discord: DISCORD_MASKED, telegram: TELEGRAM_UNSET },
      record: null,
    }),
  });
}

const controlsWith = (opsNotify: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> => {
  const editable = typeof opsNotify === "object" && opsNotify !== null && (opsNotify as { editable?: unknown }).editable === true;
  return {
    receiptBackfill: { available: true, enabled: false },
    rpcUsage: { available: true, total: 0 },
    explorerPrune: { available: true, enabled: true },
    opsNotify,
    editable,
    editableReason: "",
    ...extra,
  };
};

describe("ops pages panel", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function boot(controls: unknown): Promise<Page> {
    const h = makeHarness();
    const metrics = JSON.parse(JSON.stringify(await h.seam.buildSnapshot())) as unknown;
    return bootDashboard(metrics, controls);
  }

  it("env source on a box without a token: status renders, every input is disabled, the locked sentence shows", async () => {
    const page = await boot(controlsWith(envLockedView()));
    expect(page.live()).toMatch(/^Live/);

    const status = page.html("opsNotifyStatus");
    expect(status).toContain("Paging on");
    expect(status).toContain(`<span class="dot"></span>env-only`);
    expect(status).toContain("Discord · discord.com · ok · 30s ago");
    expect(status).toContain("<dt>Source</dt><dd>env</dd>");
    expect(status).toContain("<dt>Active criticals</dt><dd>1</dd>");
    expect(status).toContain("<dt>Suppressed this hour</dt><dd>2</dd>");
    expect(status).toContain("<dt>Heartbeat</dt><dd>on · set in .env</dd>");
    expect(status).toContain("none · secrets cannot be stored here");

    const fields = page.html("opsNotifyFields");
    expect(fields).toContain(LOCKED_SENTENCE);
    expect(fields).toContain(ENV_HINT);
    expect(fields).toContain(CHANNEL_HINT);
    expect(fields).toContain('placeholder="webhook 123456789012345678 · #…4821 · discord.com · from .env"');
    // An env value cannot be cleared from the dashboard.
    expect(fields).not.toContain("onDcClear");
    for (const id of ["onEnabled", "onDcOn", "onDcUrl", "onTgOn", "onTgToken", "onTgChat", "onRemind"]) {
      expect(page.el(id).disabled, id).toBe(true);
    }
    expect(page.el("onEnabled").checked).toBe(true);
    expect(page.el("onDcOn").checked).toBe(true);
    expect(page.el("onRemind").value).toBe("6");

    const actions = page.html("opsNotifyActions");
    expect(actions).toContain('id="onSave" disabled');
    expect(actions).toContain('id="onTest" disabled');
    expect(actions).not.toContain("Reset to env");
    await page.fire("onSave", "onclick");
    expect(page.posts).toEqual([]);
  });

  it("the server's editableReason wins over the default locked sentence", async () => {
    const reason = "Monitor bound to 0.0.0.0 without a token — set MONITOR_INGEST_TOKEN.";
    const page = await boot(controlsWith(envLockedView(reason)));
    const fields = page.html("opsNotifyFields");
    expect(fields).toContain("Monitor bound to 0.0.0.0 without a token — set MONITOR_INGEST_TOKEN.");
    expect(fields).not.toContain(LOCKED_SENTENCE);
  });

  it("meta source with both channels: masked placeholders, chat id in full, per-channel tests, escaped errors", async () => {
    const page = await boot(controlsWith(opsView({ lastSendError: "telegram: HTTP 401 <b>Unauthorized</b>" })));

    const status = page.html("opsNotifyStatus");
    expect(status).toContain("Paging on");
    expect(status).not.toContain(`<span class="dot"></span>env-only`);
    expect(status).toContain("dashboard · saved 1h ago");
    expect(status).toContain("Discord · discord.com · ok · 2m ago");
    expect(status).toContain("Telegram · api.telegram.org · failed 401 · 2m ago");
    expect(status).toContain("<dt>Key</dt><dd>ok</dd>");
    expect(status).toContain("&lt;b&gt;Unauthorized&lt;/b&gt;");
    expect(status).toContain("Unauthorized &lt;script&gt;alert(1)&lt;/script&gt;");
    expect(status).not.toContain("<script>");
    expect(status).not.toContain("<b>");

    const fields = page.html("opsNotifyFields");
    expect(fields).not.toContain(LOCKED_SENTENCE);
    expect(fields).not.toContain(ENV_HINT);
    expect(fields).toContain(CHANNEL_HINT);
    expect(fields).toContain('placeholder="webhook 123456789012345678 · #…4821 · discord.com"');
    expect(fields).toContain('placeholder="123456789:…9876"');
    expect(fields).toContain('id="onDcClear"');
    expect(fields).toContain('id="onTgClear"');
    expect(fields).toContain('type="password" class="ops-input" id="onDcUrl"');
    expect(fields).toContain('type="password" class="ops-input" id="onTgToken"');
    // Values travel as properties only: the markup never carries one.
    expect(fields).not.toContain("value=");
    expect(page.el("onTgChat").value).toBe("-1001234567890");
    expect(page.el("onDcUrl").value).toBe("");
    expect(page.el("onDcUrl").disabled).toBe(false);

    const actions = page.html("opsNotifyActions");
    expect(actions).toContain("Send test · Discord");
    expect(actions).toContain("Send test · Telegram");
    expect(actions).toContain("Reset to env");
    expect(actions).not.toContain('id="onSave" disabled');

    page.replyToPosts(() => ({
      status: 200,
      json: { ok: true, channels: [{ channelId: "123456789/-1001234567890@api.telegram.org", format: "telegram", ok: true, status: 200 }] },
    }));
    await page.fire("onTestTelegram", "onclick");
    expect(page.posts).toHaveLength(1);
    expect(page.posts[0]).toMatchObject({ url: "controls/ops-notify/test", body: { channel: "telegram" } });
    expect(page.posts[0].headers["Content-Type"]).toBe("application/json");
    expect(page.html("opsNotifyActions")).toContain("Test sent · Telegram ok");

    page.replyToPosts(() => ({ status: 429, json: { ok: false, error: "one test page per 10 seconds", retryAfterMs: 8000 } }));
    await page.fire("onTestDiscord", "onclick");
    expect(page.posts[1]).toMatchObject({ url: "controls/ops-notify/test", body: { channel: "discord" } });
    expect(page.html("opsNotifyActions")).toContain("One test per 10 seconds — try again shortly.");
  });

  it("a pasted secret is sent once, then exists nowhere in the page", async () => {
    const page = await boot(controlsWith(opsView()));
    page.el("onDcUrl").value = DISCORD_URL;
    await page.fire("onDcUrl", "oninput");
    page.el("onTgToken").value = TELEGRAM_TOKEN;
    await page.fire("onTgToken", "oninput");
    expect(page.html("opsNotifyActions")).toContain("Unsaved changes");

    const saved = opsView({
      config: maskedConfig({ record: { updatedAt: T0, updatedBy: "dashboard", keyId: "abcd1234" } }),
    });
    page.replyToPosts(() => ({
      status: 200,
      json: { ok: true, changed: ["discord.webhookUrl", "telegram.botToken"], opsNotify: saved },
    }));
    await page.fire("onSave", "onclick");

    expect(page.posts).toHaveLength(1);
    expect(page.posts[0].url).toBe("controls/ops-notify");
    expect(page.posts[0].headers["Content-Type"]).toBe("application/json");
    // Omitted fields keep their stored value; only the two pasted secrets travel.
    expect(page.posts[0].body).toEqual({ discord: { webhookUrl: DISCORD_URL }, telegram: { botToken: TELEGRAM_TOKEN } });

    expect(page.el("onDcUrl").value).toBe("");
    expect(page.el("onTgToken").value).toBe("");
    const everything = page.allText();
    expect(everything).not.toContain(SECRET_TOKEN_PART);
    expect(everything).not.toContain(DISCORD_URL);
    expect(everything).not.toContain(TELEGRAM_TOKEN);
    expect(page.html("opsNotifyActions")).toContain("Saved · discord.webhookUrl, telegram.botToken");
    expect(page.html("opsNotifyActions")).not.toContain("Unsaved changes");
    expect(page.html("opsNotifyStatus")).toContain("dashboard · saved just now");
  });

  it("no fixture state ever renders a secret-looking string", async () => {
    const views: unknown[] = [envLockedView(), opsView(), opsView({ config: maskedConfig({ keyStatus: "mismatch" }) }), { enabled: false }, undefined];
    for (const view of views) {
      const page = await boot(controlsWith(view));
      const everything = page.allText();
      expect(everything).not.toContain(SECRET_TOKEN_PART);
      expect(everything).not.toMatch(/discord(?:app)?\.com\/api/);
      expect(everything).not.toMatch(/\d{6,12}:[A-Za-z0-9_-]{30,}/);
    }
  });

  it("a probe refusal renders next to its field and keeps what the operator typed", async () => {
    const page = await boot(controlsWith(opsView()));
    page.el("onDcUrl").value = DISCORD_URL;
    await page.fire("onDcUrl", "oninput");
    page.replyToPosts(() => ({
      status: 422,
      json: {
        error: "Discord did not accept discord.webhookUrl: Unknown Webhook",
        field: "discord.webhookUrl",
        platformCode: 10015,
        failure: "rejected",
      },
    }));
    await page.fire("onSave", "onclick");
    expect(page.text("onErrDiscord")).toBe("Discord did not accept discord.webhookUrl: Unknown Webhook (platform code 10015)");
    expect(page.text("onErrTelegram")).toBe("");
    expect(page.html("opsNotifyActions")).toContain("Not saved — see the field above.");
    expect(page.el("onDcUrl").value).toBe(DISCORD_URL);
    expect(page.html("opsNotifyActions")).toContain("Unsaved changes");
  });

  it("env source, editable: the switches go out as shown, so a missing re-entry is named at its field", async () => {
    const view = envLockedView();
    const editableEnv = { ...view, editable: true, editableReason: "Monitor is loopback-bound." };
    const page = await boot(controlsWith(editableEnv));
    expect(page.html("opsNotifyFields")).toContain(ENV_HINT);
    expect(page.el("onTgOn").checked).toBe(false);

    page.el("onTgToken").value = TELEGRAM_TOKEN;
    await page.fire("onTgToken", "oninput");
    expect(page.el("onTgOn").checked).toBe(true);
    page.el("onTgChat").value = "-1001234567890";
    await page.fire("onTgChat", "oninput");

    page.replyToPosts(() => ({
      status: 400,
      json: { error: "discord.webhookUrl is required to enable discord", field: "discord.webhookUrl" },
    }));
    await page.fire("onSave", "onclick");
    expect(page.posts[0].body).toEqual({
      enabled: true,
      discord: { enabled: true },
      telegram: { enabled: true, botToken: TELEGRAM_TOKEN, chatId: "-1001234567890" },
    });
    expect(page.text("onErrDiscord")).toBe("discord.webhookUrl is required to enable discord");
  });

  it("Clear stages an empty string for the stored secret and switches the channel off", async () => {
    const page = await boot(controlsWith(opsView()));
    await page.fire("onDcClear", "onclick");
    expect(page.el("onDcClear").textContent).toBe("Keep");
    expect(page.el("onDcOn").checked).toBe(false);
    expect(page.el("onDcUrl").disabled).toBe(true);
    page.replyToPosts(() => ({ status: 200, json: { ok: true, changed: ["discord.enabled", "discord.webhookUrl"], opsNotify: opsView() } }));
    await page.fire("onSave", "onclick");
    expect(page.posts[0].body).toEqual({ discord: { enabled: false, webhookUrl: "" } });
  });

  it("remind hours outside 1–168 are refused inline without a request", async () => {
    const page = await boot(controlsWith(opsView()));
    page.el("onRemind").value = "500";
    await page.fire("onRemind", "oninput");
    await page.fire("onSave", "onclick");
    expect(page.posts).toEqual([]);
    expect(page.text("onErrRemind")).toBe("Remind hours must be a whole number from 1 to 168.");

    // A browser number input reads "" for text it cannot parse; "" would mean "restore env" server-side.
    page.el("onRemind").value = "";
    await page.fire("onRemind", "oninput");
    await page.fire("onSave", "onclick");
    expect(page.posts).toEqual([]);
    expect(page.text("onErrRemind")).toBe("Remind hours must be a whole number from 1 to 168.");
  });

  it("keyStatus mismatch says re-enter secrets, and Reset to env is a two-step inline confirm", async () => {
    const mismatch = opsView({
      source: "env",
      keyStatus: "mismatch",
      config: maskedConfig({
        source: "env",
        keyStatus: "mismatch",
        recordState: "unreadable",
        record: { updatedAt: T0 - 86_400_000, updatedBy: "dashboard", keyId: "deadbeef" },
      }),
    });
    const page = await boot(controlsWith(mismatch));
    expect(page.html("opsNotifyStatus")).toContain("re-enter secrets");
    expect(page.html("opsNotifyStatus")).toContain("env · a saved record exists but does not apply");
    expect(page.html("opsNotifyFields")).toContain("re-enter secrets, or Reset to env");

    await page.fire("onReset", "onclick");
    expect(page.posts).toEqual([]);
    expect(page.html("opsNotifyActions")).toContain("Confirm reset");
    await page.fire("onResetCancel", "onclick");
    expect(page.html("opsNotifyActions")).not.toContain("Confirm reset");

    await page.fire("onReset", "onclick");
    page.replyToPosts(() => ({ status: 200, json: { ok: true, changed: [], opsNotify: envLockedView() } }));
    await page.fire("onResetConfirm", "onclick");
    expect(page.posts).toHaveLength(1);
    expect(page.posts[0]).toMatchObject({ url: "controls/ops-notify/reset", body: {} });
    expect(page.posts[0].headers["Content-Type"]).toBe("application/json");
    expect(page.html("opsNotifyActions")).toContain("Reset · backend/.env applies again");
    expect(page.html("opsNotifyFields")).toContain(LOCKED_SENTENCE);
  });

  it("an older build without opsNotify, or a process without it wired, shows a placeholder and no TypeError", async () => {
    const absent = controlsWith(undefined);
    delete absent.opsNotify;
    const page = await boot(absent);
    expect(page.live()).toMatch(/^Live/);
    expect(page.html("opsNotifyStatus")).toContain("does not report ops paging");
    expect(page.html("opsNotifyStatus")).not.toContain("Panel failed");
    expect(page.html("opsNotifyActions")).toBe("");

    const unwired = await boot(controlsWith({ enabled: false }));
    expect(unwired.html("opsNotifyStatus")).toContain("Ops paging is not wired in this process.");

    const bare = await boot({});
    expect(bare.html("opsNotifyStatus")).toContain("does not report ops paging");
  });

  it("a partial opsNotify block renders without a TypeError", async () => {
    const partial = { config: { source: "env" }, editable: true };
    const page = await boot(controlsWith(partial));
    expect(page.html("opsNotifyStatus")).toContain("Paging off");
    expect(page.html("opsNotifyStatus")).not.toContain("Panel failed");
    expect(page.html("opsNotifyFields")).toContain('placeholder="Paste a Discord webhook URL"');
  });

  it("dirty guard: while an input holds an unsaved change, a refresh updates Status only", async () => {
    const page = await boot(controlsWith(opsView()));
    page.el("onRemind").value = "12";
    await page.fire("onRemind", "oninput");
    const fieldsBefore = page.html("opsNotifyFields");

    page.setControls(controlsWith(opsView({ suppressedThisHour: 5, config: maskedConfig({ remindHours: 24 }) })));
    await page.refresh();
    expect(page.html("opsNotifyStatus")).toContain("<dt>Suppressed this hour</dt><dd>5</dd>");
    expect(page.el("onRemind").value).toBe("12");
    expect(page.html("opsNotifyFields")).toBe(fieldsBefore);

    // Back to the value it was rendered from: clean again, so the next refresh takes the server's.
    page.el("onRemind").value = "6";
    await page.fire("onRemind", "oninput");
    await page.refresh();
    expect(page.el("onRemind").value).toBe("24");
  });

  it("renders the explorer-prune switch beside the receipt switch and posts through opsFetch", async () => {
    const page = await boot(controlsWith(opsView()));
    expect((page.el("pruneControl").style as Stub).display).toBe("flex");
    expect(page.html("pruneControl")).toContain("Explorer retention pruner");
    expect(page.html("pruneControl")).toContain(">ON<");

    page.replyToPosts(() => ({ status: 200, json: { explorerPrune: { available: true, enabled: false }, enabled: false } }));
    page.el("pcToggle").checked = false;
    await page.fire("pcToggle", "__listener_change");
    expect(page.posts[0]).toMatchObject({ url: "controls/explorer-prune", body: { enabled: false } });
    expect(page.html("pruneControl")).toContain(">OFF<");

    page.replyToPosts(() => ({ status: 403, json: { error: LOCKED_SENTENCE } }));
    page.el("pcToggle").checked = true;
    await page.fire("pcToggle", "__listener_change");
    expect(page.html("pruneControl")).toContain(">OFF<");
    expect(page.html("pruneControl")).toContain(LOCKED_SENTENCE);

    const hidden = await boot(controlsWith(opsView(), { explorerPrune: { available: false, enabled: false } }));
    expect((hidden.el("pruneControl").style as Stub).display).toBe("none");
  });
});
