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
