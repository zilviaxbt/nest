import { describe, expect, it } from "vitest";

import type { IExplorerMeta } from "../database/repositories/explorer";
import type { IChainClient } from "../interfaces";
import { FailoverChainClient } from "../rpc/FailoverChainClient";
import { NoopLogger } from "../test/kit";
import type { AppConfig } from "../types";
import { MetricsService, RPC_FALLBACK_PERSIST_MS, rpcFailoverAlerts } from "./MetricsService";
import { alertFingerprint } from "./OpsNotifier";
import { RPC_FAILOVER_KEY_PREFIX, RpcFailoverReporter } from "./RpcFailoverReporter";
import type { RpcFailoverMetrics, RpcFailoverRoleStat } from "./types";

const NOW = 1_760_000_000_000;
const MIN = 60_000;

function role(
  name: string,
  mode: "primary" | "fallback",
  extra: Partial<RpcFailoverRoleStat> = {},
): RpcFailoverRoleStat {
  return {
    role: name,
    mode,
    since: NOW - MIN,
    failoverCount: mode === "fallback" ? 1 : 0,
    lastFailoverAt: mode === "fallback" ? NOW - MIN : null,
    lastFailoverReason: mode === "fallback" ? "getLogs: connect ETIMEDOUT" : null,
    lastRecoveryAt: null,
    updatedAt: NOW - 5_000,
    stale: false,
    fallbackErroring: false,
    consecutiveFallbackFailures: 0,
    lastFallbackFailureAt: null,
    ...extra,
  };
}

function failover(...roles: RpcFailoverRoleStat[]): RpcFailoverMetrics {
  return {
    configured: true,
    fallbackActive: roles.some((r) => r.mode === "fallback" && !r.stale),
    roles,
  };
}

describe("rpcFailoverAlerts — fallback mode persisting (owner ruling O6)", () => {
  it("pins the ruling's 15 minutes", () => {
    expect(RPC_FALLBACK_PERSIST_MS).toBe(15 * MIN);
  });

  it("a fresh trip stays a warn — degraded by redundancy, never paged", () => {
    const { alerts, penalty } = rpcFailoverAlerts(
      failover(role("indexer", "fallback", { since: NOW - (RPC_FALLBACK_PERSIST_MS - 1) })),
      NOW,
    );
    expect(alerts).toEqual([
      {
        level: "warn",
        component: "rpc",
        message: "RPC FALLBACK MODE — indexer serving from the secondary endpoint (primary unhealthy)",
      },
    ]);
    expect(penalty).toBe(25);
  });

  it("at 15 minutes the same condition is a critical, replacing the warn", () => {
    const { alerts } = rpcFailoverAlerts(
      failover(role("indexer", "fallback", { since: NOW - RPC_FALLBACK_PERSIST_MS })),
      NOW,
    );
    expect(alerts).toHaveLength(1);
    expect(alerts[0].level).toBe("critical");
    expect(alerts[0].component).toBe("rpc");
    expect(alerts[0].message).toMatch(/^RPC FALLBACK MODE PERSISTING — indexer serving from the secondary endpoint for 15m /);
  });

  it("names every role on the fallback and dates the critical from the longest trip", () => {
    const { alerts } = rpcFailoverAlerts(
      failover(
        role("indexer", "fallback", { since: NOW - 2 * 3_600_000 - 5 * MIN }),
        role("explorer", "fallback", { since: NOW - MIN }),
        role("api", "primary"),
      ),
      NOW,
    );
    expect(alerts.map((a) => a.level)).toEqual(["critical"]);
    expect(alerts[0].message).toContain("indexer, explorer serving from the secondary endpoint for 2h 5m");
  });

  it("ignores stale reports: a dead process's last word never pages", () => {
    const { alerts, penalty } = rpcFailoverAlerts(
      failover(
        role("explorer", "fallback", { since: NOW - 10 * 3_600_000, stale: true, fallbackErroring: true, consecutiveFallbackFailures: 40 }),
      ),
      NOW,
    );
    expect(alerts).toEqual([]);
    expect(penalty).toBe(0);
  });

  it("is silent with no fallback configured or every role on the primary", () => {
    expect(rpcFailoverAlerts({ configured: false, fallbackActive: false, roles: [] }, NOW).alerts).toEqual([]);
    expect(rpcFailoverAlerts(failover(role("indexer", "primary"), role("explorer", "primary")), NOW).alerts).toEqual([]);
  });

  it("keeps one fingerprint while the duration and roles move, so it pages once and clears once", () => {
    const at20 = rpcFailoverAlerts(failover(role("indexer", "fallback", { since: NOW - 20 * MIN })), NOW).alerts[0];
    const at3h = rpcFailoverAlerts(
      failover(role("indexer", "fallback", { since: NOW - 3 * 3_600_000 }), role("api", "fallback", { since: NOW - 16 * MIN })),
      NOW,
    ).alerts[0];
    expect(alertFingerprint(at20)).toBe(alertFingerprint(at3h));
    const warn = rpcFailoverAlerts(failover(role("indexer", "fallback", { since: NOW - MIN })), NOW).alerts[0];
    expect(alertFingerprint(warn)).not.toBe(alertFingerprint(at20));
  });
});

describe("rpcFailoverAlerts — fallback provider erroring (owner ruling O6)", () => {
  it("pages when the fallback fails behind a healthy primary: the safety net is gone", () => {
    const { alerts, penalty } = rpcFailoverAlerts(
      failover(role("indexer", "primary", { fallbackErroring: true, consecutiveFallbackFailures: 3, lastFallbackFailureAt: NOW - 1_000 })),
      NOW,
    );
    expect(alerts).toHaveLength(1);
    expect(alerts[0].level).toBe("critical");
    expect(alerts[0].message).toMatch(/^RPC FALLBACK PROVIDER ERRORING — indexer: 3 consecutive failed calls/);
    expect(alerts[0].message).toContain("so a failover would not hold");
    expect(penalty).toBe(25);
  });

  it("says so when the erroring fallback is the only endpoint serving, beside the mode alert", () => {
    const { alerts } = rpcFailoverAlerts(
      failover(role("explorer", "fallback", { since: NOW - MIN, fallbackErroring: true, consecutiveFallbackFailures: 12 })),
      NOW,
    );
    expect(alerts.map((a) => `${a.level}:${a.message.split(" — ")[0]}`)).toEqual([
      "warn:RPC FALLBACK MODE",
      "critical:RPC FALLBACK PROVIDER ERRORING",
    ]);
    expect(alerts[1].message).toContain("which is the only one serving");
  });

  it("a role reporting without the new fields (an older build) reads as not erroring", () => {
    expect(rpcFailoverAlerts(failover(role("explorer", "primary")), NOW).alerts).toEqual([]);
  });

  it("keeps one fingerprint while the failure count climbs", () => {
    const a = rpcFailoverAlerts(failover(role("indexer", "primary", { fallbackErroring: true, consecutiveFallbackFailures: 3 })), NOW).alerts[0];
    const b = rpcFailoverAlerts(failover(role("indexer", "primary", { fallbackErroring: true, consecutiveFallbackFailures: 1_204 })), NOW).alerts[0];
    expect(alertFingerprint(a)).toBe(alertFingerprint(b));
  });
});

// ------------------------------------------------- breaker → meta → health --

function memoryMeta(): IExplorerMeta & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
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

interface FailoverSeam {
  rpcFailover(): Promise<RpcFailoverMetrics>;
}

function metricsOver(meta: IExplorerMeta): FailoverSeam {
  const config = { rpcFallback: { url: "https://fallback.example.test/key" } } as unknown as AppConfig;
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
    config,
    new NoopLogger(),
    { meta } as never,
  );
  return svc as unknown as FailoverSeam;
}

describe("fallback health reaches the dashboard process through meta", () => {
  it("a dead fallback key behind a healthy-mode breaker becomes the critical on the indexer's snapshot", async () => {
    const meta = memoryMeta();
    const client = new FailoverChainClient(new DeadEndpoint(), new DeadEndpoint(), { failureThreshold: 1_000 }, new NoopLogger());
    for (let i = 0; i < 3; i++) await expect(client.getBlockNumber()).rejects.toThrow();
    const reporter = new RpcFailoverReporter("explorer", () => client.getStatus(), meta, new NoopLogger());
    await reporter.start();
    await reporter.stop();
    client.stop();

    const fo = await metricsOver(meta).rpcFailover();
    expect(fo.roles).toHaveLength(1);
    expect(fo.roles[0]).toMatchObject({ role: "explorer", mode: "primary", fallbackErroring: true, consecutiveFallbackFailures: 3 });
    expect(fo.roles[0].lastFallbackFailureAt).toEqual(expect.any(Number));
    const { alerts } = rpcFailoverAlerts(fo, Date.now());
    expect(alerts.map((a) => `${a.level}:${a.message.split(" — ")[0]}`)).toEqual(["critical:RPC FALLBACK PROVIDER ERRORING"]);
  });

  it("reads a record written by an older build (no fallback-health fields) as not erroring", async () => {
    const meta = memoryMeta();
    meta.store.set(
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
    const fo = await metricsOver(meta).rpcFailover();
    expect(fo.roles[0]).toMatchObject({ role: "api", fallbackErroring: false, consecutiveFallbackFailures: 0, lastFallbackFailureAt: null });
    expect(rpcFailoverAlerts(fo, Date.now()).alerts).toEqual([]);
  });
});
