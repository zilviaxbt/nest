import { describe, expect, it, vi } from "vitest";

import type { IExplorerRepositories } from "../../database/repositories/explorer";
import { LegacyRangeViolation, MissingPartitionError } from "../../database/repositories/explorer";
import { EXPLORER_PARTITION_MISS_KEY } from "../../monitoring/metaRecords";
import { fakeClient, makeEnv, NoopLogger } from "../../test/kit";
import type { RpcBlock, RpcReceipt } from "../../types";
import { CoreIndexer, type CoreIndexerConfig } from "./CoreIndexer";

/**
 * A window that fails on a partition gate error (Explorer Plan A, amendment
 * A8) rolls back like any failed window, is rethrown unchanged, and on the
 * way out reaches the partition manager's hook; a missing partition is also
 * stamped for the ops dashboard (design §7). The store's transaction is made
 * to fail the way the Postgres repositories surface it (typed, already
 * classified).
 */

const A = "0x1111111111111111111111111111111111111111";
const B = "0x2222222222222222222222222222222222222222";

function chain(n: number) {
  const tx = { hash: `0x${n.toString(16)}aa`, from: A, to: B, value: 1n, data: "0x", index: 0, nonce: 0, gasLimit: 21_000n, gasPrice: 1n, maxFeePerGas: null, maxPriorityFeePerGas: null, type: 0 };
  const blocks: Record<number, RpcBlock> = {
    [n]: { number: n, hash: `0xb${n}`, parentHash: `0xb${n - 1}`, timestamp: 1_700_000_000, miner: A, gasUsed: 1n, gasLimit: 1n, baseFeePerGas: 1n, transactions: [tx] },
  };
  const receipts: Record<string, RpcReceipt> = {
    [tx.hash]: { hash: tx.hash, status: 1, gasUsed: 21_000n, effectiveGasPrice: 1n, contractAddress: null, logs: [] },
  };
  return { blocks, receipts };
}

const config = (hook: CoreIndexerConfig["onPartitionError"]): CoreIndexerConfig => ({
  chainId: 4663,
  confirmations: 0,
  pollIntervalMs: 10,
  maxBlocksPerTick: 4,
  backfillBlocks: 10,
  historyBackfillBlocks: 0,
  receiptConcurrency: 1,
  blockConcurrency: 1,
  maxLagBlocks: 0,
  resolveBytecode: false,
  liveReceipts: true,
  onPartitionError: hook,
});

function failingStore(env: ReturnType<typeof makeEnv>, err: unknown): IExplorerRepositories {
  return new Proxy(env.explorer, {
    get(target, prop, receiver) {
      if (prop === "transaction") {
        return async () => {
          throw err as Error;
        };
      }
      return Reflect.get(target, prop, receiver) as unknown;
    },
  });
}

const settle = () => new Promise((r) => setImmediate(r));

describe("CoreIndexer and partition gate errors (Explorer Plan A PR-3)", () => {
  it("MissingPartitionError: rethrown unchanged, handed to the hook, stamped for the dashboard", async () => {
    const env = makeEnv();
    const err = new MissingPartitionError("logs", 96_000_005, null);
    const hook = vi.fn();
    const { blocks, receipts } = chain(96_000_005);
    const idx = new CoreIndexer(fakeClient({ head: 96_000_010, blocks, receipts }), failingStore(env, err), env.repos.tokens, config(hook), new NoopLogger());
    await expect(idx.ingestBlock(96_000_005)).rejects.toBe(err);
    await settle();
    expect(hook).toHaveBeenCalledWith(err);
    const stamp = JSON.parse((await env.explorer.meta.get(EXPLORER_PARTITION_MISS_KEY))!) as { at: number; table: string; block: number };
    expect(stamp).toMatchObject({ table: "logs", block: 96_000_005 });
    expect(Math.abs(stamp.at - Date.now())).toBeLessThan(5_000);
  });

  it("the stamp is throttled while windows keep missing; the hook is not", async () => {
    const env = makeEnv();
    const hook = vi.fn();
    const set = vi.spyOn(env.explorer.meta, "set");
    const { blocks, receipts } = chain(96_000_005);
    const idx = new CoreIndexer(
      fakeClient({ head: 96_000_010, blocks, receipts }),
      failingStore(env, new MissingPartitionError("logs", 96_000_005, null)),
      env.repos.tokens,
      config(hook),
      new NoopLogger(),
    );
    for (let i = 0; i < 3; i++) await expect(idx.ingestBlock(96_000_005)).rejects.toThrow();
    await settle();
    expect(hook).toHaveBeenCalledTimes(3);
    expect(set.mock.calls.filter(([k]) => k === EXPLORER_PARTITION_MISS_KEY)).toHaveLength(1);
  });

  it("LegacyRangeViolation reaches the hook from the heal path too, and stamps nothing", async () => {
    const env = makeEnv();
    const err = new LegacyRangeViolation("logs", "logs_legacy_range", null);
    const hook = vi.fn();
    const { blocks, receipts } = chain(84_000_010);
    const idx = new CoreIndexer(fakeClient({ head: 84_000_020, blocks, receipts }), failingStore(env, err), env.repos.tokens, config(hook), new NoopLogger());
    (idx as unknown as { running: boolean }).running = true; // healRange prepares windows only while running
    await expect(idx.healRange(84_000_010, 84_000_010)).rejects.toBe(err);
    await settle();
    expect(hook).toHaveBeenCalledWith(err);
    expect(await env.explorer.meta.get(EXPLORER_PARTITION_MISS_KEY)).toBeUndefined();
  });

  it("any other failure is untouched: no hook, no stamp", async () => {
    const env = makeEnv();
    const hook = vi.fn();
    const err = Object.assign(new Error("new row violates partition constraint"), { code: "23514" });
    const { blocks, receipts } = chain(5);
    const idx = new CoreIndexer(fakeClient({ head: 10, blocks, receipts }), failingStore(env, err), env.repos.tokens, config(hook), new NoopLogger());
    await expect(idx.ingestBlock(5)).rejects.toBe(err);
    await settle();
    expect(hook).not.toHaveBeenCalled();
    expect(await env.explorer.meta.get(EXPLORER_PARTITION_MISS_KEY)).toBeUndefined();
  });
});
