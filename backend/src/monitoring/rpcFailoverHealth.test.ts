import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { IExplorerMeta } from "../database/repositories/explorer";
import type { IChainClient } from "../interfaces";
import { FailoverChainClient } from "../rpc/FailoverChainClient";
import { NoopLogger } from "../test/kit";
import { failoverRecord, makeHarness, T0 } from "../test/metricsHarness";
import { FALLBACK_CRITICAL_AFTER_MS, FALLBACK_ERRORS_PER_MIN } from "./MetricsService";
import { alertFingerprint } from "./OpsNotifier";
import { RPC_FAILOVER_KEY_PREFIX, RpcFailoverReporter } from "./RpcFailoverReporter";
import type { Alert, MetricsSnapshot } from "./types";

const MIN = 60_000;
const HOUR = 3_600_000;

/**
 * Owner ruling O6 through the real healthSummary. The rule reads the per-role
 * breaker records in explorer meta and this process's own fallback meter, so
 * every case goes in through those and out through a built snapshot. The
 * stale-head critical shares the rpc component, hence the headline filter.
 */
function failoverAlerts(s: MetricsSnapshot): Alert[] {
  return s.health.alerts.filter(
    (a) => a.component === "rpc" && /^(RPC FALLBACK MODE|FALLBACK RPC FAILING)/.test(a.message),
  );
}

const tiers = (alerts: Alert[]) => alerts.map((a) => `${a.level}:${a.message.split(" — ")[0]}`);

describe("healthSummary — fallback mode persisting (owner ruling O6)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("pins the ruling's 15 minutes", () => {
    expect(FALLBACK_CRITICAL_AFTER_MS).toBe(15 * MIN);
  });

  it("a trip is a warn through its 15th minute and the critical from the first second past it", async () => {
    const h = makeHarness();
    h.exMeta.set("rpc:failover:indexer", failoverRecord("fallback", T0 - FALLBACK_CRITICAL_AFTER_MS));
    const boundary = failoverAlerts(await h.seam.buildSnapshot());
    expect(boundary).toHaveLength(1);
    expect(boundary[0]).toMatchObject({
      level: "warn",
      component: "rpc",
      message: "RPC FALLBACK MODE — indexer serving from the secondary endpoint (primary unhealthy)",
    });

    h.exMeta.set("rpc:failover:indexer", failoverRecord("fallback", T0 - FALLBACK_CRITICAL_AFTER_MS - 1_000));
    const past = failoverAlerts(await h.seam.buildSnapshot());
    expect(past).toHaveLength(1);
    expect(past[0]).toMatchObject({ level: "critical", component: "rpc" });
    expect(past[0].message).toMatch(/^RPC FALLBACK MODE — indexer serving from the secondary endpoint for 15m /);
    expect(past[0].message).toContain(
      "primary unhealthy longer than 15 min; the hosted provider is now the only data path",
    );
  });

  it("names every role on the fallback and dates the critical from the longest trip", async () => {
    const h = makeHarness();
    h.exMeta.set("rpc:failover:indexer", failoverRecord("fallback", T0 - 2 * HOUR - 5 * MIN));
    h.exMeta.set("rpc:failover:explorer", failoverRecord("fallback", T0 - MIN));
    h.exMeta.set("rpc:failover:api", failoverRecord("primary", T0 - HOUR));
    const alerts = failoverAlerts(await h.seam.buildSnapshot());
    expect(tiers(alerts)).toEqual(["critical:RPC FALLBACK MODE"]);
    expect(alerts[0].message).toContain("indexer, explorer serving from the secondary endpoint for 2h 5m");
  });

  it("ignores stale reports: a dead process's last word never pages", async () => {
    const h = makeHarness();
    h.exMeta.set(
      "rpc:failover:explorer",
      failoverRecord("fallback", T0 - 10 * HOUR, {
        updatedAt: T0 - 10 * HOUR,
        fallbackErroring: true,
        consecutiveFallbackFailures: 40,
      }),
    );
    const s = await h.seam.buildSnapshot();
    expect(s.rpcFailover.fallbackActive).toBe(false);
    expect(s.rpcFailover.roles.find((r) => r.role === "explorer")).toMatchObject({
      stale: true,
      fallbackErroring: true,
    });
    expect(failoverAlerts(s)).toEqual([]);
  });

  it("is silent while every role is on the primary", async () => {
    expect(failoverAlerts(await makeHarness().seam.buildSnapshot())).toEqual([]);
  });

  it("keeps one fingerprint while the duration and the roles move, so it pages once and clears once", async () => {
    const h = makeHarness();
    h.exMeta.set("rpc:failover:indexer", failoverRecord("fallback", T0 - 20 * MIN));
    const [at20] = failoverAlerts(await h.seam.buildSnapshot());
    h.exMeta.set("rpc:failover:indexer", failoverRecord("fallback", T0 - 3 * HOUR));
    h.exMeta.set("rpc:failover:explorer", failoverRecord("fallback", T0 - 16 * MIN));
    const [at3h] = failoverAlerts(await h.seam.buildSnapshot());
    expect(at20.message).not.toBe(at3h.message);
    expect(alertFingerprint(at20)).toBe(alertFingerprint(at3h));

    h.exMeta.set("rpc:failover:indexer", failoverRecord("fallback", T0 - MIN));
    h.exMeta.set("rpc:failover:explorer", failoverRecord("primary", T0 - MIN));
    const [warn] = failoverAlerts(await h.seam.buildSnapshot());
    expect(warn.level).toBe("warn");
    expect(alertFingerprint(warn)).not.toBe(alertFingerprint(at20));
  });
});

describe("healthSummary — fallback provider erroring (owner ruling O6)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** This process's own calls to the fallback endpoint failing (Application.ts labels them `fallback:`). */
  function failFallbackCalls(h: ReturnType<typeof makeHarness>, n: number): void {
    for (let i = 0; i < n; i++) h.metrics.recordRpc("fallback:getLogs", false, 20);
  }

  it("pages when the fallback fails behind a healthy primary: the safety net is gone", async () => {
    const h = makeHarness();
    failFallbackCalls(h, FALLBACK_ERRORS_PER_MIN);
    const alerts = failoverAlerts(await h.seam.buildSnapshot());
    expect(tiers(alerts)).toEqual(["critical:FALLBACK RPC FAILING"]);
    expect(alerts[0].message).toContain("a primary outage now would have no fallback");
  });

  it("says the roles on it are losing data when the erroring fallback is the only endpoint serving", async () => {
    const h = makeHarness();
    h.exMeta.set("rpc:failover:explorer", failoverRecord("fallback", T0 - MIN));
    failFallbackCalls(h, 12);
    const alerts = failoverAlerts(await h.seam.buildSnapshot());
    expect(tiers(alerts)).toEqual(["warn:RPC FALLBACK MODE", "critical:FALLBACK RPC FAILING"]);
    expect(alerts[1].message).toContain("roles in fallback mode are losing data");
  });

  it("keeps one fingerprint while the failure count climbs", async () => {
    const h = makeHarness();
    failFallbackCalls(h, 6);
    const [a] = failoverAlerts(await h.seam.buildSnapshot());
    failFallbackCalls(h, 600);
    const [b] = failoverAlerts(await h.seam.buildSnapshot());
    expect(a.message).not.toBe(b.message);
    expect(alertFingerprint(a)).toBe(alertFingerprint(b));
  });
});

// ------------------------------------------------- breaker → meta → health --

/** The harness's explorer meta Map as the IExplorerMeta a reporter writes through. */
function metaOver(store: Map<string, string>): IExplorerMeta {
  return {
    get: async (key) => store.get(key),
    set: async (key, value) => {
      store.set(key, value);
    },
    getNumber: async (key) => {
      const raw = store.get(key);
      return raw === undefined ? undefined : Number(raw);
    },
    setNumber: async (key, value) => {
      store.set(key, String(value));
    },
  };
}

class DeadEndpoint implements IChainClient {
  private fail(): Promise<never> {
    return Promise.reject(new Error("RPC failed after 1 attempt(s): 401 unauthorized"));
  }
  getBlockNumber(): Promise<number> {
    return this.fail();
  }
  getLogs(): Promise<[]> {
    return this.fail();
  }
  getBlockTimestamp(): Promise<number> {
    return this.fail();
  }
  call(): Promise<string> {
    return this.fail();
  }
  getBalance(): Promise<bigint> {
    return this.fail();
  }
  getNetwork(): Promise<{ chainId: number; name: string }> {
    return this.fail();
  }
}

/** An endpoint that answers every call, with a fixed head. */
class HeadEndpoint implements IChainClient {
  constructor(private readonly head: number) {}
  getBlockNumber(): Promise<number> {
    return Promise.resolve(this.head);
  }
  getLogs(): Promise<[]> {
    return Promise.resolve([]);
  }
  getBlockTimestamp(): Promise<number> {
    return Promise.resolve(1_700_000_000);
  }
  call(): Promise<string> {
    return Promise.resolve("0x");
  }
  getBalance(): Promise<bigint> {
    return Promise.resolve(0n);
  }
  getNetwork(): Promise<{ chainId: number; name: string }> {
    return Promise.resolve({ chainId: 4663, name: "robinhood" });
  }
}

describe("fallback health reaches the dashboard process through meta", () => {
  it("a dead fallback key behind a healthy-mode breaker reaches the snapshot as that role's erroring mark", async () => {
    const h = makeHarness();
    const client = new FailoverChainClient(
      new DeadEndpoint(),
      new DeadEndpoint(),
      { failureThreshold: 1_000 },
      new NoopLogger(),
    );
    for (let i = 0; i < 3; i++) await expect(client.getBlockNumber()).rejects.toThrow();
    const reporter = new RpcFailoverReporter("explorer", () => client.getStatus(), metaOver(h.exMeta), new NoopLogger());
    await reporter.start();
    await reporter.stop();
    client.stop();

    const s = await h.seam.buildSnapshot();
    const explorer = s.rpcFailover.roles.find((r) => r.role === "explorer");
    expect(explorer).toMatchObject({
      mode: "primary",
      stale: false,
      fallbackErroring: true,
      consecutiveFallbackFailures: 3,
    });
    expect(explorer?.lastFallbackFailureAt).toEqual(expect.any(Number));
    // The page for a failing fallback is the rate rule over THIS process's own
    // fallback traffic (FALLBACK RPC FAILING, above). Another role's breaker
    // mark travels through meta for the dashboard and does not page by itself.
    expect(failoverAlerts(s)).toEqual([]);
  });

  it("reads a record written by an older build (no fallback-health fields) as not erroring", async () => {
    const h = makeHarness();
    h.exMeta.set(
      `${RPC_FAILOVER_KEY_PREFIX}api`,
      JSON.stringify({
        mode: "primary",
        since: Date.now() - MIN,
        failoverCount: 0,
        lastFailoverAt: null,
        lastFailoverReason: null,
        lastRecoveryAt: null,
        updatedAt: Date.now(),
      }),
    );
    const s = await h.seam.buildSnapshot();
    expect(s.rpcFailover.roles.find((r) => r.role === "api")).toMatchObject({
      fallbackErroring: false,
      consecutiveFallbackFailures: 0,
      lastFallbackFailureAt: null,
      lastLagProbeAt: null,
      primaryHead: null,
      fallbackHead: null,
      lagTripsTotal: 0,
    });
    const rail = s.chain!.sources.roles.find((r) => r.role === "api");
    expect(rail).toMatchObject({ primaryHead: null, fallbackHead: null, headLagBlocks: null, probedAt: null });
    expect(failoverAlerts(s)).toEqual([]);
  });

  it("a lag trip's heads, sample time and trip count round-trip through the reporter to the Sources rail", async () => {
    const h = makeHarness();
    const client = new FailoverChainClient(
      new HeadEndpoint(1_000),
      new HeadEndpoint(50_000),
      { maxHeadLagBlocks: 1_000 },
      new NoopLogger(),
    );
    await client.start();
    expect(client.getStatus().mode).toBe("fallback");
    const reporter = new RpcFailoverReporter("explorer", () => client.getStatus(), metaOver(h.exMeta), new NoopLogger());
    await reporter.start();
    await reporter.stop();
    client.stop();

    const s = await h.seam.buildSnapshot();
    const explorer = s.rpcFailover.roles.find((r) => r.role === "explorer");
    expect(explorer).toMatchObject({
      mode: "fallback",
      stale: false,
      lastFailoverReason: "primary lagging 49000 blocks behind fallback",
      primaryHead: 1_000,
      fallbackHead: 50_000,
      lagTripsTotal: 1,
      failoverCount: 1,
    });
    expect(explorer?.lastLagProbeAt).toEqual(expect.any(Number));

    const rail = s.chain!.sources.roles.find((r) => r.role === "explorer");
    expect(rail).toMatchObject({
      state: "fallback",
      primaryHead: 1_000,
      fallbackHead: 50_000,
      headLagBlocks: 49_000,
      probedAt: explorer?.lastLagProbeAt,
    });
    expect(rail?.text).toContain("primary lagging 49000 blocks behind fallback");
    expect(rail?.text).toContain("· primary lagging 49,000");
    expect(s.rpcFailover.fallbackActive).toBe(true);
  });

  it("a primary momentarily ahead of the fallback reads as a lag of 0 on the rail", async () => {
    const h = makeHarness();
    h.exMeta.set(
      `${RPC_FAILOVER_KEY_PREFIX}explorer`,
      failoverRecord("fallback", T0 - MIN, { primaryHead: 76_900_010, fallbackHead: 76_900_004, lastLagProbeAt: T0 }),
    );
    const s = await h.seam.buildSnapshot();
    expect(s.chain!.sources.roles.find((r) => r.role === "explorer")).toMatchObject({
      primaryHead: 76_900_010,
      fallbackHead: 76_900_004,
      headLagBlocks: 0,
      probedAt: T0,
    });
  });
});
