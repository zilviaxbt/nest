import { describe, expect, it } from "vitest";

import type { IChainClient } from "../interfaces";
import { NoopLogger } from "../test/kit";
import {
  FailoverChainClient,
  type FailoverChainClientOptions,
  type RpcFailoverStatus,
} from "./FailoverChainClient";

/**
 * Scriptable fake endpoint. `healthy = false` makes every call reject the way
 * a real HttpChainClient does after its retry envelope: a plain Error whose
 * message carries no revert marker (i.e. a transport-level failure).
 */
class FakeEndpoint implements IChainClient {
  public healthy = true;
  public head = 1_000;
  public calls: string[] = [];
  /** When set, the next call() rejects with this error once, then clears. */
  public nextCallError: Error | undefined;

  private async answer<T>(op: string, value: T): Promise<T> {
    this.calls.push(op);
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
