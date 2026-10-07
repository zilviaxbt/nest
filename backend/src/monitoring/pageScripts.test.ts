import { readFileSync } from "fs";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { incidentChain, type Incident } from "../test/chainFixtures";
import { makeHarness, T0 } from "../test/metricsHarness";
import { renderWarroom } from "../test/warroomPageHarness";
import { buildWarRoomPayload, WARROOM_NODE_IDS } from "./warroom";
import {
  NODE_CATCHING_UP_BLOCKS,
  NODE_HEAD_STALE_SEC,
  NODE_WORDS,
  PIPELINE_WORDS,
  TIMELINE_MIN_SPAN_BLOCKS,
  ledgerTone,
  nodeTone,
  pipelineTone,
  sourceTone,
  timelineDomain,
} from "./chainState";
import { DASHBOARD_HTML } from "./dashboard";
import { knownWindowsAt } from "./knownWindows";
import type { OpsNotifyView } from "./MonitoringServer";
import type {
  ChainCatchUpMetrics,
  ChainTone,
  GapLedgerState,
  MetricsSnapshot,
  NodeSyncState,
  PipelineState,
  SourceState,
} from "./types";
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

interface RenderOptions {
  /** /metrics/history.json points to seed the charts with. */
  history?: unknown[];
  /** Elements to hand out instead of the generic stub (e.g. a recording canvas). */
  elements?: Record<string, unknown>;
}

interface RenderedPage {
  live: string;
  html: (id: string) => string;
  text: (id: string) => string;
  display: (id: string) => unknown;
}

async function renderDashboard(metrics: unknown, opts: RenderOptions = {}): Promise<RenderedPage> {
  const page = await bootDashboard(metrics, {}, opts);
  return { live: page.live(), html: page.html, text: page.text, display: page.display };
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
  display(id: string): unknown;
  el(id: string): Stub;
  readonly posts: RecordedPost[];
  setControls(controls: unknown): void;
  replyToPosts(fn: (url: string, body: unknown) => PostReply | Promise<PostReply>): void;
  /** Run the page's 3s tick once (metrics + controls fetch) and settle. */
  refresh(): Promise<void>;
  /** Drain pending promise callbacks without sending a poll. */
  settle(): Promise<void>;
  /**
   * The next /controls.json answers with the controls as they stand when the
   * request is made (the server builds the opsNotify view on arrival), but only
   * once the returned release is called.
   */
  holdNextControls(): () => Promise<void>;
  /** Call a handler the page assigned (onclick / oninput / onchange / a recorded listener). */
  fire(id: string, handler: string, event?: unknown): Promise<void>;
  /** Every string the stub DOM holds: markup, text, input values, placeholders. */
  allText(): string;
}

async function bootDashboard(metrics: unknown, controls: unknown = {}, opts: RenderOptions = {}): Promise<Page> {
  const src = inlineScripts(DASHBOARD_HTML).join("\n");
  const byId = new Map<string, Stub>();
  for (const [id, element] of Object.entries(opts.elements ?? {})) byId.set(id, element as Stub);
  let currentControls = controls;
  let postReply: (url: string, body: unknown) => PostReply | Promise<PostReply> = () => ({ status: 200, json: {} });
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
  const history = { hours: 6, intervalSec: 30, retentionDays: 7, points: opts.history ?? [], windows: [] };
  const respond = (url: string): unknown =>
    url.startsWith("metrics.json")
      ? metrics
      : url.startsWith("metrics/history.json")
        ? history
        : url.startsWith("controls.json")
          ? currentControls
          : {};
  const reply = (status: number, json: unknown) =>
    Promise.resolve({ ok: status >= 200 && status < 300, status, json: () => Promise.resolve(json) });
  let holdControls: ((release: () => void) => void) | undefined;
  const fetch = (url: string, init?: { method?: string; body?: string; headers?: Record<string, string> }) => {
    if (init?.method === "POST") {
      const body: unknown = init.body ? JSON.parse(init.body) : undefined;
      posts.push({ url, body, headers: init.headers ?? {} });
      return Promise.resolve(postReply(url, body)).then((r) => reply(r.status, r.json));
    }
    const hold = url.startsWith("controls.json") ? holdControls : undefined;
    if (hold) {
      holdControls = undefined;
      const asBuilt = respond(url);
      return new Promise((resolve) => hold(() => resolve(reply(200, asBuilt))));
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
    settle,
    holdNextControls: () => {
      let release: (() => void) | undefined;
      holdControls = (r) => {
        release = r;
      };
      return async () => {
        if (!release) throw new Error("no /controls.json request was held");
        release();
        await settle();
      };
    },
    fire: async (id, handler, event) => {
      const fn: unknown = getById(id)[handler];
      // An unassigned handler reads back as a child stub (callable, so typeof alone cannot tell).
      if (typeof fn !== "function" || (fn as unknown as Stub).__isStub === true) {
        throw new Error(`#${id} has no ${handler} handler`);
      }
      (fn as (e?: unknown) => void)(event);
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
    display: (id) => (getById(id).style as Stub).display,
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

  it("the explorer storage line (Plan A): hidden without a record, the server's line otherwise, tinted by its worst signal", async () => {
    const without = await bootDashboard(asJson(await makeHarness().seam.buildSnapshot()));
    expect(without.display("storageLine")).toBe("none");
    const table = (runwayHours: number, runwayBlocks: number) => ({
      mode: "partitioned", leaves: 11, lowestLo: 84e6, highestHi: 94e6, runwayBlocks, runwayHours, retentionFloor: 88e6,
      storageFloor: 84e6, storageFloorAt: null, detachPending: null, legacy: null, bytes: 1, violations: [], blockedBy: [],
      next: null, detached: [], staleCheck: null, copyback: [],
    });
    const record = (runwayHours: number, runwayBlocks: number) =>
      JSON.stringify({
        enabled: true, width: 1e6, ahead: 3, head: 90.5e6, retentionDays: 7, pruneEnabled: true,
        floorsAt: Math.floor(Date.now() / 1000), floorsHeld: false, floorsRefused: [], rosterViolations: [],
        tables: Object.fromEntries(["logs", "token_transfers", "native_transfers", "transactions"].map((t) => [t, table(runwayHours, runwayBlocks)])),
        lastPassAt: Date.now(), lastError: null, recentEvents: [], updatedAt: Date.now() - 30_000,
      });
    const healthy = makeHarness();
    healthy.exMeta.set("monitor:partitions:explorer", record(97.2, 3_500_000));
    const ok = await bootDashboard(asJson(await healthy.seam.buildSnapshot()));
    expect(ok.display("storageLine")).toBe("block");
    expect(ok.text("storageLine")).toBe("Explorer storage · 4 of 4 tables partitioned · runway 97.2 h");
    expect(ok.el("storageLine").className).toBe("storage-line");
    const short = makeHarness();
    short.exMeta.set("monitor:partitions:explorer", record(10, 360_000));
    const bad = await bootDashboard(asJson(await short.seam.buildSnapshot()));
    expect(bad.text("storageLine")).toContain("4 critical");
    expect(bad.el("storageLine").className).toBe("storage-line bad");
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
const DISCORD_UNSET = { enabled: false, set: false, host: null, webhookId: null, last4: null };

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
    vi.advanceTimersByTime(800);
    await page.fire("onResetConfirm", "onclick", { detail: 1 });
    expect(page.posts).toHaveLength(1);
    expect(page.posts[0]).toMatchObject({ url: "controls/ops-notify/reset", body: {} });
    expect(page.posts[0].headers["Content-Type"]).toBe("application/json");
    expect(page.html("opsNotifyActions")).toContain("Reset · backend/.env applies again");
    expect(page.html("opsNotifyFields")).toContain(LOCKED_SENTENCE);
  });

  it("a double-click on Reset to env cannot reach Confirm, and an unconfirmed arm lapses", async () => {
    const page = await boot(controlsWith(opsView()));
    page.replyToPosts(() => ({ status: 200, json: { ok: true, changed: [], opsNotify: envLockedView() } }));

    // The pair's first click arms; its second lands in the slot Confirm now fills.
    await page.fire("onReset", "onclick", { detail: 1 });
    await page.fire("onResetConfirm", "onclick", { detail: 2 });
    expect(page.posts).toEqual([]);
    expect(page.html("opsNotifyActions")).toContain('id="onResetConfirm" disabled');
    vi.advanceTimersByTime(400);
    await page.fire("onResetConfirm", "onclick", { detail: 1 });
    expect(page.posts).toEqual([]);

    // Live once the arm delay has passed, but a click from the same run is still refused.
    vi.advanceTimersByTime(400);
    expect(page.html("opsNotifyActions")).toContain('id="onResetConfirm">Confirm reset');
    await page.fire("onResetConfirm", "onclick", { detail: 3 });
    expect(page.posts).toEqual([]);

    // Left alone, the arm lapses, and the handler of the button it drew is inert.
    vi.advanceTimersByTime(10_000);
    expect(page.html("opsNotifyActions")).not.toContain("Confirm reset");
    expect(page.html("opsNotifyActions")).toContain('id="onReset">Reset to env');
    await page.fire("onResetConfirm", "onclick", { detail: 1 });
    expect(page.posts).toEqual([]);

    // A save disarms a pending reset.
    await page.fire("onReset", "onclick", { detail: 1 });
    vi.advanceTimersByTime(800);
    page.el("onRemind").value = "12";
    await page.fire("onRemind", "oninput");
    page.replyToPosts((url) =>
      url === "controls/ops-notify"
        ? { status: 200, json: { ok: true, changed: ["remindHours"], opsNotify: opsView({ config: maskedConfig({ remindHours: 12 }) }) } }
        : { status: 200, json: { ok: true, changed: [], opsNotify: envLockedView() } },
    );
    await page.fire("onSave", "onclick");
    expect(page.posts.map((p) => p.url)).toEqual(["controls/ops-notify"]);
    expect(page.html("opsNotifyActions")).not.toContain("Confirm reset");
    await page.fire("onResetConfirm", "onclick", { detail: 1 });
    expect(page.posts.map((p) => p.url)).toEqual(["controls/ops-notify"]);

    // A deliberate second click after the delay resets.
    await page.fire("onReset", "onclick", { detail: 1 });
    vi.advanceTimersByTime(800);
    await page.fire("onResetConfirm", "onclick", { detail: 1 });
    expect(page.posts.map((p) => p.url)).toEqual(["controls/ops-notify", "controls/ops-notify/reset"]);
  });

  it("a poll that left before a save landed cannot re-base the form on the pre-save config", async () => {
    // Env with no destination and paging off; the operator turns it on with a Telegram chat.
    const envEmpty = opsView({
      enabled: false,
      format: null,
      targetHost: null,
      channels: [],
      deliveries: [],
      lastSentAt: null,
      config: maskedConfig({
        source: "env",
        recordState: "absent",
        enabled: false,
        channels: { discord: DISCORD_UNSET, telegram: TELEGRAM_UNSET },
        record: null,
      }),
    });
    const savedTelegram = opsView({
      format: "telegram",
      targetHost: "api.telegram.org",
      channels: [
        { channelId: "123456789/-1001234567890@api.telegram.org", format: "telegram", targetHost: "api.telegram.org", lastResult: null },
      ],
      deliveries: [],
      lastSentAt: null,
      config: maskedConfig({
        channels: { discord: DISCORD_UNSET, telegram: TELEGRAM_MASKED },
        record: { updatedAt: T0, updatedBy: "dashboard", keyId: "abcd1234" },
      }),
    });
    const page = await boot(controlsWith(envEmpty));
    expect(page.html("opsNotifyFields")).toContain(ENV_HINT);
    page.el("onEnabled").checked = true;
    await page.fire("onEnabled", "onchange");
    page.el("onTgToken").value = TELEGRAM_TOKEN;
    await page.fire("onTgToken", "oninput");
    page.el("onTgChat").value = "-1001234567890";
    await page.fire("onTgChat", "oninput");

    // A 3s poll reaches the server before the save does and is answered after it.
    const releaseEarly = page.holdNextControls();
    await page.refresh();
    page.setControls(controlsWith(savedTelegram));
    page.replyToPosts(() => ({
      status: 200,
      json: { ok: true, changed: ["enabled", "telegram.enabled", "telegram.botToken", "telegram.chatId"], opsNotify: savedTelegram },
    }));
    await page.fire("onSave", "onclick");
    expect(page.posts[0].body).toEqual({
      enabled: true,
      discord: { enabled: false },
      telegram: { enabled: true, botToken: TELEGRAM_TOKEN, chatId: "-1001234567890" },
    });
    await releaseEarly();

    expect(page.el("onEnabled").checked).toBe(true);
    expect(page.el("onTgOn").checked).toBe(true);
    expect(page.html("opsNotifyFields")).not.toContain(ENV_HINT);
    expect(page.html("opsNotifyStatus")).toContain("Paging on");
    expect(page.html("opsNotifyStatus")).toContain("dashboard · saved just now");

    // The next edit is a patch against the saved record, not the env view.
    page.el("onRemind").value = "12";
    await page.fire("onRemind", "oninput");
    const remindSaved = opsView({ ...savedTelegram, config: { ...savedTelegram.config, remindHours: 12 } });
    page.replyToPosts(() => ({ status: 200, json: { ok: true, changed: ["remindHours"], opsNotify: remindSaved } }));
    await page.fire("onSave", "onclick");
    expect(page.posts[1].body).toEqual({ remindHours: 12 });
    page.setControls(controlsWith(remindSaved));

    // Same race with the poll sent while the save is in flight.
    let landSave: (r: PostReply) => void = () => {
      throw new Error("the save was not sent");
    };
    page.replyToPosts(
      () =>
        new Promise<PostReply>((resolve) => {
          landSave = resolve;
        }),
    );
    page.el("onRemind").value = "24";
    await page.fire("onRemind", "oninput");
    await page.fire("onSave", "onclick");
    expect(page.html("opsNotifyActions")).toContain("Saving…");
    const releaseDuring = page.holdNextControls();
    await page.refresh();
    const remind24 = opsView({ ...savedTelegram, config: { ...savedTelegram.config, remindHours: 24 } });
    page.setControls(controlsWith(remind24));
    landSave({ status: 200, json: { ok: true, changed: ["remindHours"], opsNotify: remind24 } });
    await page.settle();
    expect(page.el("onRemind").value).toBe("24");
    await releaseDuring();
    expect(page.el("onRemind").value).toBe("24");
    expect(page.html("opsNotifyActions")).not.toContain("Unsaved changes");

    // Polls sent after the save landed are applied as usual.
    page.setControls(controlsWith(opsView({ ...remind24, suppressedThisHour: 3 })));
    await page.refresh();
    expect(page.html("opsNotifyStatus")).toContain("<dt>Suppressed this hour</dt><dd>3</dd>");
  });

  it("a poll answered after a later poll's reply is ignored", async () => {
    const page = await boot(controlsWith(opsView()));
    const releaseOld = page.holdNextControls();
    await page.refresh();
    page.setControls(controlsWith(opsView({ config: maskedConfig({ remindHours: 24 }) })));
    await page.refresh();
    expect(page.el("onRemind").value).toBe("24");
    await releaseOld();
    expect(page.el("onRemind").value).toBe("24");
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

/* -------------------------------------------------------------------------- */
/*  The "Chain & catch-up" panel                                               */
/* -------------------------------------------------------------------------- */

describe("dashboard chain panel markup", () => {
  const source = readFileSync(join(__dirname, "dashboard.ts"), "utf8");
  const script = inlineScripts(DASHBOARD_HTML).join("\n");

  it("puts #chain after #fleet's closing tag and before #rpcUsage, with its nav link after Fleet", () => {
    const chainAt = DASHBOARD_HTML.indexOf('<section id="chain">');
    expect(chainAt).toBeGreaterThan(0);
    const fleetClose = DASHBOARD_HTML.indexOf("</section>", DASHBOARD_HTML.indexOf('<section id="fleet">'));
    expect(chainAt).toBeGreaterThan(fleetClose);
    expect(DASHBOARD_HTML.slice(fleetClose + "</section>".length, chainAt).trim()).toBe("");
    expect(chainAt).toBeLessThan(DASHBOARD_HTML.indexOf('<section id="rpcUsage">'));
    for (const id of ["chainStrip", "chainTimeline", "chainTimelineSpan", "chainKpis", "chainWindows"]) {
      expect(DASHBOARD_HTML).toContain(`id="${id}"`);
    }
    const fleetLink = DASHBOARD_HTML.indexOf('<a href="#fleet"');
    const chainLink = DASHBOARD_HTML.indexOf('<a href="#chain">');
    expect(chainLink).toBeGreaterThan(fleetLink);
    expect(chainLink).toBeLessThan(DASHBOARD_HTML.indexOf('<a href="#rpcUsage">'));
    expect(DASHBOARD_HTML.slice(chainLink, DASHBOARD_HTML.indexOf("</a>", chainLink))).toContain("Chain &amp; catch-up");
  });

  it("lists chain in the scroll-spy right after fleet", () => {
    const spy = /var sections = (\[[^\]]*\]);/.exec(script);
    expect(spy).not.toBeNull();
    const sections = JSON.parse(spy![1]) as string[];
    expect(sections.slice(0, 3)).toEqual(["fleet", "chain", "rpcUsage"]);
  });

  it("keeps the chain and ops-pages panels in one order across sections, nav and scroll-spy", () => {
    const order = ["fleet", "chain", "rpcUsage", "opsNotify", "explorer"];
    const at = (needle: string) => {
      const i = DASHBOARD_HTML.indexOf(needle);
      expect(i, needle).toBeGreaterThan(0);
      return i;
    };
    const sectionAt = order.map((id) => at(`<section id="${id}">`));
    const linkAt = order.map((id) => at(`<a href="#${id}"`));
    expect([...sectionAt].sort((a, b) => a - b)).toEqual(sectionAt);
    expect([...linkAt].sort((a, b) => a - b)).toEqual(linkAt);
    const spy = JSON.parse(/var sections = (\[[^\]]*\]);/.exec(script)![1]) as string[];
    expect(spy.slice(0, order.length)).toEqual(order);
  });

  it("calls renderChain right after renderHero, and renderChain opens with the null guard", () => {
    expect(script).toMatch(/renderHero\(m\);\s*renderChain\(m\);/);
    expect(script).toMatch(/function renderChain\(m\) \{\s*var c = m\.chain;\s*if \(!c \|\| !c\.node\) \{/);
    expect(script).toContain("Chain state not in this snapshot (older build)");
  });

  it("pins the page's mirrored thresholds to chainState.ts", () => {
    expect(script).toContain(`var TL_MIN_SPAN = ${TIMELINE_MIN_SPAN_BLOCKS};`);
    expect(script).toContain(`var CHAIN_STALE_SEC = ${NODE_HEAD_STALE_SEC};`);
    expect(script).toContain(`var CHAIN_CATCHUP_BLOCKS = ${NODE_CATCHING_UP_BLOCKS};`);
  });

  it("keeps the source literal free of backticks, interpolation and backslash escapes", () => {
    // tsc compiles any of these silently into different JavaScript than was written.
    const open = "DASHBOARD_HTML = `";
    const start = source.indexOf(open) + open.length;
    const end = source.indexOf("`", start);
    expect(source.slice(end, end + 2)).toBe("`;");
    expect(source.indexOf("`", end + 1)).toBe(-1);
    const body = source.slice(start, end);
    expect(body).not.toContain("${");
    expect(body).not.toContain("\\");
  });
});

describe("dashboard chain panel renders", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const FAILED = "Chain panel failed to render";
  const CLS: Record<ChainTone, string> = { good: "good", info: "cyan", warn: "warn", bad: "bad", dim: "dim" };
  const pillHtml = (cls: string, word: string) => `<span class="pill ${cls}"><span class="dot"></span>${word}</span>`;
  const LEDGER_WORDS: Record<GapLedgerState, string> = {
    clear: "clear",
    draining: "draining",
    held: "held",
    "blocked-by-node": "blocked by node",
    idle: "idle",
    unknown: "unknown",
  };
  const SOURCE_WORDS: Record<SourceState, string> = {
    primary: "primary",
    fallback: "FALLBACK",
    "reset-by-restart": "RESET BY RESTART",
    stale: "stale",
  };
  /** One card's / row's slice of the strip, from its label to the next label. */
  const between = (html: string, from: string, to: string | null) => {
    const a = html.indexOf(`>${from}<`);
    expect(a, from).toBeGreaterThanOrEqual(0);
    return to === null ? html.slice(a) : html.slice(a, html.indexOf(`>${to}<`, a));
  };
  const json = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
  /** The axis labels as drawn: side, centre (% of the axis) and text without the per-mark colour spans. */
  const axisLabels = (axis: string) =>
    [...axis.matchAll(/<div class="tl-lbl (above|below)" style="left:([\d.]+)%">(.*?)<\/div>/g)].map((m) => ({
      side: m[1],
      at: Number(m[2]),
      text: m[3].replace(/<[^>]+>/g, ""),
    }));

  async function fullSnapshot(): Promise<Record<string, unknown>> {
    return json(await makeHarness().seam.buildSnapshot()) as unknown as Record<string, unknown>;
  }
  async function withChain(chain: unknown, base?: Record<string, unknown>): Promise<RenderedPage> {
    return renderDashboard({ ...(base ?? (await fullSnapshot())), chain });
  }
  /** Same shape, every leaf null: the worst a half-written block can look. */
  function nullLeaves(v: unknown): unknown {
    if (Array.isArray(v)) return v.map(nullLeaves);
    if (v !== null && typeof v === "object") {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, nullLeaves(x)]));
    }
    return null;
  }

  it("renders the bootstrap snapshot", async () => {
    const boot = json(await makeHarness().seam.buildBootstrapSnapshot());
    expect(boot.chain?.node).toBeTruthy();
    const page = await renderDashboard(boot);
    expect(page.live).toMatch(/^Live/);
    const strip = page.html("chainStrip");
    expect(strip).not.toContain(FAILED);
    const node = boot.chain!.node;
    expect(strip).toContain(pillHtml(CLS[nodeTone(node.state)], NODE_WORDS[node.state]));
    expect(page.html("chainKpis")).toContain("Node executed head");
  });

  it("shows the placeholder for an older build's snapshot and for an all-null chain block", async () => {
    const base = await fullSnapshot();
    const allNull = { node: null, pipelines: null, gaps: null, sources: null, listings: null, windows: null, summary: null };
    for (const chain of [undefined, null, allNull]) {
      const page = await withChain(chain, base);
      expect(page.live).toMatch(/^Live/);
      expect(page.html("chainStrip")).toBe('<div class="hint">Chain state not in this snapshot (older build)</div>');
      expect(page.display("chainTimelineCard")).toBe("none");
      expect(page.html("chainKpis")).toBe("");
      expect(page.display("chainWindows")).toBe("none");
    }
  });

  it("renders a chain block whose every leaf is null without throwing", async () => {
    const page = await withChain(nullLeaves(incidentChain("0930")));
    expect(page.live).toMatch(/^Live/);
    const strip = page.html("chainStrip");
    expect(strip).not.toContain(FAILED);
    expect(strip).toContain(pillHtml("dim", "unknown"));
    expect(page.html("chainTimeline")).toContain("No block references in this snapshot.");
    expect(page.html("chainKpis")).toContain("Node executed head");
    expect(page.display("chainWindows")).toBe("none");
  });

  it("09-15 frozen node: frozen, both tails waiting on the node, no tip", async () => {
    const page = await withChain(json(incidentChain("0915")));
    const strip = page.html("chainStrip");
    expect(strip).not.toContain(FAILED);
    expect(between(strip, "Node", "Pipelines")).toContain(pillHtml("bad", "frozen"));
    expect(strip).toContain("Node has stopped: its newest block is 5d 3h old");
    const pipes = between(strip, "Pipelines", "History owed");
    expect(pipes.split(pillHtml("cyan", "waiting on node")).length - 1).toBe(2);
    expect(pipes).toContain("Waiting on the node — at its executed head");
    expect(pipes).not.toContain(">live<");
    expect(between(strip, "DEX ledger", "Explorer ledger")).toContain(pillHtml("good", "clear"));
    expect(between(strip, "Explorer ledger", "Sources")).toContain(pillHtml("dim", "unknown"));
    expect(strip).toContain("gate: the replayer does not report to this process");
    const kpis = page.html("chainKpis");
    expect(kpis).toContain("70,000,000");
    expect(kpis).toContain("tip unknown");
    expect(kpis).toMatch(/Head age<\/div><div class="val sm" style="color:var\(--bad\)">5d 3h</);
    expect(page.text("chainTimelineFoot")).toContain("tip unknown in this snapshot");
  });

  it("09-25 execution halt: frozen, waiting on the node, owed blocks blocked by the node, a role on the fallback", async () => {
    const page = await withChain(json(incidentChain("0925")));
    const strip = page.html("chainStrip");
    expect(strip).not.toContain(FAILED);
    expect(between(strip, "Node", "Pipelines")).toContain(pillHtml("bad", "frozen"));
    const pipes = between(strip, "Pipelines", "History owed");
    expect(pipes.split(pillHtml("cyan", "waiting on node")).length - 1).toBe(2);
    expect(between(strip, "DEX ledger", "Explorer ledger")).toContain(pillHtml("dim", "blocked by node"));
    expect(between(strip, "Explorer ledger", "Sources")).toContain(pillHtml("cyan", "draining"));
    expect(strip).toContain("explorer stood down");
    const sources = between(strip, "Sources", null);
    expect(sources).toContain(pillHtml("warn", "FALLBACK"));
    expect(sources).toContain("api — public RPC (fallback since 04:00Z: getBlockNumber: read ECONNRESET)");
    const kpis = page.html("chainKpis");
    expect(kpis).toMatch(/Node behind tip<\/div><div class="val sm" style="color:var\(--warn\)">4,963,474</);
    expect(kpis).toContain("not closing on the tip");
  });

  it("09-30 parked above the node: re-executing node, both tails parked, the breaker reset by restart", async () => {
    const chain = incidentChain("0930");
    const page = await withChain(json(chain));
    const strip = page.html("chainStrip");
    expect(strip).not.toContain(FAILED);
    expect(between(strip, "Node", "Pipelines")).toContain(pillHtml("warn", "re-executing"));
    const pipes = between(strip, "Pipelines", "History owed");
    expect(pipes.split(pillHtml("warn", "parked above node")).length - 1).toBe(2);
    expect(pipes).toContain("wm 76,875,262 · vs node -4,893,516 · vs tip +24,744");
    expect(pipes).toContain("AHEAD of the node");
    expect(between(strip, "DEX ledger", "Explorer ledger")).toContain(pillHtml("cyan", "draining"));
    expect(strip).toContain("gate: DEX live pass (lag 40/500/350) · explorer pass (lag 300/2,000/500)");
    const sources = between(strip, "Sources", null);
    expect(sources).toContain(pillHtml("warn", "RESET BY RESTART"));
    expect(sources).toContain(pillHtml("good", "primary"));

    // The block axis: header, bands, merged watermark label, off-scale parked ranges.
    expect(page.text("chainTimelineSpan")).toBe("· oldest owed 66.58M → tip 76.90M · 10.32M blocks · node at 52%");
    const axis = page.html("chainTimeline");
    expect(axisLabels(axis)).toEqual([
      { side: "above", at: expect.any(Number), text: "node 71.98M" },
      { side: "above", at: expect.any(Number), text: "tip 76.90M" },
      { side: "below", at: expect.any(Number), text: "oldest owed 66.58M" },
      { side: "below", at: expect.any(Number), text: "DEX 76.88M · EXP 76.88M" },
    ]);
    // A merged label keeps each mark's own colour.
    expect(axis).toContain('<span style="color:var(--warn)">DEX 76.88M</span> · <span style="color:var(--warn)">EXP 76.88M</span>');
    expect(axis).toContain(">4.89M owed above node<");
    expect(axis).toContain(">oldest owed 66.58M<");
    expect(page.text("chainTimelineFoot")).toBe("◂ 428 parked · 1.70M blocks (off scale)");
    // Positions come from the same domain the server's timelineDomain computes.
    const dom = timelineDomain({
      tip: chain.node.consensusTip,
      marks: [chain.node.executedHead, chain.pipelines.dex.watermark, chain.pipelines.explorer!.watermark],
      oldestPendingFrom: chain.gaps.dex.oldestPendingFrom,
    })!;
    const left = (b: number) => `left:${(((b - dom.lo) / (dom.hi - dom.lo)) * 100).toFixed(2)}%`;
    expect(axis).toContain(`<div class="tl-mark" style="${left(chain.node.consensusTip!)};background:var(--accent)">`);
    expect(axis).toContain(`<div class="tl-mark" style="${left(chain.node.executedHead!)};background:var(--warn)">`);

    const kpis = page.html("chainKpis");
    expect(kpis).toContain("71,981,746");
    expect(kpis).toContain("76,900,006");
    expect(kpis).toContain("ETA 38h 9m → 2026-10-02 13:21Z");
    expect(kpis).toContain("+45.8 blk/s · newest block 5d 17h old");
  });

  it("a caught-up fleet is one full-width executed bar captioned with the spread", async () => {
    const chain = json(incidentChain("0930"));
    const tip = 76_900_006;
    chain.node = { ...chain.node, state: "following", executedHead: tip, consensusTip: tip, behindTip: 0 };
    chain.pipelines.dex = { ...chain.pipelines.dex, state: "live", watermark: tip - 40 };
    chain.pipelines.explorer = { ...chain.pipelines.explorer!, state: "live", watermark: tip - 12 };
    chain.gaps.dex = { ...chain.gaps.dex, state: "clear", pendingBlocks: 0, parkedRanges: 0 };
    const page = await withChain(chain);
    expect(page.text("chainTimelineSpan")).toBe("· all marks within 40 blocks of the tip");
    expect(page.html("chainTimeline")).toContain('<div class="tl-band good" style="left:0.00%;width:100.00%"></div>');
    expect(page.html("chainTimeline")).not.toContain("tl-band warn");
  });

  /*
   * Review finding: a merge at a fixed 1.5% of the width let the tip's and a
   * closing node's labels, both above the axis and both past 90%, draw on top
   * of each other ("node 76.6076.90M") for the hours the node spends 155k-690k
   * blocks behind the tip — on a desktop, and longer on a phone.
   */
  const GLYPH_PX = 6; // JetBrains Mono's advance at 10px
  async function axisAt(chain: ChainCatchUpMetrics, widthPx: number, base: Record<string, unknown>) {
    const el = stub();
    el.clientWidth = widthPx;
    const page = await renderDashboard({ ...base, chain }, { elements: { chainTimeline: el } });
    expect(page.html("chainStrip")).not.toContain(FAILED);
    return axisLabels(page.html("chainTimeline"));
  }
  /** Same-side labels as the browser lays them out (centred at `at`, 6px a glyph) never touch. */
  function expectApart(labels: ReturnType<typeof axisLabels>, widthPx: number, what: string) {
    for (const side of ["above", "below"]) {
      const boxes = labels
        .filter((l) => l.side === side)
        .map((l) => {
          const c = (l.at / 100) * widthPx;
          const w = l.text.length * GLYPH_PX;
          return { from: c - w / 2, to: c + w / 2, text: l.text };
        })
        .sort((a, b) => a.from - b.from);
      for (let i = 1; i < boxes.length; i++) {
        expect(boxes[i].from, `${what} ${side}: "${boxes[i - 1].text}" vs "${boxes[i].text}"`).toBeGreaterThan(boxes[i - 1].to);
      }
    }
  }
  const closing = (behind: number) => {
    const chain = json(incidentChain("0930"));
    chain.node.executedHead = chain.node.consensusTip! - behind;
    return chain;
  };

  it("merges the node's label into the tip's while it closes on the tip, at desktop and phone widths", async () => {
    const base = await fullSnapshot();
    for (const width of [1300, 340]) {
      const labels = await axisAt(closing(300_000), width, base);
      expect(labels.filter((l) => l.side === "above").map((l) => l.text), String(width)).toEqual([
        "node 76.60M · tip 76.90M",
      ]);
      expectApart(labels, width, String(width));
    }
    // Far apart, they keep a label each.
    const parked = await axisAt(closing(4_918_260), 1300, base);
    expect(parked.filter((l) => l.side === "above").map((l) => l.text)).toEqual(["node 71.98M", "tip 76.90M"]);
  });

  it("never draws two labels over each other, and names every mark once, across the node's approach and widths", async () => {
    const base = await fullSnapshot();
    const marks = ["tip", "node", "DEX", "EXP", "oldest owed"];
    for (const behind of [20_000, 150_000, 700_000, 1_500_000, 3_000_000, 4_918_260]) {
      for (const width of [340, 720, 1300, 1900]) {
        const what = `${behind} behind @ ${width}px`;
        const labels = await axisAt(closing(behind), width, base);
        expectApart(labels, width, what);
        const named = labels.flatMap((l) => l.text.split(" · ").map((t) => t.replace(/ [\d.]+[KMB]?$/, "")));
        expect(named.sort(), what).toEqual([...marks].sort());
      }
    }
  });

  it("shows the windows strip only while a known window is active", async () => {
    const chain = json(incidentChain("0930"));
    const quiet = await withChain(chain);
    expect(quiet.display("chainWindows")).toBe("none");
    chain.windows = knownWindowsAt(Date.parse("2026-09-30T07:30:00Z"));
    const inside = await withChain(chain);
    expect(inside.display("chainWindows")).toBe("");
    const strip = inside.html("chainWindows");
    expect(strip).toContain("Inside the host-snapshot window 07:00–07:50Z — HostDudes host-side VM snapshot");
    expect(strip).not.toContain("pg-dump");
  });

  it("colours and names every state as chainState.ts tones it (info is cyan on the panel)", async () => {
    const base = await fullSnapshot();
    const render = async (mutate: (c: ChainCatchUpMetrics) => void) => {
      const chain = json(incidentChain("0930"));
      mutate(chain);
      const page = await withChain(chain, base);
      expect(page.html("chainStrip")).not.toContain(FAILED);
      return page.html("chainStrip");
    };
    for (const s of Object.keys(NODE_WORDS) as NodeSyncState[]) {
      const strip = await render((c) => (c.node.state = s));
      expect(between(strip, "Node", "Pipelines"), s).toContain(pillHtml(CLS[nodeTone(s)], NODE_WORDS[s]));
    }
    for (const s of Object.keys(PIPELINE_WORDS) as PipelineState[]) {
      const strip = await render((c) => (c.pipelines.dex.state = s));
      expect(between(strip, "DEX tail", "Explorer tail"), s).toContain(pillHtml(CLS[pipelineTone(s)], PIPELINE_WORDS[s]));
    }
    for (const s of Object.keys(LEDGER_WORDS) as GapLedgerState[]) {
      const strip = await render((c) => (c.gaps.dex.state = s));
      expect(between(strip, "DEX ledger", "Explorer ledger"), s).toContain(pillHtml(CLS[ledgerTone(s)], LEDGER_WORDS[s]));
    }
    for (const s of Object.keys(SOURCE_WORDS) as SourceState[]) {
      const strip = await render((c) => c.sources.roles.forEach((r) => (r.state = s)));
      expect(between(strip, "Sources", null), s).toContain(pillHtml(CLS[sourceTone(s)], SOURCE_WORDS[s]));
    }
  });

  it("escapes every snapshot string it prints", async () => {
    const chain = json(incidentChain("0930"));
    const evil = '<img src=x onerror="alert(1)">';
    chain.node.sentence = evil;
    chain.pipelines.dex.sentence = evil;
    chain.gaps.dex.numbers = evil;
    chain.sources.roles[0].text = evil;
    chain.sources.roles[0].role = evil;
    chain.windows = knownWindowsAt(Date.parse("2026-09-30T07:30:00Z")).map((w) => ({ ...w, note: evil }));
    const page = await withChain(chain);
    for (const id of ["chainStrip", "chainWindows"]) {
      expect(page.html(id)).not.toContain("<img");
      expect(page.html(id)).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    }
  });

  it("the explorer KPI shows the signed distance to the node, not the clamp's bare 0, while parked", async () => {
    const page = await renderDashboard(await fullSnapshot());
    const body = page.html("explorerBody");
    expect(body).not.toMatch(/>Blocks behind<\/div><div class="val sm"[^>]*>0</);
    expect(body).toMatch(/>Vs node head<\/div><div class="val sm"[^>]*>-4\.90M</);
    expect(body).toContain("parked above node · watermark ahead of the node");
  });

  it("draws live and replay blocks as separate throughput series, breaking a line at null history samples", async () => {
    const strokes: unknown[] = [];
    const ctx: Record<string, unknown> = {
      scale: () => {},
      clearRect: () => {},
      fillText: () => {},
      createLinearGradient: () => ({ addColorStop: () => {} }),
      beginPath: () => {},
      moveTo: () => {},
      lineTo: () => {},
      closePath: () => {},
      fill: () => {},
      stroke: () => strokes.push(ctx.strokeStyle),
    };
    const canvas = { clientWidth: 300, clientHeight: 140, getContext: () => ctx };
    const point = (live: number | null, replay: number | null) => ({
      ts: T0,
      cpuPercent: 1,
      rssMb: 1,
      rpcPerMin: 5,
      apiPerMin: 1,
      swapsPerMin: 1,
      blocksPerMin: (live ?? 0) + (replay ?? 0),
      loopP99Ms: 1,
      dbMb: 1,
      liveBlocksPerMin: live,
      replayBlocksPerMin: replay,
    });
    // Rows from before the columns existed carry null; the snapshot's own sample is appended last.
    const history = [
      point(null, null),
      point(null, null),
      point(600, 900),
      point(610, 950),
      point(null, 990),
      point(620, 1_000),
      point(630, 1_010),
    ];
    const page = await renderDashboard(await fullSnapshot(), { history, elements: { chartThroughput: canvas } });
    expect(page.live).toMatch(/^Live/);
    const count = (color: string) => strokes.filter((s) => s === color).length;
    expect(count("#f59e0b")).toBe(2); // live: two runs either side of the null
    expect(count("#22d3ee")).toBe(1); // replay: one unbroken run
    const legend = page.html("legendThroughput");
    expect(legend).toContain(">Live blocks/min<");
    expect(legend).toContain(">Replay blocks/min<");
    expect(legend).not.toContain(">Blocks/min<");
  });

  it.each<Incident>(["0915", "0925", "0930"])("the %s fixture renders the whole page, not just the panel", async (which) => {
    const page = await withChain(json(incidentChain(which)));
    expect(page.live).toMatch(/^Live/);
    expect(page.html("hero")).toContain("Node ");
  });
});

/* -------------------------------------------------------------------------- */
/*  The War Room page                                                          */
/* -------------------------------------------------------------------------- */

describe("war room script source", () => {
  const source = readFileSync(join(__dirname, "warroomPage.ts"), "utf8");
  const start = source.indexOf("<script>");
  const body = source.slice(start, source.indexOf("</script>", start));

  it("keeps the inline script free of backticks, backslash escapes and all but its one interpolation", () => {
    // tsc compiles any of these silently into different JavaScript than was written.
    expect(start).toBeGreaterThan(0);
    expect(body).not.toContain("`");
    expect(body).not.toContain("\\");
    expect(body.match(/\$\{[^}]*\}/g)).toEqual(["${NODE_TITLES_JSON}"]);
  });
});

describe("war room script renders real payloads", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const json = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
  /** Same shape, every leaf null: the worst a half-written block can look. */
  function nullLeaves(v: unknown): unknown {
    if (Array.isArray(v)) return v.map(nullLeaves);
    if (v !== null && typeof v === "object") {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, nullLeaves(x)]));
    }
    return null;
  }
  async function renderEveryPanel(payload: unknown): Promise<void> {
    const page = await renderWarroom(payload);
    expect(page.failed()).toBe(false);
    for (const id of WARROOM_NODE_IDS) expect(() => page.open(id), id).not.toThrow();
  }

  it("renders the bootstrap and the full snapshot's payloads, every panel included", async () => {
    const h = makeHarness();
    await renderEveryPanel(json(buildWarRoomPayload(await h.seam.buildBootstrapSnapshot(), T0)));
    await renderEveryPanel(json(buildWarRoomPayload(await h.seam.buildSnapshot(), T0)));
  });

  it("survives a payload from an older build, an all-null chain block and a node-only one", async () => {
    const full = json(buildWarRoomPayload(await makeHarness().seam.buildSnapshot(), T0));
    await renderEveryPanel({ ...full, chain: null });
    await renderEveryPanel({ ...full, chain: undefined });
    await renderEveryPanel({ ...full, chain: nullLeaves(full.chain) });
    await renderEveryPanel({ ...full, chain: { node: { state: "frozen" } } });
    const page = await renderWarroom({ ...full, chain: { node: { state: "frozen" } } });
    expect(page.open("indexer")).toContain("This snapshot carries no DEX tail state.");
  });

  it("escapes every chain string it prints", async () => {
    const full = json(buildWarRoomPayload(await makeHarness().seam.buildSnapshot(), T0));
    full.chain!.node.sentence = '<img src=x onerror="alert(1)">';
    full.chain!.pipelines.dex.numbers = "<b>bold</b>";
    const page = await renderWarroom(full);
    const panel = page.open("indexer");
    expect(panel).not.toContain("<img");
    expect(panel).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    expect(panel).toContain("&lt;b&gt;bold&lt;/b&gt;");
  });

  it("the harness itself catches a render-time TypeError", async () => {
    const full = json(buildWarRoomPayload(await makeHarness().seam.buildSnapshot(), T0));
    expect((await renderWarroom({ ...full, rpc: null })).failed()).toBe(true);
  });
});
