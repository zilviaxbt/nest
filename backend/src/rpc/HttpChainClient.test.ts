import { describe, expect, it } from "vitest";

import { NoopLogger } from "../test/kit";
import { HttpChainClient, type HttpChainClientOptions } from "./HttpChainClient";

/** The slice of ethers' JsonRpcProvider these tests exercise. */
interface FakeProvider {
  getBlockNumber(): Promise<number>;
  getBlock(blockNumber: number): Promise<{ timestamp: number } | null>;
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
