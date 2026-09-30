import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AppConfig } from "../types";
import { NoopLogger } from "../test/kit";
import { MetricsService } from "./MetricsService";
import type { MetricsSnapshot } from "./types";

/** Private seams: the cache the dashboard/MetricsHistory fill and the in-flight guard. */
interface CacheSeam {
  lastSnapshot: MetricsSnapshot | null;
  snapshotInflight: Promise<MetricsSnapshot> | null;
}

function makeService(): { svc: MetricsService; seam: CacheSeam } {
  const svc = new MetricsService(
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { explorer: { maxLagBlocks: 5000, backfillBlocks: 6000 } } as unknown as AppConfig,
    new NoopLogger(),
    null,
  );
  return { svc, seam: svc as unknown as CacheSeam };
}

/**
 * OpsNotifier reads the metrics cache every 30s from the indexer process. That
 * read must be a READ: `snapshot()` starts a fresh build whenever none is in
 * flight, so a second 30s reader would double the steady-state metrics churn
 * (chain-head RPC, meta reads over the WG link, price fetch) on the box the
 * CLAUDE.md says must not gain steady-state load.
 */
describe("MetricsService.cachedSnapshot", () => {
  const T0 = 1_760_000_000_000;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns null before any build has landed and starts no build", () => {
    const { svc, seam } = makeService();
    expect(svc.cachedSnapshot()).toBeNull();
    expect(seam.snapshotInflight).toBeNull();
    expect(seam.lastSnapshot).toBeNull();
  });

  it("serves the last built snapshot age-stamped, exactly as snapshot() would, without touching the builder", () => {
    const { svc, seam } = makeService();
    const built = {
      timestamp: T0 - 20_000,
      health: { status: "healthy", score: 100, alerts: [] },
    } as unknown as MetricsSnapshot;
    seam.lastSnapshot = built;

    const fresh = svc.cachedSnapshot();
    expect(fresh).not.toBeNull();
    expect(fresh).toMatchObject({ timestamp: T0 - 20_000, snapshotAgeMs: 20_000, stale: false });
    expect(fresh!.health.alerts).toEqual([]);
    expect(fresh).not.toBe(built); // a copy: no in-place mutation of the cache
    expect(seam.snapshotInflight).toBeNull();

    // Past the staleness budget the served copy confesses with the same
    // injected critical the dashboard sees — the notifier pages on it.
    vi.setSystemTime(T0 + 10 * 60_000);
    const stale = svc.cachedSnapshot();
    expect(stale).toMatchObject({ stale: true, snapshotAgeMs: 10 * 60_000 + 20_000 });
    expect(stale!.health.status).toBe("unhealthy");
    expect(stale!.health.alerts[0]).toMatchObject({ level: "critical", component: "monitor" });
    expect(stale!.health.alerts[0].message).toMatch(/Metrics snapshot is STALE/);
    // The cached original is untouched (no duplicate alert stacking).
    expect(built.health.alerts).toEqual([]);
    expect(seam.snapshotInflight).toBeNull();
  });
});
