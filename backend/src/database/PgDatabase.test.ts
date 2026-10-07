import { describe, expect, it } from "vitest";

import { NoopLogger } from "../test/kit";
import { PG_ACQUIRE_TIMEOUT_MS, PgDatabase } from "./PgDatabase";

describe("PgDatabase pool configuration", () => {
  it("bounds connection acquisition and enables TCP keepalive", async () => {
    // 2026-09-20: pg-pool has no default acquisition timeout, so a waiter
    // orphaned when the box's reboot killed every pooled client at once
    // parked FOREVER — two hours of frozen DEX ingestion inside a process
    // whose other lifecycles (on fresh clients) ran normally. The bound is
    // the difference between a thrown, retryable error and an eternal park.
    const db = new PgDatabase("postgres://nest:x@127.0.0.1:1/nest", new NoopLogger(), {
      migrate: false,
    });
    const options = (
      db.pool as unknown as { options: { connectionTimeoutMillis?: number; keepAlive?: boolean } }
    ).options;
    expect(options.connectionTimeoutMillis).toBe(PG_ACQUIRE_TIMEOUT_MS);
    // Generous on purpose: it exists to unpark, not to race healthy loads.
    expect(PG_ACQUIRE_TIMEOUT_MS).toBeGreaterThanOrEqual(10_000);
    expect(options.keepAlive).toBe(true);
    await db.close();
  });
});

describe("PgDatabase.withDedicatedSession (Explorer Plan A PR-3)", () => {
  function pooled(failCheckInterval?: string) {
    const sent: string[] = [];
    const released: unknown[] = [];
    const client = {
      query: async (text: string, params?: unknown[]) => {
        sent.push(params ? `${text} ${JSON.stringify(params)}` : text);
        if (failCheckInterval && text.includes("client_connection_check_interval")) {
          throw Object.assign(new Error("invalid value"), { code: failCheckInterval });
        }
        return { rows: [{ ok: true }], rowCount: 1 };
      },
      release: (destroy?: unknown) => void released.push(destroy),
    };
    const db = new PgDatabase("postgres://nest:x@127.0.0.1:1/nest", new NoopLogger(), { migrate: false });
    (db as unknown as { pool: { connect: () => Promise<typeof client> } }).pool.connect = async () => client;
    return { db, sent, released };
  }

  it("names the session, bounds idle transactions, checks the client connection, and discards the connection after", async () => {
    const { db, sent, released } = pooled();
    const out = await db.withDedicatedSession("nest-explorer-partmaint", async (exec) => {
      await exec.query("SELECT 1");
      return "done";
    });
    expect(out).toBe("done");
    expect(sent).toEqual([
      `SELECT set_config('application_name', $1, false), set_config('idle_in_transaction_session_timeout', '60s', false) ["nest-explorer-partmaint"]`,
      "SELECT set_config('client_connection_check_interval', '10s', false)",
      "SELECT 1",
      "SELECT pg_advisory_unlock_all()",
    ]);
    expect(released).toEqual([true]);
  });

  it("runs without the connection check where the server's platform rejects it (22023), never on another error", async () => {
    const ok = pooled("22023");
    await expect(ok.db.withDedicatedSession("x", async () => "ran")).resolves.toBe("ran");
    const bad = pooled("42501");
    await expect(bad.db.withDedicatedSession("x", async () => "ran")).rejects.toMatchObject({ code: "42501" });
    expect(bad.released).toEqual([true]);
  });
});
