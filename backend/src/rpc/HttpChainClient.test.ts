import { describe, expect, it } from "vitest";

import type { IMetrics } from "../interfaces";
import { NoopLogger } from "../test/kit";
import { HttpChainClient, parseSyncStatus, type HttpChainClientOptions } from "./HttpChainClient";

/** The slice of ethers' JsonRpcProvider these tests exercise. */
interface FakeProvider {
  getBlockNumber(): Promise<number>;
  getBlock(blockNumber: number): Promise<{ timestamp: number } | null>;
  call(tx: { to: string; data: string }): Promise<string>;
  send(method: string, params: unknown[]): Promise<unknown>;
}

/** Private seam: the pacing limiter, swappable for a counting fake. */
interface LimiterSeam {
  rateLimiter: { acquire(): Promise<void>; maxBurst?: number };
}

/**
 * Build a client whose internal provider is swapped for a controllable fake.
 * The URL is never contacted (a static network suppresses auto-detection, and
 * the fake replaces the provider before any call). maxRetries: 0 keeps failure
 * tests instant; a huge maxRps keeps the pacer out of the way.
 */
function makeClient(
  provider: Partial<FakeProvider>,
  overrides: Partial<HttpChainClientOptions> = {},
  metrics?: IMetrics,
): HttpChainClient {
  const client = new HttpChainClient(
    {
      url: "http://127.0.0.1:1",
      chainId: 4663,
      maxRetries: 0,
      retryDelayMs: 1,
      rateLimitDelayMs: 1,
      maxRps: 10_000,
      maxConcurrency: 16,
      ...overrides,
    },
    new NoopLogger(),
    metrics,
  );
  (client as unknown as { provider: Partial<FakeProvider> }).provider = provider;
  return client;
}

/** A promise with its resolve/reject handles exposed. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("HttpChainClient.getBlockNumber micro-cache", () => {
  it("coalesces concurrent callers into a single RPC", async () => {
    let calls = 0;
    const gate = deferred<number>();
    const client = makeClient({
      getBlockNumber: () => {
        calls++;
        return gate.promise;
      },
    });

    const results = Promise.all([
      client.getBlockNumber(),
      client.getBlockNumber(),
      client.getBlockNumber(),
      client.getBlockNumber(),
    ]);
    gate.resolve(4_663_000);

    expect(await results).toEqual([4_663_000, 4_663_000, 4_663_000, 4_663_000]);
    expect(calls).toBe(1);
  });

  it("serves from the cache within the TTL and refetches after expiry", async () => {
    let calls = 0;
    const heads = [100, 200];
    const client = makeClient({
      getBlockNumber: async () => heads[calls++],
    });

    expect(await client.getBlockNumber()).toBe(100);
    // Sequential (non-concurrent) call inside the TTL: still the cached head.
    expect(await client.getBlockNumber()).toBe(100);
    expect(calls).toBe(1);

    // Past the 300ms TTL the cached promise is stale and a fresh head is fetched.
    await new Promise((r) => setTimeout(r, 350));
    expect(await client.getBlockNumber()).toBe(200);
    expect(calls).toBe(2);
  });

  it("drops the cached promise on rejection so the next caller retries", async () => {
    let calls = 0;
    const client = makeClient({
      getBlockNumber: async () => {
        calls++;
        if (calls === 1) throw new Error("boom");
        return 777;
      },
    });

    // Concurrent callers share the failure (one RPC, both reject)...
    const [a, b] = await Promise.allSettled([client.getBlockNumber(), client.getBlockNumber()]);
    expect(a.status).toBe("rejected");
    expect(b.status).toBe("rejected");
    expect(calls).toBe(1);

    // ...but the rejected promise is not retained: the next call refetches
    // immediately instead of replaying the failure for the rest of the TTL.
    expect(await client.getBlockNumber()).toBe(777);
    expect(calls).toBe(2);
  });

  it("head fetch fails FAST: at most one retry even with a deep instance budget", async () => {
    // The head promise is coalesced — every subsystem awaits the same one. With
    // the full gauntlet (8 retries x 30s timeout + backoff) one black-holed
    // request parked the whole process for ~10 minutes at 0% CPU (2026-08-21
    // box wedge). The head re-fires every poll tick, so 2 attempts is plenty.
    let calls = 0;
    const client = makeClient(
      {
        getBlockNumber: async () => {
          calls++;
          throw new Error("black hole");
        },
      },
      { maxRetries: 8 },
    );
    await expect(client.getBlockNumber()).rejects.toThrow("black hole");
    expect(calls).toBe(2);
  });
});

describe("HttpChainClient unpaced mode (maxRps: 0)", () => {
  /** Swap in a limiter that only counts; any acquire in unpaced mode is a bug. */
  function plantCountingLimiter(client: HttpChainClient): () => number {
    let acquires = 0;
    (client as unknown as LimiterSeam).rateLimiter = {
      acquire: async () => {
        acquires++;
      },
    };
    return () => acquires;
  }

  it("never touches the rate limiter — neither withRetry nor the getBlockReceipts probe", async () => {
    const client = makeClient(
      { getBlockNumber: async () => 42, send: async () => [] },
      { maxRps: 0 },
    );
    const acquires = plantCountingLimiter(client);

    expect(await client.getBlockNumber()).toBe(42);
    expect(await client.getBlockReceipts(7)).toEqual([]);
    expect(acquires()).toBe(0);
  });

  it("still paces both sites when a positive rate is configured (control)", async () => {
    const client = makeClient({ getBlockNumber: async () => 42, send: async () => [] });
    const acquires = plantCountingLimiter(client);

    await client.getBlockNumber();
    await client.getBlockReceipts(7);
    expect(acquires()).toBe(2);
  });
});

describe("HttpChainClient burst / batch knobs", () => {
  it("caps the limiter burst at 24 by default (Dwellir behavior preserved)", () => {
    // maxRps 10_000 would put the rps-derived term at 2000 — the ceiling wins.
    const { rateLimiter } = makeClient({}) as unknown as LimiterSeam;
    expect(rateLimiter.maxBurst).toBe(24);
  });

  it("plumbs maxBurst (RPC_MAX_BURST) through as the new ceiling", () => {
    const { rateLimiter } = makeClient({}, { maxBurst: 500 }) as unknown as LimiterSeam;
    expect(rateLimiter.maxBurst).toBe(500);
  });

  it("keeps JSON-RPC batching pinned off unless batchMaxCount is raised", () => {
    // makeClient swaps in a fake provider, so build real clients here — the
    // URL is never contacted (static network, no calls issued).
    interface ProviderOptionsSeam {
      provider: { _getOption(key: "batchMaxCount"): number };
    }
    const def = new HttpChainClient(
      { url: "http://127.0.0.1:1", chainId: 4663 },
      new NoopLogger(),
    ) as unknown as ProviderOptionsSeam;
    expect(def.provider._getOption("batchMaxCount")).toBe(1);

    const batched = new HttpChainClient(
      { url: "http://127.0.0.1:1", chainId: 4663, batchMaxCount: 8 },
      new NoopLogger(),
    ) as unknown as ProviderOptionsSeam;
    expect(batched.provider._getOption("batchMaxCount")).toBe(8);
  });
});

describe("HttpChainClient.getBlockTimestamp coalescing", () => {
  it("coalesces concurrent misses for the same block into one getBlock", async () => {
    let calls = 0;
    const gate = deferred<{ timestamp: number }>();
    const client = makeClient({
      getBlock: () => {
        calls++;
        return gate.promise;
      },
    });

    const results = Promise.all([client.getBlockTimestamp(42), client.getBlockTimestamp(42)]);
    gate.resolve({ timestamp: 1_700_000_123 });

    expect(await results).toEqual([1_700_000_123, 1_700_000_123]);
    expect(calls).toBe(1);

    // Later hits are served from the cache without another RPC.
    expect(await client.getBlockTimestamp(42)).toBe(1_700_000_123);
    expect(calls).toBe(1);
  });

  it("evicts a rejected fetch so later calls retry instead of caching the failure", async () => {
    let calls = 0;
    const client = makeClient({
      getBlock: async () => {
        calls++;
        if (calls === 1) throw new Error("boom");
        return { timestamp: 1_700_000_999 };
      },
    });

    await expect(client.getBlockTimestamp(7)).rejects.toThrow(/boom/);
    expect(await client.getBlockTimestamp(7)).toBe(1_700_000_999);
    expect(calls).toBe(2);
  });
});

describe("HttpChainClient.getBlockTimestamp null blocks", () => {
  it("rejects on a null block instead of fabricating Date.now(), and caches nothing", async () => {
    // The old path stamped a null block with Math.floor(Date.now()/1000) AND
    // cached it — a replayed historical range then folded its volume into
    // TODAY'S candle/hourly buckets forever. A null block must surface as a
    // retryable failure, never as a timestamp.
    let calls = 0;
    const client = makeClient({
      getBlock: async () => {
        calls++;
        return calls === 1 ? null : { timestamp: 1_700_000_777 };
      },
    });

    await expect(client.getBlockTimestamp(9)).rejects.toThrow(/not found/);
    // The failure was NOT cached: the next call refetches and succeeds.
    expect(await client.getBlockTimestamp(9)).toBe(1_700_000_777);
    expect(calls).toBe(2);
    // ...and the success IS cached.
    expect(await client.getBlockTimestamp(9)).toBe(1_700_000_777);
    expect(calls).toBe(2);
  });

  it("retries a null block inside one call, like any transient RPC failure", async () => {
    // A node briefly behind the requested height returns null once and the
    // real block a moment later — the retry loop must absorb that without the
    // caller ever seeing a failure (or a fabricated timestamp).
    let calls = 0;
    const client = makeClient(
      {
        getBlock: async () => {
          calls++;
          return calls < 3 ? null : { timestamp: 1_700_000_555 };
        },
      },
      { maxRetries: 4 },
    );

    expect(await client.getBlockTimestamp(11)).toBe(1_700_000_555);
    expect(calls).toBe(3);
  });

  it("coalesces concurrent callers onto one null-block retry sequence", async () => {
    let calls = 0;
    const client = makeClient(
      {
        getBlock: async () => {
          calls++;
          return calls === 1 ? null : { timestamp: 1_700_000_333 };
        },
      },
      { maxRetries: 2 },
    );

    const [a, b] = await Promise.all([client.getBlockTimestamp(13), client.getBlockTimestamp(13)]);
    expect(a).toBe(1_700_000_333);
    expect(b).toBe(1_700_000_333);
    // Both callers shared one promise: one null miss + one successful retry.
    expect(calls).toBe(2);
  });
});

describe("HttpChainClient failure metrics classification", () => {
  /**
   * The recording seam behind the "RPC calls failing" alert: pair discovery
   * probes slot0/getReserves on contracts that may not be pools, so a
   * DETERMINISTIC revert must land on the revert channel (counted, benign)
   * while only transport failures feed the error-rate metric.
   */
  interface Recorded {
    rpc: Array<{ op: string; ok: boolean }>;
    reverts: string[];
  }

  function countingMetrics(withRevertChannel = true): { metrics: IMetrics; seen: Recorded } {
    const seen: Recorded = { rpc: [], reverts: [] };
    const metrics: IMetrics = {
      recordRpc: (op, ok) => {
        seen.rpc.push({ op, ok });
      },
      recordRpcRateLimit: () => {},
      recordApiRequest: () => {},
      ...(withRevertChannel
        ? {
            recordRpcRevert: (op: string) => {
              seen.reverts.push(op);
            },
          }
        : {}),
    };
    return { metrics, seen };
  }

  it("routes a deterministic revert to the revert channel, not the error rate", async () => {
    const { metrics, seen } = countingMetrics();
    const client = makeClient(
      {
        call: async () => {
          throw new Error("execution reverted");
        },
      },
      {},
      metrics,
    );

    await expect(client.call("0xdead", "0x01")).rejects.toThrow(/execution reverted/);
    expect(seen.reverts).toEqual(["call"]);
    expect(seen.rpc).toEqual([]); // never recorded as ok=false
  });

  it("still counts the call (ok=true) for sinks without the revert channel", async () => {
    const { metrics, seen } = countingMetrics(false);
    const client = makeClient(
      {
        call: async () => {
          throw new Error("execution reverted");
        },
      },
      {},
      metrics,
    );

    await expect(client.call("0xdead", "0x01")).rejects.toThrow(/execution reverted/);
    expect(seen.rpc).toEqual([{ op: "call", ok: true }]);
  });

  it("records a transport failure as an error (control)", async () => {
    const { metrics, seen } = countingMetrics();
    const client = makeClient(
      {
        call: async () => {
          throw new Error("socket hang up");
        },
      },
      {},
      metrics,
    );

    await expect(client.call("0xdead", "0x01")).rejects.toThrow(/socket hang up/);
    expect(seen.rpc).toEqual([{ op: "call", ok: false }]);
    expect(seen.reverts).toEqual([]);
  });

  it("records a success normally (control)", async () => {
    const { metrics, seen } = countingMetrics();
    const client = makeClient({ call: async () => "0x01" }, {}, metrics);

    expect(await client.call("0xdead", "0x01")).toBe("0x01");
    expect(seen.rpc).toEqual([{ op: "call", ok: true }]);
    expect(seen.reverts).toEqual([]);
  });
});

describe("HttpChainClient.getSyncStatus (eth_syncing)", () => {
  // The live node's answer at 2026-09-30 23:11:57Z, re-executing after the
  // 09-25 execution halt.
  const NITRO_SYNCING = {
    blockNum: 71_981_746,
    consensusMaxMessageCount: 76_900_015,
    executionSyncTarget: 76_900_006,
    messageOfLastBlock: 71_981_746,
  };

  it("asks the endpoint with eth_syncing and no params", async () => {
    const seen: Array<{ method: string; params: unknown[] }> = [];
    const client = makeClient({
      send: async (method, params) => {
        seen.push({ method, params });
        return NITRO_SYNCING;
      },
    });
    expect(await client.getSyncStatus()).toEqual(NITRO_SYNCING);
    expect(seen).toEqual([{ method: "eth_syncing", params: [] }]);
  });

  it("decodes hex quantities the way a JSON-RPC server may encode them", async () => {
    const client = makeClient({
      send: async () => ({
        blockNum: "0x44a5ab2",
        consensusMaxMessageCount: "0x4956a0f",
        executionSyncTarget: "0x4956a06",
        messageOfLastBlock: "0x44a5ab2",
      }),
    });
    expect(await client.getSyncStatus()).toEqual({
      blockNum: 71_981_746,
      consensusMaxMessageCount: 76_900_879,
      executionSyncTarget: 76_900_870,
      messageOfLastBlock: 71_981_746,
    });
  });

  it("passes false through as false (the node reports itself synced)", async () => {
    const client = makeClient({ send: async () => false });
    expect(await client.getSyncStatus()).toBe(false);
  });

  it("returns null for anything that is not false or a full Nitro object", async () => {
    const garbage: unknown[] = [
      null,
      undefined,
      true,
      0,
      "false",
      [],
      {},
      // geth's shape: syncing, but none of the Nitro fields.
      { startingBlock: "0x0", currentBlock: "0x10", highestBlock: "0x20" },
      // One field missing.
      { blockNum: 1, consensusMaxMessageCount: 2, executionSyncTarget: 2 },
      // Unparseable / negative / fractional / unsafe values.
      { ...NITRO_SYNCING, blockNum: "seventy" },
      { ...NITRO_SYNCING, blockNum: -1 },
      { ...NITRO_SYNCING, blockNum: 1.5 },
      { ...NITRO_SYNCING, executionSyncTarget: Number.MAX_SAFE_INTEGER + 2 },
      { ...NITRO_SYNCING, messageOfLastBlock: null },
    ];
    for (const raw of garbage) {
      const client = makeClient({ send: async () => raw });
      expect(await client.getSyncStatus(), JSON.stringify(raw ?? "undefined")).toBeNull();
    }
  });

  it("never throws: a transport failure resolves to null", async () => {
    const client = makeClient({
      send: async () => {
        throw new Error("socket hang up");
      },
    });
    await expect(client.getSyncStatus()).resolves.toBeNull();
  });

  it("makes one attempt per call — no retry loop behind a sample", async () => {
    let calls = 0;
    const client = makeClient(
      {
        send: async () => {
          calls++;
          throw new Error("read ECONNRESET");
        },
      },
      { maxRetries: 8 },
    );
    expect(await client.getSyncStatus()).toBeNull();
    expect(calls).toBe(1);
  });

  it("stops asking an endpoint that does not support the method", async () => {
    let calls = 0;
    const client = makeClient({
      send: async () => {
        calls++;
        throw Object.assign(new Error("the method eth_syncing does not exist/is not available"), {
          code: -32601,
        });
      },
    });
    expect(await client.getSyncStatus()).toBeNull();
    expect(await client.getSyncStatus()).toBeNull();
    expect(calls).toBe(1);
  });

  it("keeps asking after a transient failure (only method-not-found is remembered)", async () => {
    let calls = 0;
    const client = makeClient({
      send: async () => {
        calls++;
        if (calls === 1) throw new Error("socket hang up");
        return false;
      },
    });
    expect(await client.getSyncStatus()).toBeNull();
    expect(await client.getSyncStatus()).toBe(false);
    expect(calls).toBe(2);
  });

  it("records the call on the metrics sink under its own op label", async () => {
    const seen: Array<{ op: string; ok: boolean }> = [];
    const metrics: IMetrics = {
      recordRpc: (op, ok) => {
        seen.push({ op, ok });
      },
      recordRpcRateLimit: () => {},
      recordApiRequest: () => {},
    };
    const ok = makeClient({ send: async () => false }, {}, metrics);
    await ok.getSyncStatus();
    const bad = makeClient(
      {
        send: async () => {
          throw new Error("boom");
        },
      },
      {},
      metrics,
    );
    await bad.getSyncStatus();
    expect(seen).toEqual([
      { op: "getSyncStatus", ok: true },
      { op: "getSyncStatus", ok: false },
    ]);
  });
});

describe("parseSyncStatus", () => {
  it("accepts decimal strings as well as numbers and hex", () => {
    expect(
      parseSyncStatus({
        blockNum: "100",
        consensusMaxMessageCount: 209,
        executionSyncTarget: "0xc8",
        messageOfLastBlock: "100",
      }),
    ).toEqual({ blockNum: 100, consensusMaxMessageCount: 209, executionSyncTarget: 200, messageOfLastBlock: 100 });
  });

  it("ignores extra Nitro fields it does not model", () => {
    expect(
      parseSyncStatus({
        blockNum: 5,
        consensusMaxMessageCount: 9,
        executionSyncTarget: 8,
        messageOfLastBlock: 6,
        batchSeen: 123,
        broadcasterQueuedMessagesPos: 0,
      }),
    ).toEqual({ blockNum: 5, consensusMaxMessageCount: 9, executionSyncTarget: 8, messageOfLastBlock: 6 });
  });
});
