import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { NoopLogger } from "../test/kit";
import type { MonitorConfig } from "../types";
import type { MetricsHistory } from "./MetricsHistory";
import type { MetricsService } from "./MetricsService";
import type { SqlConsole, SqlQueryResult } from "./SqlConsole";
import {
  type ExplorerPruneControl,
  isLoopbackHost,
  MonitoringServer,
  type OpsNotifyControl,
  type ReceiptBackfillControl,
  resolveControlsEditability,
  type RpcUsageControl,
} from "./MonitoringServer";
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
    swapBatches: number;
    sqlRuns: string[];
  };
}

function makeConfig(host: string, ingestToken: string | undefined): MonitorConfig {
  return {
    enabled: true,
    port: 0,
    host,
    ingestToken,
    boxLabel: "test box",
    uniswapApiRpsLimit: 0,
  };
}

async function boot(host: string, ingestToken: string | undefined): Promise<Harness> {
  const state = {
    receipt: true,
    prune: true,
    rpcTotal: 100,
    testPages: 0,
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
  const opsNotify: OpsNotifyControl = {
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
    }),
    sendTest: async () => {
      state.testPages += 1;
      return { ok: true, status: 200 };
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
      expect(test.json).toEqual({ ok: true });
      expect(h.state.testPages).toBe(1);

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
