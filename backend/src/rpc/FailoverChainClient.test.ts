import { describe, expect, it, vi } from "vitest";

import type { IChainClient, ILogger, LogMeta } from "../interfaces";
import { NoopLogger } from "../test/kit";
import {
  BOOT_LAG_CHECK_MS,
  BeyondHeadError,
  CHAIN_CHECK_TIMEOUT_MS,
  DEFAULT_LAG_TRIP_PROBES,
  DEFAULT_RECOVERY_MAX_HEAD_LAG_BLOCKS,
  FailoverChainClient,
  type FailoverChainClientOptions,
  type RpcFailoverStatus,
} from "./FailoverChainClient";

/**
 * Scriptable fake endpoint. `healthy = false` makes every call reject the way
 * a real HttpChainClient does after its retry envelope: a plain Error whose
 * message carries no revert marker (i.e. a transport-level failure).
 * `hang = true` never answers at all (a socket that neither fails nor replies).
 * eth_chainId reads are counted in `chainIdReads`, apart from `calls`, so the
 * routing assertions stay about traffic.
 */
class FakeEndpoint implements IChainClient {
  public healthy = true;
  public hang = false;
  public head = 1_000;
  public calls: string[] = [];
  /** When set, the next call() rejects with this error once, then clears. */
  public nextCallError: Error | undefined;
  /** What eth_chainId answers; undefined makes the read fail. */
  public chainId: number | undefined = 4663;
  public chainIdReads = 0;
  /** When set, eth_chainId waits for this before answering. */
  public chainIdGate: Promise<void> | undefined;
  /** When set, getLogs waits for this before answering (a request in flight). */
  public logsGate: Promise<void> | undefined;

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
  async getLogs(): Promise<[]> {
    if (this.logsGate) await this.logsGate;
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
  async getChainId(): Promise<number> {
    this.chainIdReads++;
    if (this.chainIdGate) await this.chainIdGate;
    if (!this.healthy || this.chainId === undefined) {
      throw new Error('RPC "getChainId" failed after 2 attempt(s): connect ECONNREFUSED');
    }
    return this.chainId;
  }
}

/** Collects every line, for the "each transition is logged once" assertions. */
class RecordingLogger implements ILogger {
  public readonly level = "debug" as const;
  constructor(public readonly lines: Array<{ level: string; message: string; meta?: LogMeta }> = []) {}
  debug(message: string, meta?: LogMeta): void {
    this.lines.push({ level: "debug", message, meta });
  }
  info(message: string, meta?: LogMeta): void {
    this.lines.push({ level: "info", message, meta });
  }
  warn(message: string, meta?: LogMeta): void {
    this.lines.push({ level: "warn", message, meta });
  }
  error(message: string, meta?: LogMeta): void {
    this.lines.push({ level: "error", message, meta });
  }
  child(): ILogger {
    return new RecordingLogger(this.lines);
  }
  count(level: string, prefix: string): number {
    return this.lines.filter((l) => l.level === level && l.message.startsWith(prefix)).length;
  }
  aboveDebug(): string[] {
    return this.lines.filter((l) => l.level !== "debug").map((l) => l.message);
  }
}

/**
 * Production shape: CHAIN_ID is configured (4663), so the same-chain check
 * reads only the fallback's eth_chainId.
 */
function makeClient(options: FailoverChainClientOptions = {}, logger: ILogger = new NoopLogger()) {
  const primary = new FakeEndpoint();
  const fallback = new FakeEndpoint();
  const client = new FailoverChainClient(
    primary,
    fallback,
    { failureThreshold: 3, recoveryProbes: 2, maxHeadLagBlocks: 0, expectedChainId: 4663, ...options },
    logger,
  );
  return { primary, fallback, client };
}

/** Let every queued promise callback run (real timers only). */
function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

describe("FailoverChainClient routing", () => {
  it("serves from the primary and never touches the fallback while healthy", async () => {
    const { primary, fallback, client } = makeClient();
    expect(await client.getBlockNumber()).toBe(primary.head);
    expect(await client.getBalance("0xabc")).toBe(0n);
    expect(fallback.calls).toHaveLength(0);
    expect(fallback.chainIdReads).toBe(0);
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
    expect(status.fallbackChainCheck).toBe("verified");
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
    expect(fallback.chainIdReads).toBe(0);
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
  it("exposes neither getSyncStatus nor getChainId even when both endpoints implement them", () => {
    // In fallback mode a forwarded eth_syncing / eth_chainId would describe the
    // hosted provider, not the node; the node probe must hold the primary directly.
    const primary = Object.assign(new FakeEndpoint(), {
      getSyncStatus: async () => false as const,
    });
    const fallback = Object.assign(new FakeEndpoint(), {
      getSyncStatus: async () => false as const,
    });
    const client: IChainClient = new FailoverChainClient(primary, fallback, {}, new NoopLogger());
    expect(client.getSyncStatus).toBeUndefined();
    expect("getSyncStatus" in client).toBe(false);
    expect(client.getChainId).toBeUndefined();
    expect("getChainId" in client).toBe(false);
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

  it("judges the primary on reachability alone once the fallback is failing its own calls", async () => {
    const { primary, fallback, client } = makeClient({ maxHeadLagBlocks: 100 });
    await trip(primary, client);

    // The fallback dies: its own traffic fails until it is marked erroring.
    fallback.healthy = false;
    for (let i = 0; i < 3; i++) await expect(client.getBlockNumber()).rejects.toThrow(/ECONNREFUSED/);
    expect(client.getStatus().fallbackErroring).toBe(true);

    primary.healthy = true; // and the fallback can't even answer getBlockNumber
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
  /** Trip bound 1,000 (recovery bound: the default 100); the error breaker is kept out of the way. */
  const lagOptions: FailoverChainClientOptions = { maxHeadLagBlocks: 1_000, failureThreshold: 1_000 };
  const LAGGING_REASON = /^primary lagging \d+ blocks behind fallback$/;

  async function probeLagTimes(client: FailoverChainClient, n: number): Promise<void> {
    for (let i = 0; i < n; i++) await client.probeLag();
  }

  it("pins the defaults: three agreeing probes, a recovery bound of 100, five-second bounds", () => {
    expect(DEFAULT_LAG_TRIP_PROBES).toBe(3);
    expect(DEFAULT_RECOVERY_MAX_HEAD_LAG_BLOCKS).toBe(100);
    expect(BOOT_LAG_CHECK_MS).toBe(5_000);
    expect(CHAIN_CHECK_TIMEOUT_MS).toBe(5_000);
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
        fallbackChainCheck: "verified",
      });
      expect(status.lastFailoverAt).toBeDefined();
      expect(status.lastLagProbeAt).toBeDefined();
      expect(transitions.map((t) => t.mode)).toEqual(["fallback"]);
      // One eth_blockNumber each (and one eth_chainId), and the fallback now serves traffic.
      expect(primary.calls).toEqual(["getBlockNumber"]);
      expect(fallback.calls).toEqual(["getBlockNumber"]);
      expect(fallback.chainIdReads).toBe(1);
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
      const chainIdReads = fallback.chainIdReads;
      await client.start();
      expect(primary.calls.length + fallback.calls.length).toBe(calls);
      expect(fallback.chainIdReads).toBe(chainIdReads);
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

    it("honours a configured number of trip probes", async () => {
      const { primary, fallback, client } = makeClient({ ...lagOptions, lagTripProbes: 5 });
      primary.head = 1_000;
      fallback.head = 10_000;
      await probeLagTimes(client, 4);
      expect(client.getStatus().mode).toBe("primary");
      await client.probeLag();
      expect(client.getStatus()).toMatchObject({ mode: "fallback", lagTripsTotal: 1 });
      client.stop();
    });

    it("a probe that cannot read both heads neither extends nor resets the streak", async () => {
      const { primary, fallback, client } = makeClient(lagOptions);
      primary.head = 1_000;
      fallback.head = 10_000;
      await probeLagTimes(client, 2);

      primary.healthy = false; // a half pair is not a sample
      await client.probeLag();
      primary.healthy = true;
      fallback.healthy = false; // nor is the other half (one failure: not erroring)
      await client.probeLag();
      fallback.healthy = true;
      expect(client.getStatus()).toMatchObject({ mode: "primary", fallbackErroring: false });

      await client.probeLag(); // the third lagging sample
      expect(client.getStatus()).toMatchObject({ mode: "fallback", lagTripsTotal: 1 });
      client.stop();
    });

    it("never trips while the fallback head read fails, and those reads count toward the erroring mark", async () => {
      const { primary, fallback, client } = makeClient(lagOptions);
      await client.probeLag(); // verified, one sane sample
      primary.head = 1_000;
      fallback.head = 50_000;
      fallback.healthy = false;
      await probeLagTimes(client, 5);
      const status = client.getStatus();
      expect(status.mode).toBe("primary");
      expect(status.lagTripsTotal).toBe(0);
      expect(status.fallbackHead).toBe(1_000); // still the sane sample: no new pair was read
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
      const before = { primary: primary.calls.length, fallback: fallback.calls.length, ids: fallback.chainIdReads };
      await probeLagTimes(client, 5);
      expect(client.getStatus()).toMatchObject({ mode: "primary", lagTripsTotal: 0 });
      expect(primary.calls.length).toBe(before.primary);
      expect(fallback.calls.length).toBe(before.fallback);
      expect(fallback.chainIdReads).toBe(before.ids);

      // Once the fallback answers again the lag probe is back in force.
      await client.probeFallback();
      expect(client.getStatus().fallbackErroring).toBe(false);
      await probeLagTimes(client, DEFAULT_LAG_TRIP_PROBES);
      expect(client.getStatus()).toMatchObject({ mode: "fallback", lagTripsTotal: 1 });
      client.stop();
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

    it("keeps one probe in flight at a time", async () => {
      const { primary, fallback, client } = makeClient(lagOptions);
      primary.hang = true;
      fallback.head = 50_000;
      void client.probeLag();
      void client.probeLag();
      void client.probeLag();
      await flush();
      expect(primary.calls).toHaveLength(1);
      expect(fallback.calls).toHaveLength(1);
      expect(fallback.chainIdReads).toBe(1);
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

describe("FailoverChainClient hysteresis (trip beyond 1,000 behind, recover within 100)", () => {
  const options: FailoverChainClientOptions = { maxHeadLagBlocks: 1_000, failureThreshold: 1_000, recoveryProbes: 3 };

  async function lagTrip(primary: FakeEndpoint, fallback: FakeEndpoint, client: FailoverChainClient): Promise<void> {
    primary.head = 1_000;
    fallback.head = 10_000;
    for (let i = 0; i < DEFAULT_LAG_TRIP_PROBES; i++) await client.probeLag();
    expect(client.getStatus()).toMatchObject({ mode: "fallback", lagTripsTotal: 1 });
  }

  async function probeTimes(client: FailoverChainClient, n: number): Promise<void> {
    for (let i = 0; i < n; i++) await client.probePrimary();
  }

  it("stays on the fallback while the primary is inside the trip bound but outside the recovery bound", async () => {
    const { primary, fallback, client } = makeClient(options);
    await lagTrip(primary, fallback, client);

    primary.head = fallback.head - 500; // would not trip, must not recover
    await probeTimes(client, 6);
    expect(client.getStatus().mode).toBe("fallback");

    primary.head = fallback.head - 101;
    await probeTimes(client, 3);
    expect(client.getStatus().mode).toBe("fallback");

    primary.head = fallback.head - 100; // the bound itself counts
    await probeTimes(client, 2);
    expect(client.getStatus().mode).toBe("fallback");
    await client.probePrimary();
    expect(client.getStatus()).toMatchObject({ mode: "primary", primaryHead: 9_900, fallbackHead: 10_000 });
    client.stop();
  });

  it("never flaps on a single good probe: recovery needs three in a row", async () => {
    const transitions: string[] = [];
    const { primary, fallback, client } = makeClient({ ...options, onModeChange: (s) => transitions.push(s.mode) });
    await lagTrip(primary, fallback, client);

    primary.head = fallback.head - 50;
    await client.probePrimary();
    primary.head = fallback.head - 5_000; // it slipped back: the streak is gone
    await client.probePrimary();
    primary.head = fallback.head - 50;
    await probeTimes(client, 2);
    expect(client.getStatus().mode).toBe("fallback");
    await client.probePrimary();
    expect(client.getStatus().mode).toBe("primary");
    expect(transitions).toEqual(["fallback", "primary"]);
    client.stop();
  });

  it("a recovery probe whose fallback head read fails is inconclusive: it neither counts nor resets", async () => {
    const { primary, fallback, client } = makeClient(options);
    await lagTrip(primary, fallback, client);

    primary.head = fallback.head - 50;
    await client.probePrimary(); // 1
    fallback.healthy = false; // one failed read, not an erroring fallback
    await client.probePrimary(); // inconclusive
    fallback.healthy = true;
    await client.probePrimary(); // 2
    expect(client.getStatus()).toMatchObject({ mode: "fallback", fallbackErroring: false });
    await client.probePrimary(); // 3
    expect(client.getStatus().mode).toBe("primary");
    client.stop();
  });

  it("clamps a recovery bound above the trip bound to the trip bound", async () => {
    const { primary, fallback, client } = makeClient({ ...options, recoveryMaxHeadLagBlocks: 5_000 });
    await lagTrip(primary, fallback, client);

    primary.head = fallback.head - 3_000; // inside an unclamped 5,000, beyond the trip bound
    await probeTimes(client, 3);
    expect(client.getStatus().mode).toBe("fallback");

    primary.head = fallback.head - 900;
    await probeTimes(client, 3);
    expect(client.getStatus().mode).toBe("primary");
    client.stop();
  });

  it("recovers once the node catches up, and the re-armed lag probe trips again on the next stall", async () => {
    vi.useFakeTimers();
    try {
      const transitions: string[] = [];
      const { primary, fallback, client } = makeClient({
        maxHeadLagBlocks: 1_000,
        failureThreshold: 1_000,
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

      // A lagging primary does not win traffic back...
      await vi.advanceTimersByTimeAsync(3 * 5_000);
      expect(client.getStatus().mode).toBe("fallback");
      // ...nor one that is merely inside the trip bound.
      primary.head = 19_800;
      await vi.advanceTimersByTimeAsync(3 * 5_000);
      expect(client.getStatus().mode).toBe("fallback");

      primary.head = 19_950; // caught up to within the recovery bound
      await vi.advanceTimersByTimeAsync(2 * 5_000);
      const recovered = client.getStatus();
      expect(recovered.mode).toBe("primary");
      expect(recovered.lastRecoveryAt).toBeDefined();
      expect(recovered).toMatchObject({ primaryHead: 19_950, fallbackHead: 20_000 });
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

  it("logs each transition once: one trip line, one recovery line, nothing per probe above debug", async () => {
    const logger = new RecordingLogger();
    const { primary, fallback, client } = makeClient(options, logger);
    await lagTrip(primary, fallback, client);
    await probeTimes(client, 5); // still lagging: debug only
    primary.head = fallback.head - 10;
    await probeTimes(client, 3);
    expect(client.getStatus().mode).toBe("primary");

    expect(logger.aboveDebug()).toEqual([
      "RPC fallback verified: it serves the expected chain",
      "RPC FALLBACK MODE: primary endpoint unhealthy, all traffic now on fallback",
      "Primary RPC recovered; traffic switched back from fallback",
    ]);
    const recoveryLine = logger.lines.find((l) => l.message.startsWith("Primary RPC recovered"));
    expect(recoveryLine?.meta).toMatchObject({ primaryHead: 9_990, fallbackHead: 10_000, lagBlocks: 10 });
    client.stop();
  });
});

describe("FailoverChainClient same-chain check", () => {
  it("verifies the fallback at boot against the configured chain, reading its eth_chainId once", async () => {
    const { primary, fallback, client } = makeClient({ maxHeadLagBlocks: 1_000 });
    await client.start();
    expect(client.getStatus()).toMatchObject({
      fallbackChainCheck: "verified",
      fallbackChainId: 4663,
      expectedChainId: 4663,
    });
    expect(fallback.chainIdReads).toBe(1);
    expect(primary.chainIdReads).toBe(0); // the configured chain is the reference

    primary.healthy = false; // later uses never read it again
    expect(await client.getBlockNumber()).toBe(fallback.head);
    expect(fallback.chainIdReads).toBe(1);
    client.stop();
  });

  it("refuses a fallback on another chain: no boot trip, no retried call, no failover, one line each", async () => {
    const logger = new RecordingLogger();
    const { primary, fallback, client } = makeClient({ maxHeadLagBlocks: 1_000, failureThreshold: 2 }, logger);
    fallback.chainId = 1;
    primary.head = 1_000;
    fallback.head = 50_000;

    await client.start();
    expect(client.getStatus()).toMatchObject({
      mode: "primary",
      fallbackChainCheck: "mismatch",
      fallbackChainId: 1,
      expectedChainId: 4663,
      lagTripsTotal: 0,
      primaryHead: undefined, // a head from another chain is never compared
    });
    const bootReads = fallback.calls.length;

    primary.healthy = false;
    await expect(client.getBlockNumber()).rejects.toThrow(/ECONNREFUSED/);
    await expect(client.getBlockNumber()).rejects.toThrow(/ECONNREFUSED/);
    expect(client.getStatus()).toMatchObject({ mode: "primary", failoverCount: 0, refusedFailovers: 1 });
    expect(client.getStatus().lastRefusedReason).toMatch(/^getBlockNumber: /);
    expect(client.getStatus().lastRefusedAt).toBeDefined();
    await expect(client.getBlockNumber()).rejects.toThrow(/ECONNREFUSED/);
    expect(client.getStatus().refusedFailovers).toBe(2);

    expect(fallback.calls.length).toBe(bootReads); // it never served a call
    expect(fallback.chainIdReads).toBe(1); // a verdict is final
    await client.probeLag();
    expect(fallback.calls.length).toBe(bootReads); // nor is it compared with
    expect(logger.count("error", "RPC FALLBACK REFUSED")).toBe(1);
    expect(logger.count("error", "RPC FAILOVER REFUSED")).toBe(1);
    client.stop();
  });

  it("holds a fallback whose chain id cannot be read, then fails over once it can", async () => {
    const logger = new RecordingLogger();
    const { primary, fallback, client } = makeClient({ failureThreshold: 2 }, logger);
    fallback.chainId = undefined;
    await client.start();
    expect(client.getStatus().fallbackChainCheck).toBe("unverified");

    primary.healthy = false;
    await expect(client.getBlockNumber()).rejects.toThrow(/ECONNREFUSED/);
    await expect(client.getBlockNumber()).rejects.toThrow(/ECONNREFUSED/);
    expect(client.getStatus()).toMatchObject({ mode: "primary", refusedFailovers: 1, failoverCount: 0 });
    expect(fallback.calls).toEqual([]); // nothing served from an unverified endpoint

    fallback.chainId = 4663; // the next use reads it again
    expect(await client.getBlockNumber()).toBe(fallback.head);
    expect(client.getStatus()).toMatchObject({
      mode: "fallback",
      fallbackChainCheck: "verified",
      failoverCount: 1,
      refusedFailovers: 1,
    });
    expect(fallback.chainIdReads).toBe(4); // boot, two refusals, the pass
    expect(logger.count("warn", "RPC fallback same-chain check could not read a chain id")).toBe(1);
    expect(logger.count("error", "RPC FAILOVER REFUSED")).toBe(1);
    client.stop();
  });

  it("without a configured chain, compares against the primary's own eth_chainId", async () => {
    const same = makeClient({ expectedChainId: undefined });
    await same.client.start();
    expect(same.client.getStatus()).toMatchObject({ fallbackChainCheck: "verified", expectedChainId: 4663 });
    expect(same.primary.chainIdReads).toBe(1);

    const other = makeClient({ expectedChainId: undefined });
    other.fallback.chainId = 46_630;
    await other.client.start();
    expect(other.client.getStatus()).toMatchObject({
      fallbackChainCheck: "mismatch",
      fallbackChainId: 46_630,
      expectedChainId: 4663,
    });

    const blind = makeClient({ expectedChainId: undefined });
    blind.primary.chainId = undefined; // nothing to compare with: not verified
    await blind.client.start();
    expect(blind.client.getStatus()).toMatchObject({ fallbackChainCheck: "unverified", fallbackChainId: 4663 });
    for (const c of [same, other, blind]) c.client.stop();
  });

  it("bounds the wait on a hung chain-id read, keeps one read in flight, and lets a late verdict land", async () => {
    vi.useFakeTimers();
    try {
      const { primary, fallback, client } = makeClient();
      let release!: () => void;
      fallback.chainIdGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      primary.healthy = false;

      const outcome = (p: Promise<number>) =>
        p.then(
          () => "served",
          () => "refused",
        );
      const first = outcome(client.getBlockNumber());
      const second = outcome(client.getBlockNumber());
      await vi.advanceTimersByTimeAsync(CHAIN_CHECK_TIMEOUT_MS);
      expect(await first).toBe("refused");
      expect(await second).toBe("refused");
      expect(fallback.chainIdReads).toBe(1);

      release(); // the read answers late, and its verdict stands
      await vi.advanceTimersByTimeAsync(0);
      expect(client.getStatus().fallbackChainCheck).toBe("verified");
      expect(await client.getBlockNumber()).toBe(fallback.head);
      client.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads an endpoint without the wire method through getNetwork", async () => {
    const primary = new FakeEndpoint();
    const fallback = new FakeEndpoint();
    // A client without the optional wire method: the instance shadows the prototype's.
    Object.defineProperty(fallback, "getChainId", { value: undefined });
    const client = new FailoverChainClient(primary, fallback, { expectedChainId: 4663 }, new NoopLogger());
    await client.start();
    expect(client.getStatus().fallbackChainCheck).toBe("verified");
    expect(fallback.calls).toContain("getNetwork");
    client.stop();
  });
});

describe("FailoverChainClient block-read guard", () => {
  it("sends a range above the primary's head back to the caller instead of serving it from the fallback", async () => {
    const { primary, fallback, client } = makeClient({ failureThreshold: 1_000 });
    primary.head = 1_000;
    fallback.head = 5_000;
    // A primary blip hands the caller the fallback's head...
    primary.healthy = false;
    const head = await client.getBlockNumber();
    expect(head).toBe(5_000);
    primary.healthy = true;

    // ...and the range planned from it reaches past the primary's own head. The
    // fallback has it, but the range's eth_calls would still go to the primary.
    const err = await client.getLogs({ fromBlock: 4_900, toBlock: head - 40 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BeyondHeadError);
    expect((err as BeyondHeadError).message).toBe("block 4960 is beyond the primary endpoint's head 1000");
    expect(fallback.calls).not.toContain("getLogs");
    expect(primary.calls).not.toContain("getLogs");
    expect(client.getStatus()).toMatchObject({ mode: "primary", beyondHeadRefusals: 1, consecutivePrimaryFailures: 1 });

    // A range the primary has reached stays on it.
    await client.getLogs({ fromBlock: 900, toBlock: 960 });
    expect(primary.calls.at(-1)).toBe("getLogs");
    expect(client.getStatus().beyondHeadRefusals).toBe(1);
    client.stop();
  });

  it("sends back a retried log range past the head the primary last reported", async () => {
    const { primary, fallback, client } = makeClient({ failureThreshold: 1_000 });
    primary.head = 1_000;
    fallback.head = 5_000;
    await client.getBlockNumber(); // the primary reports 1,000...
    primary.healthy = false; // ...then stops answering, its head re-read included
    const head = await client.getBlockNumber(); // the fallback's 5,000

    const err = await client.getLogs({ fromBlock: 4_900, toBlock: head - 40 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BeyondHeadError);
    expect((err as BeyondHeadError).message).toBe("block 4960 is beyond the primary endpoint's head 1000");
    expect(client.getStatus()).toMatchObject({
      mode: "primary",
      beyondHeadRefusals: 1,
      consecutivePrimaryFailures: 2,
      consecutiveFallbackFailures: 0,
    });

    // A retried range inside the primary's last head is served as before.
    expect(await client.getLogs({ fromBlock: 900, toBlock: 960 })).toEqual([]);
    expect(fallback.calls.at(-1)).toBe("getLogs");
    expect(client.getStatus().beyondHeadRefusals).toBe(1);
    client.stop();
  });

  it("does not re-read a head it already knows covers the block", async () => {
    const { primary, client } = makeClient();
    await client.getBlockNumber();
    await client.getLogs({ fromBlock: 900, toBlock: 960 });
    await client.getBlockTimestamp(960);
    expect(primary.calls).toEqual(["getBlockNumber", "getLogs", "getBlockTimestamp"]);
  });

  it("guards getBlockTimestamp the same way", async () => {
    const { primary, fallback, client } = makeClient();
    primary.head = 1_000;
    fallback.head = 5_000;
    primary.healthy = false;
    await client.getBlockNumber();
    primary.healthy = true;
    const err = await client.getBlockTimestamp(4_000).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BeyondHeadError);
    expect(fallback.calls).not.toContain("getBlockTimestamp");
    expect(primary.calls).not.toContain("getBlockTimestamp");
    expect(client.getStatus().beyondHeadRefusals).toBe(1);

    expect(await client.getBlockTimestamp(900)).toBe(1_700_000_000);
    expect(primary.calls.at(-1)).toBe("getBlockTimestamp");
  });

  it("in fallback mode, a block the fallback has not reached goes back to the caller, not counted as ill-health", async () => {
    const { primary, fallback, client } = makeClient();
    primary.head = 5_000;
    fallback.head = 4_000; // a fallback that trails the node
    await client.getBlockNumber(); // the caller plans from the node's 5,000
    primary.healthy = false;
    for (let i = 0; i < 3; i++) await client.getBalance("0xabc");
    expect(client.getStatus().mode).toBe("fallback");

    const err = await client.getLogs({ fromBlock: 4_900, toBlock: 4_960 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BeyondHeadError);
    expect((err as BeyondHeadError).message).toBe("block 4960 is beyond the fallback endpoint's head 4000");
    expect(fallback.calls).not.toContain("getLogs");
    expect(client.getStatus()).toMatchObject({
      consecutiveFallbackFailures: 0,
      fallbackErroring: false,
      beyondHeadRefusals: 1,
    });

    fallback.head = 5_010; // caught up: served
    await client.getLogs({ fromBlock: 4_900, toBlock: 4_960 });
    expect(fallback.calls.at(-1)).toBe("getLogs");
    client.stop();
  });

  it("after a recovery, a range planned from the fallback's head goes back to the caller until the primary reaches it", async () => {
    const { primary, fallback, client } = makeClient({ maxHeadLagBlocks: 1_000, failureThreshold: 1_000 });
    primary.head = 1_000;
    fallback.head = 10_000;
    for (let i = 0; i < DEFAULT_LAG_TRIP_PROBES; i++) await client.probeLag();
    expect(client.getStatus().mode).toBe("fallback");
    const planned = (await client.getBlockNumber()) - 40; // the tail plans from the fallback's head

    primary.head = 9_950; // within the recovery bound, short of the plan
    await client.probePrimary();
    await client.probePrimary();
    expect(client.getStatus().mode).toBe("primary");

    const err = await client.getLogs({ fromBlock: planned - 99, toBlock: planned }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BeyondHeadError);
    expect((err as BeyondHeadError).message).toBe("block 9960 is beyond the primary endpoint's head 9950");
    expect(fallback.calls).not.toContain("getLogs");
    expect(primary.calls).not.toContain("getLogs");

    primary.head = 9_970; // the node passes it: served by the primary
    await client.getLogs({ fromBlock: planned - 99, toBlock: planned });
    expect(primary.calls.at(-1)).toBe("getLogs");
    expect(client.getStatus().beyondHeadRefusals).toBe(1);
    client.stop();
  });

  it("does not switch back until the primary has reached every log range the fallback handed out", async () => {
    const { primary, fallback, client } = makeClient({ maxHeadLagBlocks: 1_000, failureThreshold: 1_000 });
    primary.head = 1_000;
    fallback.head = 10_000;
    for (let i = 0; i < DEFAULT_LAG_TRIP_PROBES; i++) await client.probeLag();
    // The tail's prefetch of its next window: served now, processed after any switch.
    await client.getLogs({ fromBlock: 9_861, toBlock: 9_960 });
    expect(fallback.calls.at(-1)).toBe("getLogs");

    primary.head = 9_950; // inside the recovery bound, short of the range
    for (let i = 0; i < 4; i++) await client.probePrimary();
    expect(client.getStatus().mode).toBe("fallback");

    primary.head = 9_960;
    await client.probePrimary();
    expect(client.getStatus().mode).toBe("fallback"); // the streak started over: 1 of 2
    await client.probePrimary();
    expect(client.getStatus()).toMatchObject({ mode: "primary", primaryHead: 9_960, fallbackHead: 10_000 });
    client.stop();
  });

  it("waits for those ranges with the lag comparison off as well", async () => {
    const { primary, fallback, client } = makeClient(); // maxHeadLagBlocks 0
    primary.healthy = false;
    for (let i = 0; i < 3; i++) await client.getBlockNumber();
    expect(client.getStatus().mode).toBe("fallback");
    fallback.head = 2_000;
    await client.getLogs({ fromBlock: 1_861, toBlock: 1_960 });

    primary.healthy = true;
    primary.head = 1_500; // answering, and short of the range
    for (let i = 0; i < 3; i++) await client.probePrimary();
    expect(client.getStatus().mode).toBe("fallback");

    primary.head = 1_960;
    await client.probePrimary();
    await client.probePrimary();
    expect(client.getStatus().mode).toBe("primary");
    client.stop();
  });

  it("a log range the fallback answers after the switch back reaches the caller only if the primary has it", async () => {
    const { primary, fallback, client } = makeClient({ maxHeadLagBlocks: 1_000, failureThreshold: 1_000 });
    primary.head = 1_000;
    fallback.head = 10_000;
    for (let i = 0; i < DEFAULT_LAG_TRIP_PROBES; i++) await client.probeLag();

    let release!: () => void;
    fallback.logsGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Two windows in flight on the fallback when the breaker switches back.
    const past = client.getLogs({ fromBlock: 9_861, toBlock: 9_960 }).catch((e: unknown) => e);
    const within = client.getLogs({ fromBlock: 9_801, toBlock: 9_900 });
    await flush();

    primary.head = 9_950;
    await client.probePrimary();
    await client.probePrimary();
    expect(client.getStatus().mode).toBe("primary");

    release();
    const err = await past;
    expect(err).toBeInstanceOf(BeyondHeadError);
    expect((err as BeyondHeadError).message).toBe("block 9960 is beyond the primary endpoint's head 9950");
    expect(await within).toEqual([]);
    // The fallback did answer: a refusal is not its ill-health.
    expect(client.getStatus()).toMatchObject({ beyondHeadRefusals: 1, consecutiveFallbackFailures: 0 });
    client.stop();
  });
});

describe("FailoverChainClient without a fallback (dormant)", () => {
  it("runs no probe, reads nothing and checks nothing; failures stay the caller's", async () => {
    vi.useFakeTimers();
    try {
      const primary = new FakeEndpoint();
      const client = new FailoverChainClient(
        primary,
        undefined,
        { maxHeadLagBlocks: 1_000, probeIntervalMs: 5_000, expectedChainId: 4663 },
        new NoopLogger(),
      );
      await client.start();
      await client.probeLag();
      await client.probePrimary();
      await client.probeFallback();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(primary.calls).toEqual([]);
      expect(primary.chainIdReads).toBe(0);
      expect(client.getStatus()).toMatchObject({
        fallbackConfigured: false,
        mode: "primary",
        lagTripsTotal: 0,
        fallbackChainCheck: "unverified",
      });

      // A pass-through: no block guard, and a primary failure is the caller's, not the breaker's.
      await client.getLogs({ fromBlock: 1, toBlock: 99_999_999 });
      expect(primary.calls).toEqual(["getLogs"]);
      expect(await client.getBlockNumber()).toBe(primary.head);
      primary.healthy = false;
      await expect(client.getBlockNumber()).rejects.toThrow(/ECONNREFUSED/);
      expect(client.getStatus()).toMatchObject({ mode: "primary", consecutivePrimaryFailures: 0, refusedFailovers: 0 });
      client.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});
