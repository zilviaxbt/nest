import { describe, expect, it, vi } from "vitest";

import type { IChainClient } from "../interfaces";
import { NoopLogger } from "../test/kit";
import {
  BOOT_LAG_CHECK_MS,
  FailoverChainClient,
  LAG_TRIP_PROBES,
  type FailoverChainClientOptions,
  type RpcFailoverStatus,
} from "./FailoverChainClient";

/**
 * Scriptable fake endpoint. `healthy = false` makes every call reject the way
 * a real HttpChainClient does after its retry envelope: a plain Error whose
 * message carries no revert marker (i.e. a transport-level failure).
 * `hang = true` never answers at all (a socket that neither fails nor replies).
 */
class FakeEndpoint implements IChainClient {
  public healthy = true;
  public hang = false;
  public head = 1_000;
  public calls: string[] = [];
  /** When set, the next call() rejects with this error once, then clears. */
  public nextCallError: Error | undefined;

  private async answer<T>(op: string, value: T): Promise<T> {
    this.calls.push(op);
    if (this.hang) return new Promise<T>(() => {});
    if (op === "call" && this.nextCallError) {
      const err = this.nextCallError;
      this.nextCallError = undefined;
      throw err;
    }
    if (!this.healthy) throw new Error(`RPC "${op}" failed after 3 attempt(s): connect ECONNREFUSED`);
    return value;
  }

  getBlockNumber(): Promise<number> {
    return this.answer("getBlockNumber", this.head);
  }
  getLogs(): Promise<[]> {
    return this.answer("getLogs", []);
  }
  getBlockTimestamp(): Promise<number> {
    return this.answer("getBlockTimestamp", 1_700_000_000);
  }
  call(): Promise<string> {
    return this.answer("call", "0x");
  }
  getBalance(): Promise<bigint> {
    return this.answer("getBalance", 0n);
  }
  getNetwork(): Promise<{ chainId: number; name: string }> {
    return this.answer("getNetwork", { chainId: 4663, name: "robinhood" });
  }
}

function makeClient(options: FailoverChainClientOptions = {}) {
  const primary = new FakeEndpoint();
  const fallback = new FakeEndpoint();
  const client = new FailoverChainClient(
    primary,
    fallback,
    { failureThreshold: 3, recoveryProbes: 2, maxHeadLagBlocks: 0, ...options },
    new NoopLogger(),
  );
  return { primary, fallback, client };
}

describe("FailoverChainClient routing", () => {
  it("serves from the primary and never touches the fallback while healthy", async () => {
    const { primary, fallback, client } = makeClient();
    expect(await client.getBlockNumber()).toBe(primary.head);
    expect(await client.getBalance("0xabc")).toBe(0n);
    expect(fallback.calls).toHaveLength(0);
    expect(client.getStatus().mode).toBe("primary");
  });

  it("serves a failing call from the fallback without flipping below the threshold", async () => {
    const { primary, fallback, client } = makeClient();
    primary.healthy = false;
    fallback.head = 2_000;

    expect(await client.getBlockNumber()).toBe(2_000);
    expect(fallback.calls).toEqual(["getBlockNumber"]);
    const status = client.getStatus();
    expect(status.mode).toBe("primary");
    expect(status.consecutivePrimaryFailures).toBe(1);
  });

  it("a primary success resets the consecutive-failure count", async () => {
    const { primary, client } = makeClient();
    primary.healthy = false;
    await client.getBlockNumber();
    await client.getBlockNumber();
    expect(client.getStatus().consecutivePrimaryFailures).toBe(2);

    primary.healthy = true;
    await client.getBlockNumber();
    expect(client.getStatus().consecutivePrimaryFailures).toBe(0);
    expect(client.getStatus().mode).toBe("primary");
  });

  it("trips into fallback mode after the failure threshold and stops consulting the primary", async () => {
    const transitions: RpcFailoverStatus[] = [];
    const { primary, fallback, client } = makeClient({ onModeChange: (s) => transitions.push(s) });
    primary.healthy = false;

    await client.getBlockNumber();
    await client.getLogs({ fromBlock: 1, toBlock: 2 });
    await client.getBalance("0xabc");

    const status = client.getStatus();
    expect(status.mode).toBe("fallback");
    expect(status.failoverCount).toBe(1);
    expect(status.lastFailoverReason).toContain("getBalance");
    expect(transitions.map((t) => t.mode)).toEqual(["fallback"]);

    const primaryCallsBefore = primary.calls.length;
    await client.getBlockNumber();
    expect(primary.calls.length).toBe(primaryCallsBefore);
    expect(fallback.calls.at(-1)).toBe("getBlockNumber");

    client.stop();
  });

  it("rethrows deterministic reverts without burning a fallback request or counting ill-health", async () => {
    const { primary, fallback, client } = makeClient();
    primary.nextCallError = new Error('RPC "call" failed after 1 attempt(s): execution reverted');

    await expect(client.call("0xdead", "0x01")).rejects.toThrow(/execution reverted/);
    expect(fallback.calls).toHaveLength(0);
    expect(client.getStatus().consecutivePrimaryFailures).toBe(0);
  });

  it("propagates the error when both endpoints are down", async () => {
    const { primary, fallback, client } = makeClient();
    primary.healthy = false;
    fallback.healthy = false;
    await expect(client.getBlockNumber()).rejects.toThrow(/ECONNREFUSED/);
  });
});

describe("FailoverChainClient node sync probe", () => {
  it("does not expose getSyncStatus even when both endpoints implement it", () => {
    // In fallback mode a forwarded eth_syncing would describe the hosted
    // provider, not the node; the node probe must hold the primary directly.
    const primary = Object.assign(new FakeEndpoint(), {
      getSyncStatus: async () => false as const,
    });
    const fallback = Object.assign(new FakeEndpoint(), {
      getSyncStatus: async () => false as const,
    });
    const client: IChainClient = new FailoverChainClient(primary, fallback, {}, new NoopLogger());
    expect(client.getSyncStatus).toBeUndefined();
    expect("getSyncStatus" in client).toBe(false);
  });
});

describe("FailoverChainClient recovery", () => {
  /** Drive the client into fallback mode with three failed calls. */
  async function trip(primary: FakeEndpoint, client: FailoverChainClient): Promise<void> {
    primary.healthy = false;
    await client.getBlockNumber();
    await client.getBlockNumber();
    await client.getBlockNumber();
    expect(client.getStatus().mode).toBe("fallback");
  }

  it("returns to primary after enough consecutive healthy probes", async () => {
    const transitions: string[] = [];
    const { primary, client } = makeClient({ onModeChange: (s) => transitions.push(s.mode) });
    await trip(primary, client);

    primary.healthy = true;
    await client.probePrimary();
    expect(client.getStatus().mode).toBe("fallback"); // 1 of 2 probes
    await client.probePrimary();

    const status = client.getStatus();
    expect(status.mode).toBe("primary");
    expect(status.lastRecoveryAt).toBeDefined();
    expect(transitions).toEqual(["fallback", "primary"]);
    client.stop();
  });

  it("a failed probe resets recovery progress", async () => {
    const { primary, client } = makeClient();
    await trip(primary, client);

    primary.healthy = true;
    await client.probePrimary();
    primary.healthy = false;
    await client.probePrimary(); // resets the streak
    primary.healthy = true;
    await client.probePrimary();
    expect(client.getStatus().mode).toBe("fallback"); // streak is 1, needs 2
    await client.probePrimary();
    expect(client.getStatus().mode).toBe("primary");
    client.stop();
  });

  it("a reachable-but-lagging primary does not win traffic back", async () => {
    const { primary, fallback, client } = makeClient({ maxHeadLagBlocks: 100 });
    await trip(primary, client);

    primary.healthy = true;
    primary.head = 1_000;
    fallback.head = 5_000; // primary is 4000 blocks behind — stalled sync
    await client.probePrimary();
    await client.probePrimary();
    expect(client.getStatus().mode).toBe("fallback");

    primary.head = 4_950; // within tolerance again
    await client.probePrimary();
    await client.probePrimary();
    expect(client.getStatus().mode).toBe("primary");
    client.stop();
  });

  it("judges the primary on reachability alone when the fallback head is unavailable", async () => {
    const { primary, fallback, client } = makeClient({ maxHeadLagBlocks: 100 });
    await trip(primary, client);

    primary.healthy = true;
    fallback.healthy = false; // fallback can't even answer getBlockNumber
    await client.probePrimary();
    await client.probePrimary();
    expect(client.getStatus().mode).toBe("primary");
    client.stop();
  });

  it("after recovery, fresh primary failures can trip the breaker again", async () => {
    const { primary, client } = makeClient();
    await trip(primary, client);

    primary.healthy = true;
    await client.probePrimary();
    await client.probePrimary();
    expect(client.getStatus().mode).toBe("primary");

    await trip(primary, client);
    expect(client.getStatus().failoverCount).toBe(2);
    client.stop();
  });
});

describe("FailoverChainClient fallback health (owner ruling O6)", () => {
  /** A breaker that never trips, so the primary-mode path stays under test. */
  const primaryOnly = { failureThreshold: 1_000 };

  async function failBoth(client: FailoverChainClient, n: number): Promise<void> {
    for (let i = 0; i < n; i++) {
      await expect(client.getBlockNumber()).rejects.toThrow(/ECONNREFUSED/);
    }
  }

  it("marks the fallback erroring after the threshold of consecutive failed calls in primary mode", async () => {
    const { primary, fallback, client } = makeClient(primaryOnly);
    primary.healthy = false;
    fallback.healthy = false;

    await failBoth(client, 2);
    expect(client.getStatus()).toMatchObject({ consecutiveFallbackFailures: 2, fallbackErroring: false });
    await failBoth(client, 1);
    const status = client.getStatus();
    expect(status.mode).toBe("primary");
    expect(status.consecutiveFallbackFailures).toBe(3);
    expect(status.fallbackErroring).toBe(true);
    expect(status.lastFallbackFailureAt).toBeDefined();
    client.stop();
  });

  it("is never erroring while the fallback is unused or answering", async () => {
    const { primary, client } = makeClient(primaryOnly);
    await client.getBlockNumber();
    expect(client.getStatus()).toMatchObject({ consecutiveFallbackFailures: 0, fallbackErroring: false });
    primary.healthy = false;
    await client.getBlockNumber(); // served by the healthy fallback
    const status = client.getStatus();
    expect(status.fallbackErroring).toBe(false);
    expect(status.lastFallbackSuccessAt).toBeDefined();
    client.stop();
  });

  it("one fallback answer resets the streak, and a revert counts as an answer", async () => {
    const { primary, fallback, client } = makeClient(primaryOnly);
    primary.healthy = false;
    fallback.healthy = false;
    await failBoth(client, 2);

    fallback.healthy = true;
    fallback.nextCallError = new Error('RPC "call" failed after 1 attempt(s): execution reverted');
    await expect(client.call("0xdead", "0x01")).rejects.toThrow(/execution reverted/);
    expect(client.getStatus()).toMatchObject({ consecutiveFallbackFailures: 0, fallbackErroring: false });
    client.stop();
  });

  it("honours a custom fallbackFailureThreshold", async () => {
    const { primary, fallback, client } = makeClient({ ...primaryOnly, fallbackFailureThreshold: 1 });
    primary.healthy = false;
    fallback.healthy = false;
    await failBoth(client, 1);
    expect(client.getStatus().fallbackErroring).toBe(true);
    client.stop();
  });

  it("counts failures while the fallback carries all traffic, and clears on its next answer", async () => {
    const { primary, fallback, client } = makeClient();
    primary.healthy = false;
    await client.getBlockNumber();
    await client.getBlockNumber();
    await client.getBlockNumber();
    expect(client.getStatus().mode).toBe("fallback");

    fallback.healthy = false;
    await failBoth(client, 3);
    expect(client.getStatus()).toMatchObject({ mode: "fallback", fallbackErroring: true });

    fallback.healthy = true;
    await client.getBlockNumber();
    expect(client.getStatus()).toMatchObject({ mode: "fallback", fallbackErroring: false });
    client.stop();
  });

  it("re-probes an erroring fallback in primary mode so the mark clears once it answers", async () => {
    const { primary, fallback, client } = makeClient(primaryOnly);
    primary.healthy = false;
    fallback.healthy = false;
    await failBoth(client, 3);
    primary.healthy = true; // real traffic stops reaching the fallback

    const before = fallback.calls.length;
    await client.probeFallback();
    expect(fallback.calls.length).toBe(before + 1);
    expect(client.getStatus()).toMatchObject({ consecutiveFallbackFailures: 4, fallbackErroring: true });

    fallback.healthy = true;
    await client.probeFallback();
    expect(client.getStatus()).toMatchObject({ consecutiveFallbackFailures: 0, fallbackErroring: false });

    // Not erroring any more: the probe is a no-op and spends no request.
    const after = fallback.calls.length;
    await client.probeFallback();
    expect(fallback.calls.length).toBe(after);
    client.stop();
  });

  it("arms the fallback probe on the interval only while erroring, and stop() disarms it", async () => {
    vi.useFakeTimers();
    try {
      const { primary, fallback, client } = makeClient({ ...primaryOnly, probeIntervalMs: 5_000 });
      await vi.advanceTimersByTimeAsync(20_000);
      expect(fallback.calls).toHaveLength(0); // healthy fallback: never probed

      primary.healthy = false;
      fallback.healthy = false;
      await failBoth(client, 3);
      primary.healthy = true;
      const marked = fallback.calls.length;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(fallback.calls.length).toBe(marked + 2);

      fallback.healthy = true;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(client.getStatus().fallbackErroring).toBe(false);
      const cleared = fallback.calls.length;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(fallback.calls.length).toBe(cleared); // disarmed once it answered

      primary.healthy = false;
      fallback.healthy = false;
      await failBoth(client, 3);
      client.stop();
      const stopped = fallback.calls.length;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(fallback.calls.length).toBe(stopped);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a primary recovery while the fallback is erroring keeps re-probing the fallback", async () => {
    const { primary, fallback, client } = makeClient();
    primary.healthy = false;
    await client.getBlockNumber();
    await client.getBlockNumber();
    await client.getBlockNumber();
    fallback.healthy = false;
    await failBoth(client, 3);
    expect(client.getStatus()).toMatchObject({ mode: "fallback", fallbackErroring: true });

    primary.healthy = true;
    await client.probePrimary();
    await client.probePrimary();
    expect(client.getStatus()).toMatchObject({ mode: "primary", fallbackErroring: true });

    fallback.healthy = true;
    await client.probeFallback();
    expect(client.getStatus().fallbackErroring).toBe(false);
    client.stop();
  });
});

describe("FailoverChainClient stale primary (lag trip in primary mode)", () => {
  /** Lag tolerance of 1,000 blocks; the error breaker is kept out of the way. */
  const lagOptions: FailoverChainClientOptions = { maxHeadLagBlocks: 1_000, failureThreshold: 1_000 };
  const LAGGING_REASON = /^primary lagging \d+ blocks behind fallback$/;

  async function probeLagTimes(client: FailoverChainClient, n: number): Promise<void> {
    for (let i = 0; i < n; i++) await client.probeLag();
  }

  it("pins three agreeing probes and a five-second boot bound", () => {
    expect(LAG_TRIP_PROBES).toBe(3);
    expect(BOOT_LAG_CHECK_MS).toBe(5_000);
  });

  describe("boot check", () => {
    it("starts in fallback mode when the primary is 5,000 blocks behind the fallback", async () => {
      const transitions: RpcFailoverStatus[] = [];
      const { primary, fallback, client } = makeClient({ ...lagOptions, onModeChange: (s) => transitions.push(s) });
      primary.head = 1_000;
      fallback.head = 6_000;

      await client.start();

      const status = client.getStatus();
      expect(status).toMatchObject({
        mode: "fallback",
        failoverCount: 1,
        lagTripsTotal: 1,
        lastFailoverReason: "primary lagging 5000 blocks behind fallback",
        primaryHead: 1_000,
        fallbackHead: 6_000,
      });
      expect(status.lastFailoverAt).toBeDefined();
      expect(status.lastLagProbeAt).toBeDefined();
      expect(transitions.map((t) => t.mode)).toEqual(["fallback"]);
      // One eth_blockNumber each, and the fallback now serves traffic.
      expect(primary.calls).toEqual(["getBlockNumber"]);
      expect(fallback.calls).toEqual(["getBlockNumber"]);
      await client.getLogs({ fromBlock: 1, toBlock: 2 });
      expect(primary.calls).toHaveLength(1);
      expect(fallback.calls.at(-1)).toBe("getLogs");
      client.stop();
    });

    it("stays on the primary when it is within the tolerance", async () => {
      const { primary, fallback, client } = makeClient(lagOptions);
      primary.head = 5_000;
      fallback.head = 6_000; // exactly the tolerance: not beyond it
      await client.start();
      expect(client.getStatus()).toMatchObject({
        mode: "primary",
        failoverCount: 0,
        lagTripsTotal: 0,
        primaryHead: 5_000,
        fallbackHead: 6_000,
      });
      client.stop();
    });

    it("stays on the primary when either head read fails", async () => {
      const a = makeClient(lagOptions);
      a.primary.healthy = false;
      a.fallback.head = 50_000;
      await a.client.start();
      expect(a.client.getStatus()).toMatchObject({ mode: "primary", lagTripsTotal: 0, primaryHead: undefined });
      a.client.stop();

      const b = makeClient(lagOptions);
      b.fallback.healthy = false;
      b.fallback.head = 50_000;
      await b.client.start();
      expect(b.client.getStatus()).toMatchObject({ mode: "primary", lagTripsTotal: 0, fallbackHead: undefined });
      b.client.stop();
    });

    it("gives up after the bound and starts on the primary when a head read hangs", async () => {
      vi.useFakeTimers();
      try {
        const { primary, fallback, client } = makeClient(lagOptions);
        primary.hang = true;
        fallback.head = 50_000;
        let started = false;
        const starting = client.start().then(() => {
          started = true;
        });
        await vi.advanceTimersByTimeAsync(BOOT_LAG_CHECK_MS - 1);
        expect(started).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        await starting;
        expect(client.getStatus()).toMatchObject({ mode: "primary", lagTripsTotal: 0 });
        client.stop();
      } finally {
        vi.useRealTimers();
      }
    });

    it("is a no-op when the breaker already tripped on errors before start()", async () => {
      const { primary, fallback, client } = makeClient({ maxHeadLagBlocks: 1_000, failureThreshold: 1 });
      primary.healthy = false;
      await client.getBlockNumber();
      expect(client.getStatus().mode).toBe("fallback");
      primary.healthy = true;
      fallback.head = 50_000;
      const calls = primary.calls.length + fallback.calls.length;
      await client.start();
      expect(primary.calls.length + fallback.calls.length).toBe(calls);
      expect(client.getStatus()).toMatchObject({ mode: "fallback", failoverCount: 1, lagTripsTotal: 0 });
      client.stop();
    });
  });

  describe("periodic probe", () => {
    it("two lagging probes and one healthy one stay on the primary; three in a row trip", async () => {
      const transitions: RpcFailoverStatus[] = [];
      const { primary, fallback, client } = makeClient({ ...lagOptions, onModeChange: (s) => transitions.push(s) });
      primary.head = 1_000;
      fallback.head = 10_000;

      await probeLagTimes(client, 2);
      expect(client.getStatus().mode).toBe("primary");
      fallback.head = 1_500; // the fallback was momentarily ahead; one sane probe forgets the streak
      await client.probeLag();
      expect(client.getStatus().mode).toBe("primary");
      fallback.head = 10_000;
      await probeLagTimes(client, 2);
      expect(client.getStatus().mode).toBe("primary");
      expect(transitions).toEqual([]);

      await client.probeLag();
      const status = client.getStatus();
      expect(status.mode).toBe("fallback");
      expect(status.lastFailoverReason).toBe("primary lagging 9000 blocks behind fallback");
      expect(status.lastFailoverReason).toMatch(LAGGING_REASON);
      expect(status).toMatchObject({ failoverCount: 1, lagTripsTotal: 1, primaryHead: 1_000, fallbackHead: 10_000 });
      expect(transitions.map((t) => t.mode)).toEqual(["fallback"]);

      // Same transition as an error trip: the primary is no longer consulted.
      const primaryCalls = primary.calls.length;
      await client.getBalance("0xabc");
      expect(primary.calls.length).toBe(primaryCalls);
      expect(fallback.calls.at(-1)).toBe("getBalance");
      client.stop();
    });

    it("never trips while the fallback head read fails, and those reads count toward the erroring mark", async () => {
      const { primary, fallback, client } = makeClient(lagOptions);
      primary.head = 1_000;
      fallback.head = 50_000;
      fallback.healthy = false;
      await probeLagTimes(client, 5);
      const status = client.getStatus();
      expect(status.mode).toBe("primary");
      expect(status.lagTripsTotal).toBe(0);
      expect(status.primaryHead).toBeUndefined();
      expect(status.fallbackErroring).toBe(true);
      client.stop();
    });

    it("never trips towards an erroring fallback, and reads nothing while the mark stands", async () => {
      const { primary, fallback, client } = makeClient(lagOptions);
      primary.healthy = false;
      fallback.healthy = false;
      for (let i = 0; i < 3; i++) await expect(client.getBlockNumber()).rejects.toThrow(/ECONNREFUSED/);
      expect(client.getStatus()).toMatchObject({ mode: "primary", fallbackErroring: true });

      primary.healthy = true;
      fallback.healthy = true;
      primary.head = 1_000;
      fallback.head = 50_000;
      const before = { primary: primary.calls.length, fallback: fallback.calls.length };
      await probeLagTimes(client, 5);
      expect(client.getStatus()).toMatchObject({ mode: "primary", lagTripsTotal: 0 });
      expect(primary.calls.length).toBe(before.primary);
      expect(fallback.calls.length).toBe(before.fallback);

      // Once the fallback answers again the lag probe is back in force.
      await client.probeFallback();
      expect(client.getStatus().fallbackErroring).toBe(false);
      await probeLagTimes(client, LAG_TRIP_PROBES);
      expect(client.getStatus()).toMatchObject({ mode: "fallback", lagTripsTotal: 1 });
      client.stop();
    });

    it("runs no probe and reads nothing when no fallback is configured", async () => {
      vi.useFakeTimers();
      try {
        const primary = new FakeEndpoint();
        const client = new FailoverChainClient(
          primary,
          undefined,
          { maxHeadLagBlocks: 1_000, probeIntervalMs: 5_000 },
          new NoopLogger(),
        );
        await client.start();
        await client.probeLag();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(primary.calls).toEqual([]);
        expect(client.getStatus()).toMatchObject({ fallbackConfigured: false, mode: "primary", lagTripsTotal: 0 });

        // A pass-through: a primary failure is the caller's, not the breaker's.
        expect(await client.getBlockNumber()).toBe(primary.head);
        primary.healthy = false;
        await expect(client.getBlockNumber()).rejects.toThrow(/ECONNREFUSED/);
        expect(client.getStatus()).toMatchObject({ mode: "primary", consecutivePrimaryFailures: 0 });
        client.stop();
      } finally {
        vi.useRealTimers();
      }
    });

    it("never trips with maxHeadLagBlocks 0, and arms no probe", async () => {
      vi.useFakeTimers();
      try {
        const { primary, fallback, client } = makeClient({ maxHeadLagBlocks: 0, probeIntervalMs: 5_000 });
        primary.head = 1_000;
        fallback.head = 1_000_000;
        await client.start();
        await probeLagTimes(client, 5);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(primary.calls).toEqual([]);
        expect(fallback.calls).toEqual([]);
        expect(client.getStatus()).toMatchObject({ mode: "primary", lagTripsTotal: 0 });
        client.stop();
      } finally {
        vi.useRealTimers();
      }
    });

    it("recovers to the primary once it catches up, and the lag probe is armed again afterwards", async () => {
      vi.useFakeTimers();
      try {
        const transitions: string[] = [];
        const { primary, fallback, client } = makeClient({
          ...lagOptions,
          probeIntervalMs: 5_000,
          recoveryProbes: 2,
          onModeChange: (s) => transitions.push(s.mode),
        });
        primary.head = 9_900;
        fallback.head = 10_000;
        await client.start();
        expect(client.getStatus().mode).toBe("primary");

        fallback.head = 20_000; // the node stalls at 9,900 while the chain moves on
        await vi.advanceTimersByTimeAsync(2 * 5_000);
        expect(client.getStatus().mode).toBe("primary");
        await vi.advanceTimersByTimeAsync(5_000);
        expect(client.getStatus()).toMatchObject({ mode: "fallback", lagTripsTotal: 1 });
        expect(client.getStatus().lastFailoverReason).toBe("primary lagging 10100 blocks behind fallback");

        // Lagging primary does not win traffic back (the unchanged recovery path).
        await vi.advanceTimersByTimeAsync(3 * 5_000);
        expect(client.getStatus().mode).toBe("fallback");

        primary.head = 19_800; // caught up to within the tolerance
        await vi.advanceTimersByTimeAsync(2 * 5_000);
        const recovered = client.getStatus();
        expect(recovered.mode).toBe("primary");
        expect(recovered.lastRecoveryAt).toBeDefined();
        expect(recovered).toMatchObject({ primaryHead: 19_800, fallbackHead: 20_000 });
        expect(transitions).toEqual(["fallback", "primary"]);

        // The stall repeats: the re-armed lag probe trips again.
        fallback.head = 40_000;
        await vi.advanceTimersByTimeAsync(3 * 5_000);
        expect(client.getStatus()).toMatchObject({ mode: "fallback", lagTripsTotal: 2, failoverCount: 2 });
        expect(transitions).toEqual(["fallback", "primary", "fallback"]);
        client.stop();
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps one probe in flight at a time", async () => {
      const { primary, fallback, client } = makeClient(lagOptions);
      primary.hang = true;
      fallback.head = 50_000;
      void client.probeLag();
      void client.probeLag();
      void client.probeLag();
      await Promise.resolve();
      expect(primary.calls).toHaveLength(1);
      expect(fallback.calls).toHaveLength(1);
      client.stop();
    });

    it("unrefs its timer and stop() clears it", async () => {
      const handle = { unref: vi.fn(), ref: vi.fn() } as unknown as NodeJS.Timeout;
      const setIntervalSpy = vi.spyOn(globalThis, "setInterval").mockReturnValue(handle);
      const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval").mockImplementation(() => {});
      try {
        const { primary, fallback, client } = makeClient({ ...lagOptions, probeIntervalMs: 5_000 });
        await client.start();
        expect(setIntervalSpy).toHaveBeenCalledTimes(1);
        expect(setIntervalSpy.mock.calls[0][1]).toBe(5_000);
        expect(handle.unref).toHaveBeenCalledTimes(1);

        client.stop();
        expect(clearIntervalSpy).toHaveBeenCalledWith(handle);

        // Stopped: no further reads, no late trip.
        primary.head = 1_000;
        fallback.head = 50_000;
        const calls = primary.calls.length + fallback.calls.length;
        await client.probeLag();
        expect(primary.calls.length + fallback.calls.length).toBe(calls);
        expect(client.getStatus().mode).toBe("primary");
      } finally {
        setIntervalSpy.mockRestore();
        clearIntervalSpy.mockRestore();
      }
    });
  });
});
