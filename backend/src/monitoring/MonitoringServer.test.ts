import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import type { IExplorerMeta } from "../database/repositories/explorer";
import { keepAliveLoad, NoopLogger, settlesWithin } from "../test/kit";
import type { MonitorConfig, OpsNotifyConfig } from "../types";
import type { MetricsHistory } from "./MetricsHistory";
import type { MetricsService } from "./MetricsService";
import type { SqlConsole, SqlQueryResult } from "./SqlConsole";
import {
  type ExplorerPruneControl,
  fitOpsNotifyView,
  isLoopbackHost,
  MonitoringServer,
  OPS_NOTIFY_VIEW_MAX_BYTES,
  type OpsNotifyControl,
  type OpsNotifyView,
  type ReceiptBackfillControl,
  resolveControlsEditability,
  type RpcUsageControl,
  sqlConsoleErrorStatus,
} from "./MonitoringServer";
import { OpsNotifier } from "./OpsNotifier";
import { META_OPS_NOTIFY_CONFIG, resolveOpsNotifyConfig, resolveOpsNotifyKeys } from "./opsNotifyConfig";
import { OpsNotifyConfigStore, bindOpsNotifyControl, type OpsNotifyProbeOutcome } from "./opsNotifyStore";
import { buildOpsNotifyTransport } from "./opsNotifyTransport";
import type { SwapOpsCollector } from "./SwapOpsCollector";
import type { TrafficOpsCollector } from "./TrafficOpsCollector";

/**
 * Route-level tests against a real Express listener on an ephemeral port. The
 * metrics/history collaborators are never reached by the routes exercised here,
 * so they are inert stubs; the four controls are in-memory fakes that record
 * the last write so a test can prove the 200 path really mutated something and
 * the 401/403 paths really did not. The SQL console fake records every
 * statement it is asked to run for the same reason: a rejected POST /db/sql
 * must never reach the pools.
 */

const TOKEN = "correct-horse-battery-staple-0123456789";
const HEADER = "x-nest-ops-token";

interface Harness {
  readonly base: string;
  readonly server: MonitoringServer;
  readonly state: {
    receipt: boolean;
    prune: boolean;
    rpcTotal: number;
    testPages: number;
    configWrites: number;
    configResets: number;
    swapBatches: number;
    sqlRuns: string[];
  };
}

/** Env with nothing configured: what the fake control serves as its masked config. */
const ENV_OFF: OpsNotifyConfig = {
  enabled: false,
  webhookUrl: undefined,
  format: undefined,
  telegramChatId: undefined,
  remindHours: 24,
  heartbeatUrl: undefined,
};
const RESOLVED_OFF = resolveOpsNotifyConfig("", ENV_OFF, resolveOpsNotifyKeys(ENV_OFF, undefined));

function makeConfig(host: string, ingestToken: string | undefined): MonitorConfig {
  return {
    enabled: true,
    port: 0,
    host,
    ingestToken,
    boxLabel: "test box",
    uniswapApiRpsLimit: 0,
    dexPgUrl: undefined,
    explorerPgUrl: undefined,
  };
}

async function boot(
  host: string,
  ingestToken: string | undefined,
  opsNotifyOverride?: OpsNotifyControl,
  sqlQueryOverride?: (sql: string) => Promise<SqlQueryResult>,
): Promise<Harness> {
  const state = {
    receipt: true,
    prune: true,
    rpcTotal: 100,
    testPages: 0,
    configWrites: 0,
    configResets: 0,
    swapBatches: 0,
    sqlRuns: [] as string[],
  };
  const receipt: ReceiptBackfillControl = {
    available: true,
    isEnabled: async () => state.receipt,
    setEnabled: async (v) => {
      state.receipt = v;
    },
  };
  const prune: ExplorerPruneControl = {
    available: true,
    isEnabled: async () => state.prune,
    setEnabled: async (v) => {
      state.prune = v;
    },
  };
  const rpc: RpcUsageControl = {
    available: true,
    currentTotal: async () => state.rpcTotal,
    align: async (total) => {
      state.rpcTotal = total;
    },
    reset: async () => {
      state.rpcTotal = 0;
    },
  };
  const opsNotify: OpsNotifyControl = opsNotifyOverride ?? {
    available: true,
    status: () => ({
      enabled: true,
      format: "log",
      targetHost: "(log only)",
      heartbeat: false,
      active: [],
      lastSentAt: null,
      lastSendError: null,
      suppressedThisHour: 0,
      channels: [],
      deliveries: [],
      configPending: false,
    }),
    configView: () => ({ source: "env", keyStatus: "none", config: RESOLVED_OFF.masked }),
    sendTest: async () => {
      state.testPages += 1;
      return { ok: true, channels: [{ channelId: "(log only)", format: "log", ok: true }] };
    },
    saveConfig: async () => {
      state.configWrites += 1;
      return { ok: true, resolved: RESOLVED_OFF, changed: ["enabled"] };
    },
    resetConfig: async () => {
      state.configResets += 1;
      return { ok: true, resolved: RESOLVED_OFF, changed: [] };
    },
  };
  const swapOps = {
    ingest: (events: unknown[]) => {
      state.swapBatches += 1;
      return events.length;
    },
  } as unknown as SwapOpsCollector;
  const sqlConsole = {
    listSources: () => [{ id: "dex-pg", label: "DEX (pg)", available: true }],
    listTables: async () => [],
    describeTable: async () => [],
    query: async (_source: unknown, sql: string): Promise<SqlQueryResult> => {
      state.sqlRuns.push(sql);
      if (sqlQueryOverride) return sqlQueryOverride(sql);
      return { columns: ["n"], rows: [{ n: 1 }], rowCount: 1, truncated: false, elapsedMs: 0, sql };
    },
  } as unknown as SqlConsole;
  const server = new MonitoringServer(
    makeConfig(host, ingestToken),
    {} as unknown as MetricsService,
    {} as unknown as MetricsHistory,
    swapOps,
    {} as unknown as TrafficOpsCollector,
    new NoopLogger(),
    receipt,
    rpc,
    undefined,
    sqlConsole,
    prune,
    opsNotify,
  );
  await server.start();
  const address = (server as unknown as { server: Server }).server.address() as AddressInfo;
  return { base: `http://127.0.0.1:${address.port}`, server, state };
}

async function post(
  base: string,
  path: string,
  body: unknown,
  token?: string,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token !== undefined) headers[HEADER] = token;
  const res = await fetch(`${base}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

async function controls(base: string): Promise<Record<string, unknown>> {
  const res = await fetch(`${base}/controls.json`);
  expect(res.status).toBe(200);
  return (await res.json()) as Record<string, unknown>;
}

/**
 * The reviewer's scenario: syntactically a SELECT, passes the console's keyword
 * guard, and kills every other backend of the indexer's own pg role.
 */
const TERMINATE_SQL = "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE pid <> pg_backend_pid()";

/**
 * Every route that must sit behind assertControlWrite, with a body that the
 * 200 path accepts. POST /db/sql is in the list on purpose: it is not a read.
 */
const MUTATING_ROUTES: Array<[string, unknown]> = [
  ["/controls/receipt-backfill", { enabled: false }],
  ["/controls/explorer-prune", { enabled: false }],
  ["/controls/rpc-usage", { total: 42 }],
  ["/controls/ops-notify", { enabled: false }],
  ["/controls/ops-notify/reset", {}],
  ["/controls/ops-notify/test", {}],
  ["/db/sql", { source: "dex-pg", sql: TERMINATE_SQL }],
];

describe("resolveControlsEditability", () => {
  it("is editable whenever a token exists, on any bind host", () => {
    expect(resolveControlsEditability({ host: "0.0.0.0", ingestToken: TOKEN }).editable).toBe(true);
    expect(resolveControlsEditability({ host: "127.0.0.1", ingestToken: TOKEN }).editable).toBe(true);
  });

  it("is editable without a token only on a loopback bind", () => {
    for (const host of ["127.0.0.1", "localhost", "::1"]) {
      expect(isLoopbackHost(host)).toBe(true);
      expect(resolveControlsEditability({ host, ingestToken: undefined }).editable).toBe(true);
    }
    const off = resolveControlsEditability({ host: "0.0.0.0", ingestToken: undefined });
    expect(isLoopbackHost("0.0.0.0")).toBe(false);
    expect(off.editable).toBe(false);
    expect(off.editableReason).toContain("MONITOR_INGEST_TOKEN");
  });

  it("treats an empty token the same as no token (env parsing never yields one, but be safe)", () => {
    expect(resolveControlsEditability({ host: "0.0.0.0", ingestToken: "" }).editable).toBe(false);
  });
});

describe("MonitoringServer controls auth", () => {
  let h: Harness | undefined;

  afterEach(async () => {
    await h?.server.stop();
    h = undefined;
  });

  describe("with MONITOR_INGEST_TOKEN set on a non-loopback bind", () => {
    it("reports editable and keeps the legacy three controls in shape", async () => {
      h = await boot("0.0.0.0", TOKEN);
      const j = await controls(h.base);
      expect(j.receiptBackfill).toEqual({ available: true, enabled: true });
      expect(j.explorerPrune).toEqual({ available: true, enabled: true });
      expect(j.rpcUsage).toEqual({ available: true, total: 100 });
      expect(j.editable).toBe(true);
      expect(typeof j.editableReason).toBe("string");
      // The notifier status rides along untouched.
      expect((j.opsNotify as { enabled: boolean }).enabled).toBe(true);
    });

    it.each(MUTATING_ROUTES)("%s answers 401 to a wrong token and touches nothing", async (path, body) => {
      h = await boot("0.0.0.0", TOKEN);
      const before = structuredClone(h.state);
      const wrong = await post(h.base, path, body, TOKEN.slice(0, -1) + "x");
      expect(wrong.status).toBe(401);
      expect(wrong.json).toEqual({ error: "unauthorized" });
      const missing = await post(h.base, path, body);
      expect(missing.status).toBe(401);
      expect(h.state).toEqual(before);
    });

    it("rejects a same-length token that differs in one byte", async () => {
      h = await boot("0.0.0.0", TOKEN);
      const almost = TOKEN.slice(0, -1) + (TOKEN.endsWith("9") ? "8" : "9");
      expect(almost.length).toBe(TOKEN.length);
      const r = await post(h.base, "/controls/receipt-backfill", { enabled: false }, almost);
      expect(r.status).toBe(401);
      expect(h.state.receipt).toBe(true);
    });

    it("accepts the right token on every mutating route and returns the legacy response shapes", async () => {
      h = await boot("0.0.0.0", TOKEN);

      const receipt = await post(h.base, "/controls/receipt-backfill", { enabled: false }, TOKEN);
      expect(receipt.status).toBe(200);
      expect(receipt.json).toEqual({ receiptBackfill: { available: true, enabled: false }, enabled: false });
      expect(h.state.receipt).toBe(false);

      const prune = await post(h.base, "/controls/explorer-prune", { enabled: false }, TOKEN);
      expect(prune.status).toBe(200);
      expect(prune.json).toEqual({ explorerPrune: { available: true, enabled: false }, enabled: false });
      expect(h.state.prune).toBe(false);

      const rpc = await post(h.base, "/controls/rpc-usage", { total: 42 }, TOKEN);
      expect(rpc.status).toBe(200);
      expect(rpc.json).toEqual({ rpcUsage: { available: true, total: 42 } });
      expect(h.state.rpcTotal).toBe(42);

      const test = await post(h.base, "/controls/ops-notify/test", {}, TOKEN);
      expect(test.status).toBe(200);
      expect(test.json).toEqual({ ok: true, channels: [{ channelId: "(log only)", format: "log", ok: true }] });
      expect(h.state.testPages).toBe(1);

      const save = await post(h.base, "/controls/ops-notify", { enabled: false }, TOKEN);
      expect(save.status).toBe(200);
      expect(save.json).toMatchObject({ ok: true, changed: ["enabled"], opsNotify: { source: "env", editable: true } });
      expect(h.state.configWrites).toBe(1);

      const reset = await post(h.base, "/controls/ops-notify/reset", {}, TOKEN);
      expect(reset.status).toBe(200);
      expect(h.state.configResets).toBe(1);

      const sql = await post(h.base, "/db/sql", { source: "dex-pg", sql: "SELECT 1 AS n" }, TOKEN);
      expect(sql.status).toBe(200);
      expect(sql.json).toMatchObject({ columns: ["n"], rows: [{ n: 1 }], rowCount: 1 });
      expect(h.state.sqlRuns).toEqual(["SELECT 1 AS n"]);
    });

    it("still validates the body after auth (400 on a bad payload)", async () => {
      h = await boot("0.0.0.0", TOKEN);
      const r = await post(h.base, "/controls/receipt-backfill", { enabled: "yes" }, TOKEN);
      expect(r.status).toBe(400);
      expect(h.state.receipt).toBe(true);
    });
  });

  describe("with no token on a non-loopback bind (today's nodebox)", () => {
    it("reports editable:false with the fix sentence", async () => {
      h = await boot("0.0.0.0", undefined);
      const j = await controls(h.base);
      expect(j.editable).toBe(false);
      expect(j.editableReason).toBe(
        "Set MONITOR_INGEST_TOKEN on the indexer box to edit here; env-only until then.",
      );
      // Reads are unchanged.
      expect(j.receiptBackfill).toEqual({ available: true, enabled: true });
    });

    it.each(MUTATING_ROUTES)("%s answers 403 with the reason and touches nothing", async (path, body) => {
      h = await boot("0.0.0.0", undefined);
      const before = structuredClone(h.state);
      const r = await post(h.base, path, body);
      expect(r.status).toBe(403);
      expect(r.json).toEqual({
        error: "Set MONITOR_INGEST_TOKEN on the indexer box to edit here; env-only until then.",
      });
      // A header cannot buy the write when the server has no token to compare against.
      const withHeader = await post(h.base, path, body, TOKEN);
      expect(withHeader.status).toBe(403);
      expect(h.state).toEqual(before);
    });

    it("never lets an unauthenticated SELECT reach the indexer's pools (pg_terminate_backend regression)", async () => {
      h = await boot("0.0.0.0", undefined);
      const r = await post(h.base, "/db/sql", { source: "dex-pg", sql: TERMINATE_SQL });
      expect(r.status).toBe(403);
      expect(r.json).toEqual({
        error: "Set MONITOR_INGEST_TOKEN on the indexer box to edit here; env-only until then.",
      });
      // Not even the harmless one: the gate is on the route, not on the statement.
      const benign = await post(h.base, "/db/sql", { source: "dex-pg", sql: "SELECT 1" }, TOKEN);
      expect(benign.status).toBe(403);
      expect(h.state.sqlRuns).toEqual([]);
      // Metadata GETs stay open, as documented — they are reads.
      const sources = await fetch(`${h.base}/db/sources`);
      expect(sources.status).toBe(200);
    });

    it("does NOT gate ingest — the web app keeps landing events (boot warning covers this case)", async () => {
      h = await boot("0.0.0.0", undefined);
      const r = await post(h.base, "/ingest/swap-events", { events: [{ kind: "x" }] });
      expect(r.status).toBe(200);
      expect(h.state.swapBatches).toBe(1);
    });
  });

  describe("with no token on a loopback bind (dev box / SSH tunnel)", () => {
    it("stays editable without any header, exactly as before", async () => {
      h = await boot("127.0.0.1", undefined);
      const j = await controls(h.base);
      expect(j.editable).toBe(true);
      const r = await post(h.base, "/controls/explorer-prune", { enabled: false });
      expect(r.status).toBe(200);
      expect(r.json).toEqual({ explorerPrune: { available: true, enabled: false }, enabled: false });
      expect(h.state.prune).toBe(false);
      // The SQL console keeps working through the SSH tunnel without a token.
      const sql = await post(h.base, "/db/sql", { source: "dex-pg", sql: "SELECT 1" });
      expect(sql.status).toBe(200);
      expect(h.state.sqlRuns).toEqual(["SELECT 1"]);
    });
  });
});

describe("POST /db/sql error statuses (sqlConsoleErrorStatus)", () => {
  let h: Harness | undefined;
  afterEach(async () => {
    await h?.server.stop();
    h = undefined;
  });

  const BUSY = "another SQL console query is still running on this source; try again when it finishes";

  it.each<[string, number]>([
    [BUSY, 429],
    ["Monitor SQL login (MONITOR_DEX_PG_URL) must be distinct from the writer and have only SELECT privileges", 503],
    ["writes are not allowed: cannot execute setval() in a read-only transaction", 400],
    ["query timed out after 5000ms", 400],
    ["query timed out after 1000ms waiting for a lock", 400],
    ["side-effect functions are not allowed", 400],
    ["only SELECT / WITH / EXPLAIN queries are allowed", 400],
    ["Unicode escapes (U&) are not allowed", 400],
    ["query result exceeded the console's 4 MB output budget; select fewer or narrower columns", 400],
    ["query result exceeded the console's 8 MB output budget; select fewer or narrower columns", 400],
    ["the SQL console cannot meter this Postgres session's output, so it does not run the query", 500],
    ["SQLite query process failed: FATAL ERROR: Reached heap limit", 500],
    ['relation "nope" does not exist', 500],
  ])("%s answers %i", (message, status) => {
    expect(sqlConsoleErrorStatus(message)).toBe(status);
  });

  it("answers a console refusal with its status and message, behind the unchanged gate", async () => {
    h = await boot("0.0.0.0", TOKEN, undefined, async () => {
      throw new Error(BUSY);
    });
    const busy = await post(h.base, "/db/sql", { source: "dex-pg", sql: "SELECT 1" }, TOKEN);
    expect(busy.status).toBe(429);
    expect(busy.json).toEqual({ error: BUSY });
    expect(h.state.sqlRuns).toEqual(["SELECT 1"]);
    // The gate still answers first: without the token the console is never asked.
    const missing = await post(h.base, "/db/sql", { source: "dex-pg", sql: "SELECT 1" });
    expect(missing.status).toBe(401);
    expect(h.state.sqlRuns).toEqual(["SELECT 1"]);
  });
});

// ------------------------------------------------- ops-notify config routes --

const DC_ID = "112233445566778899";
const DC_TOKEN = "Zq7Kx2Lm9Pw4Rt6Yb1Nc8Vd3Hs5Jf0Ga-Ue_Io2Ty7Re4Wq9Lk3Mn6Bv1Cx8Zs5Ad0Fg";
const DC_URL = `https://discord.com/api/webhooks/${DC_ID}/${DC_TOKEN}`;
const TG_BOT_ID = "7123456789";
const TG_SECRET = "AAHq9Zr2Xw7Lm4Kp1Nv8Bt3Yc6Js5Df0Ge-Hu_Io";
const TG_TOKEN = `${TG_BOT_ID}:${TG_SECRET}`;
const TG_CHAT = "-1001234567890";
const BOTH_CHANNELS = {
  enabled: true,
  discord: { enabled: true, webhookUrl: DC_URL },
  telegram: { enabled: true, botToken: TG_TOKEN, chatId: TG_CHAT },
};

function memoryMeta(): IExplorerMeta & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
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

/** Let the store's publish reach the notifier's queue and run. */
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

interface OpsRig {
  readonly meta: ReturnType<typeof memoryMeta>;
  readonly store: OpsNotifyConfigStore;
  readonly notifier: OpsNotifier;
  readonly control: OpsNotifyControl;
  /** Which secrets were probed, by field. */
  readonly probed: string[];
  probeResults: { discord?: OpsNotifyProbeOutcome; telegram?: OpsNotifyProbeOutcome };
  /** URLs the transports posted to. */
  readonly posts: string[];
  fetchStatus: number;
  fetchBody: string | null;
}

/** The real store, notifier and control over an in-memory meta; transports post to a fake fetch. */
function opsRig(): OpsRig {
  const env: OpsNotifyConfig = { ...ENV_OFF, configKey: Buffer.alloc(32, 5).toString("base64") };
  const logger = new NoopLogger();
  const rig = {
    meta: memoryMeta(),
    probed: [] as string[],
    probeResults: {} as OpsRig["probeResults"],
    posts: [] as string[],
    fetchStatus: 204,
    fetchBody: null as string | null,
  };
  const fetchImpl = (async (url: string | URL) => {
    rig.posts.push(String(url));
    return new Response(rig.fetchBody, { status: rig.fetchStatus });
  }) as unknown as typeof fetch;
  const store = new OpsNotifyConfigStore(rig.meta, env, resolveOpsNotifyKeys(env, undefined), logger, {
    probes: {
      discord: async () => {
        rig.probed.push("discord.webhookUrl");
        return rig.probeResults.discord ?? { ok: true };
      },
      telegram: async () => {
        rig.probed.push("telegram.botToken");
        return rig.probeResults.telegram ?? { ok: true };
      },
    },
  });
  const notifier = new OpsNotifier(
    store.current.effective,
    { cachedSnapshot: () => null },
    null,
    rig.meta,
    { role: "indexer", box: "test box" },
    logger,
    {
      buildTransport: (c) => buildOpsNotifyTransport(c, logger, fetchImpl),
      refreshConfig: () => store.refresh(),
    },
  );
  return Object.assign(rig, { store, notifier, control: bindOpsNotifyControl(notifier, store) });
}

async function rawPost(base: string, path: string, init: { contentType?: string; body?: string; token?: string }): Promise<{ status: number; text: string }> {
  const headers: Record<string, string> = {};
  if (init.contentType) headers["content-type"] = init.contentType;
  if (init.token) headers[HEADER] = init.token;
  const res = await fetch(`${base}${path}`, { method: "POST", headers, body: init.body });
  return { status: res.status, text: await res.text() };
}

/** Every 5-character window of a secret — showing last4 is allowed, anything longer is a leak. */
function expectNoSecretIn(text: string): void {
  for (const secret of [DC_TOKEN, TG_SECRET]) {
    for (let i = 0; i + 5 <= secret.length; i++) expect(text).not.toContain(secret.slice(i, i + 5));
  }
  expect(text).not.toContain("enc:v1:");
}

describe("MonitoringServer ops-notify config routes (real store and notifier)", () => {
  let h: Harness | undefined;

  afterEach(async () => {
    await h?.server.stop();
    h = undefined;
  });

  it("POST stores a sealed record; GET serves it masked with source meta; the notifier applies it", async () => {
    const rig = opsRig();
    h = await boot("0.0.0.0", TOKEN, rig.control);
    const r = await post(h.base, "/controls/ops-notify", BOTH_CHANNELS, TOKEN);
    expect(r.status).toBe(200);
    expect(r.json.ok).toBe(true);
    expect(r.json.changed).toEqual(expect.arrayContaining(["enabled", "discord.webhookUrl", "telegram.botToken", "telegram.chatId"]));
    // Both new secrets were checked before anything was written.
    expect(rig.probed).toEqual(["discord.webhookUrl", "telegram.botToken"]);
    const stored = JSON.parse(rig.meta.store.get(META_OPS_NOTIFY_CONFIG)!) as {
      v: number;
      channels: { discord: { sealed: string }; telegram: { sealed: string } };
    };
    expect(stored).toMatchObject({
      v: 1,
      enabled: true,
      channels: {
        discord: { enabled: true, webhookId: DC_ID, last4: DC_TOKEN.slice(-4) },
        telegram: { enabled: true, botId: TG_BOT_ID, chatId: TG_CHAT },
      },
    });
    expect(stored.channels.discord.sealed).toMatch(/^enc:v1:/);
    expect(stored.channels.telegram.sealed).toMatch(/^enc:v1:/);

    await flush();
    const ops = (await controls(h.base)).opsNotify as Record<string, unknown>;
    expect(ops).toMatchObject({
      source: "meta",
      keyStatus: "ok",
      editable: true,
      enabled: true,
      format: "multi",
      configPending: false,
      config: {
        source: "meta",
        recordState: "applied",
        channels: {
          discord: { enabled: true, set: true, host: "discord.com", webhookId: DC_ID, last4: DC_TOKEN.slice(-4) },
          telegram: { enabled: true, set: true, botId: TG_BOT_ID, last4: TG_SECRET.slice(-4), chatId: TG_CHAT },
        },
      },
    });
    expect((ops.channels as Array<{ format: string }>).map((c) => c.format)).toEqual(["discord", "telegram"]);
  });

  it("GET /controls.json and the save response never carry a stored secret substring longer than 4 characters", async () => {
    const rig = opsRig();
    h = await boot("0.0.0.0", TOKEN, rig.control);
    const saved = await rawPost(h.base, "/controls/ops-notify", {
      contentType: "application/json",
      body: JSON.stringify(BOTH_CHANNELS),
      token: TOKEN,
    });
    expect(saved.status).toBe(200);
    expectNoSecretIn(saved.text);
    await flush();
    await rig.notifier.sendTest();
    const res = await fetch(`${h.base}/controls.json`);
    const text = await res.text();
    expect(text).toContain(DC_TOKEN.slice(-4));
    expectNoSecretIn(text);
  });

  it("reset blanks the record so env applies again (source env)", async () => {
    const rig = opsRig();
    h = await boot("0.0.0.0", TOKEN, rig.control);
    expect((await post(h.base, "/controls/ops-notify", BOTH_CHANNELS, TOKEN)).status).toBe(200);
    await flush();
    expect(rig.notifier.available).toBe(true);

    const reset = await post(h.base, "/controls/ops-notify/reset", {}, TOKEN);
    expect(reset.status).toBe(200);
    expect(reset.json).toMatchObject({ ok: true, opsNotify: { source: "env" } });
    expect(rig.meta.store.get(META_OPS_NOTIFY_CONFIG)).toBe("");
    await flush();
    const ops = (await controls(h.base)).opsNotify as Record<string, unknown>;
    expect(ops).toMatchObject({
      source: "env",
      enabled: false,
      config: { source: "env", recordState: "absent", channels: { discord: { set: false }, telegram: { set: false } } },
    });
    expect(rig.notifier.available).toBe(false);
  });

  it("a failed destination check answers 422 with the field and the platform code, and writes nothing", async () => {
    const rig = opsRig();
    h = await boot("0.0.0.0", TOKEN, rig.control);
    rig.probeResults.discord = {
      ok: false,
      platformCode: 10015,
      failure: "terminal",
      detail: "http 404 — discord 10015 — Unknown Webhook",
    };
    const dc = await post(h.base, "/controls/ops-notify", { enabled: true, discord: { enabled: true, webhookUrl: DC_URL } }, TOKEN);
    expect(dc.status).toBe(422);
    expect(dc.json).toMatchObject({ field: "discord.webhookUrl", platformCode: 10015, failure: "terminal" });
    expectNoSecretIn(JSON.stringify(dc.json));
    expect(rig.meta.store.has(META_OPS_NOTIFY_CONFIG)).toBe(false);

    rig.probeResults = { telegram: { ok: false, platformCode: 401, failure: "terminal", detail: "http 401 — Unauthorized" } };
    const tg = await post(
      h.base,
      "/controls/ops-notify",
      { enabled: true, telegram: { enabled: true, botToken: TG_TOKEN, chatId: TG_CHAT } },
      TOKEN,
    );
    expect(tg.status).toBe(422);
    expect(tg.json).toMatchObject({ field: "telegram.botToken", platformCode: 401 });
    expect(rig.meta.store.has(META_OPS_NOTIFY_CONFIG)).toBe(false);
  });

  it("bad input is a 400 naming the field; a malformed body never echoes what it carried", async () => {
    const rig = opsRig();
    h = await boot("0.0.0.0", TOKEN, rig.control);
    const masked = await post(h.base, "/controls/ops-notify", { discord: { webhookUrl: { set: true, last4: "abcd" } } }, TOKEN);
    expect(masked.status).toBe(400);
    expect(masked.json).toMatchObject({ field: "discord.webhookUrl" });

    const truncated = await rawPost(h.base, "/controls/ops-notify", {
      contentType: "application/json",
      body: `{"discord":{"webhookUrl":"${DC_URL}"`,
      token: TOKEN,
    });
    expect(truncated.status).toBe(400);
    expect(JSON.parse(truncated.text)).toEqual({ error: "the request body must be valid JSON" });
    expectNoSecretIn(truncated.text);
    expect(rig.probed).toEqual([]);
    expect(rig.meta.store.has(META_OPS_NOTIFY_CONFIG)).toBe(false);
  });

  it("test page: per-channel response, then 429 inside 10 seconds", async () => {
    const rig = opsRig();
    h = await boot("0.0.0.0", TOKEN, rig.control);
    expect((await post(h.base, "/controls/ops-notify", BOTH_CHANNELS, TOKEN)).status).toBe(200);
    await flush();

    const first = await post(h.base, "/controls/ops-notify/test", { channel: "telegram" }, TOKEN);
    expect(first.status).toBe(200);
    expect(first.json).toEqual({
      ok: true,
      channels: [{ channelId: `${TG_BOT_ID}/${TG_CHAT}@api.telegram.org`, format: "telegram", ok: true, status: 204 }],
    });
    expect(rig.posts).toHaveLength(1);
    expect(rig.posts[0].startsWith("https://api.telegram.org/")).toBe(true);

    const second = await post(h.base, "/controls/ops-notify/test", {}, TOKEN);
    expect(second.status).toBe(429);
    expect(second.json.retryAfterMs).toBeGreaterThan(0);
    expect(rig.posts).toHaveLength(1);
  });

  it("test page: an unknown channel is a 400, an unconfigured one a 409 that does not use up the limiter", async () => {
    const rig = opsRig();
    h = await boot("0.0.0.0", TOKEN, rig.control);
    const save = await post(h.base, "/controls/ops-notify", { enabled: true, discord: { enabled: true, webhookUrl: DC_URL } }, TOKEN);
    expect(save.status).toBe(200);
    await flush();

    const slack = await post(h.base, "/controls/ops-notify/test", { channel: "slack" }, TOKEN);
    expect(slack.status).toBe(400);
    expect(slack.json).toMatchObject({ field: "channel" });
    const telegram = await post(h.base, "/controls/ops-notify/test", { channel: "telegram" }, TOKEN);
    expect(telegram.status).toBe(409);
    expect(rig.posts).toHaveLength(0);
    const discord = await post(h.base, "/controls/ops-notify/test", { channel: "discord" }, TOKEN);
    expect(discord.status).toBe(200);
    expect(rig.posts).toEqual([DC_URL]);
  });

  it("rejects a cross-site form or text POST with a 4xx on a loopback bind with no token (CSRF)", async () => {
    const rig = opsRig();
    expect((await rig.store.save({ enabled: true, discord: { enabled: true, webhookUrl: DC_URL } })).ok).toBe(true);
    await flush();
    const storedBefore = rig.meta.store.get(META_OPS_NOTIFY_CONFIG);
    h = await boot("127.0.0.1", undefined, rig.control);

    const form = await rawPost(h.base, "/controls/ops-notify/test", {
      contentType: "application/x-www-form-urlencoded",
      body: "channel=discord",
    });
    expect(form.status).toBe(415);
    const plain = await rawPost(h.base, "/controls/ops-notify/test", { contentType: "text/plain", body: "{}" });
    expect(plain.status).toBe(415);
    const bare = await rawPost(h.base, "/controls/ops-notify/test", {});
    expect(bare.status).toBe(415);
    expect(rig.posts).toEqual([]);

    // Same rule on the config writes.
    const formSave = await rawPost(h.base, "/controls/ops-notify", {
      contentType: "application/x-www-form-urlencoded",
      body: "enabled=false",
    });
    expect(formSave.status).toBe(415);
    const formReset = await rawPost(h.base, "/controls/ops-notify/reset", { contentType: "text/plain" });
    expect(formReset.status).toBe(415);
    expect(rig.meta.store.get(META_OPS_NOTIFY_CONFIG)).toBe(storedBefore);

    // What the dashboard sends — a JSON body — still works through the tunnel.
    const json = await post(h.base, "/controls/ops-notify/test", { channel: "discord" });
    expect(json.status).toBe(200);
    expect(rig.posts).toEqual([DC_URL]);
  });

  it("keeps opsNotify under 2 KB with a full delivery ring of long failures", async () => {
    const rig = opsRig();
    h = await boot("0.0.0.0", TOKEN, rig.control);
    expect((await post(h.base, "/controls/ops-notify", BOTH_CHANNELS, TOKEN)).status).toBe(200);
    await flush();
    rig.fetchStatus = 404;
    rig.fetchBody = JSON.stringify({ code: 10015, message: `Unknown Webhook ${"padding ".repeat(40)}` });
    for (let i = 0; i < 25; i++) await rig.notifier.sendTest();
    expect(rig.notifier.status().deliveries).toHaveLength(20);

    const ops = (await controls(h.base)).opsNotify as OpsNotifyView;
    expect(Buffer.byteLength(JSON.stringify(ops), "utf8")).toBeLessThanOrEqual(OPS_NOTIFY_VIEW_MAX_BYTES);
    expect(ops.deliveries.length).toBeGreaterThan(0);
    expect(ops.deliveries.length).toBeLessThan(20);
    expect(ops.config.channels.discord.set).toBe(true);
  });
});

describe("fitOpsNotifyView", () => {
  it("drops the oldest deliveries first, then trailing active criticals, counting what it left out", () => {
    const base: OpsNotifyView = {
      enabled: true,
      format: "discord",
      targetHost: "discord.com",
      heartbeat: false,
      active: Array.from({ length: 30 }, (_, i) => ({
        component: "rpc",
        headline: `Critical headline number ${i} ${"x".repeat(60)}`,
        since: i,
        lastNotifiedAt: i,
      })),
      lastSentAt: null,
      lastSendError: null,
      suppressedThisHour: 0,
      channels: [],
      deliveries: Array.from({ length: 20 }, (_, i) => ({ at: 20 - i, kind: "critical" as const, ok: true })),
      configPending: false,
      source: "env",
      keyStatus: "none",
      editable: true,
      editableReason: "loopback",
      config: RESOLVED_OFF.masked,
    };
    const fitted = fitOpsNotifyView(base);
    expect(Buffer.byteLength(JSON.stringify(fitted), "utf8")).toBeLessThanOrEqual(OPS_NOTIFY_VIEW_MAX_BYTES);
    expect(fitted.deliveries).toEqual([]);
    expect(fitted.active.length + (fitted.activeOmitted ?? 0)).toBe(30);
    expect(fitted.active[0].since).toBe(0);
    // A view that already fits is returned untouched.
    const small = { ...base, active: [], deliveries: base.deliveries.slice(0, 3) };
    expect(fitOpsNotifyView(small)).toBe(small);
  });
});

describe("MonitoringServer shutdown", () => {
  /**
   * stop() waited on server.close(), which a client that keeps reusing a
   * kept-alive socket (a dashboard tab polling, the web app posting traffic
   * events) never lets call back: the drain spent its whole budget (review,
   * 2026-10-07).
   */
  let h: Harness | undefined;
  let load: ReturnType<typeof keepAliveLoad> | undefined;

  afterEach(async () => {
    load?.stop();
    load = undefined;
    // A stop() that never called back still holds the port: drop its sockets.
    (h?.server as unknown as { server?: Server } | undefined)?.server?.closeAllConnections();
    await h?.server.stop().catch(() => {});
    h = undefined;
  });

  it("stops while a client keeps reusing its kept-alive sockets", async () => {
    h = await boot("127.0.0.1", undefined, undefined, async (sql) => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return { columns: ["n"], rows: [{ n: 1 }], rowCount: 1, truncated: false, elapsedMs: 50, sql };
    });
    load = keepAliveLoad(`${h.base}/db/sql`, {
      sockets: 4,
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ source: "dex-pg", sql: "SELECT 1" }),
    });
    await load.served(8); // every socket has been reused at least once
    expect(load.responses.every((r) => r.status === 200)).toBe(true);

    expect(await settlesWithin(h.server.stop(), 2_000)).toBe("settled");
  });
});
