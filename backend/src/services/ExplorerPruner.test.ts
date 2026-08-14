import { describe, expect, it, vi } from "vitest";

import type { IExplorerRepositories } from "../database/repositories/explorer";
import { META_BALANCES_COVERED_FROM } from "../database/repositories/explorer";
import { NoopLogger } from "../test/kit";
import { ExplorerPruner } from "./ExplorerPruner";

/**
 * Retention must drain all four history tables in bounded chunks
 * (SwapPruner/AlertNotificationPruner pattern), honor the per-table windows —
 * transactions keep the multiplier, everything else the base — and stay fully
 * inert at the shipped default (EXPLORER_RETENTION_DAYS=0). Once a pass fully
 * drains the delta-feeding tables it must record the balance-coverage
 * watermark, which is what stops re-ingested pruned transfers from re-applying
 * balance deltas.
 */

/** Access the private prune/running without starting the real timers. */
function runnable(pruner: ExplorerPruner) {
  return pruner as unknown as { running: boolean; prune(): Promise<void> };
}

type Table = "logs" | "tokenTransfers" | "nativeTransfers" | "transactions";

function fakeExplorer(results: Record<Table, number[]>) {
  const calls = {
    order: [] as Table[],
    cutoffs: {} as Partial<Record<Table, number[]>>,
    chunks: [] as number[],
  };
  const metaStore = new Map<string, string>();
  const table = (name: Table) => ({
    pruneOlderThanChunk: async (cutoffTs: number, chunk: number) => {
      calls.order.push(name);
      (calls.cutoffs[name] ??= []).push(cutoffTs);
      calls.chunks.push(chunk);
      return results[name].shift() ?? 0;
    },
  });
  const repos = {
    logs: table("logs"),
    tokenTransfers: table("tokenTransfers"),
    nativeTransfers: table("nativeTransfers"),
    transactions: table("transactions"),
    meta: {
      get: async (key: string) => metaStore.get(key),
      set: async (key: string, value: string) => {
        metaStore.set(key, value);
      },
      getNumber: async (key: string) => {
        const v = metaStore.get(key);
        return v === undefined ? undefined : Number(v);
      },
      setNumber: async (key: string, value: number) => {
        metaStore.set(key, String(value));
      },
    },
  } as unknown as IExplorerRepositories;
  return { repos, calls, metaStore };
}

describe("ExplorerPruner", () => {
  it("drains each table in chunks until a short chunk, largest table first", async () => {
    // Fake ONLY Date: the drain loop yields via setImmediate between full
    // chunks, which faked timers would park forever.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(3_000_000 * 1000);
    try {
      // batchRows is 50_000: two full chunks then a short one for logs.
      const { repos, calls } = fakeExplorer({
        logs: [50_000, 50_000, 3],
        tokenTransfers: [50_000, 0],
        nativeTransfers: [4],
        transactions: [7],
      });
      const pruner = new ExplorerPruner(repos, 7, 2, 50_000, 30_000, new NoopLogger());
      runnable(pruner).running = true;
      await runnable(pruner).prune();

      // Disk-pressure order: logs (the biggest table) drains before the rest.
      expect(calls.order).toEqual([
        "logs",
        "logs",
        "logs",
        "tokenTransfers",
        "tokenTransfers",
        "nativeTransfers",
        "transactions",
      ]);
      // Every delete is bounded by the configured batch.
      expect(calls.chunks.every((c) => c === 50_000)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("prunes transactions on the multiplied window and everything else on the base", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(3_000_000 * 1000);
    try {
      const { repos, calls } = fakeExplorer({
        logs: [1],
        tokenTransfers: [1],
        nativeTransfers: [1],
        transactions: [1],
      });
      const pruner = new ExplorerPruner(repos, 7, 2, 50_000, 30_000, new NoopLogger());
      runnable(pruner).running = true;
      await runnable(pruner).prune();

      const baseCutoff = 3_000_000 - 7 * 86_400;
      const txCutoff = 3_000_000 - 14 * 86_400;
      expect(calls.cutoffs.logs).toEqual([baseCutoff]);
      expect(calls.cutoffs.tokenTransfers).toEqual([baseCutoff]);
      expect(calls.cutoffs.nativeTransfers).toEqual([baseCutoff]);
      expect(calls.cutoffs.transactions).toEqual([txCutoff]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does nothing at the shipped default (retentionDays=0)", async () => {
    const { repos, calls } = fakeExplorer({
      logs: [1],
      tokenTransfers: [1],
      nativeTransfers: [1],
      transactions: [1],
    });
    const pruner = new ExplorerPruner(repos, 0, 2, 50_000, 30_000, new NoopLogger());
    await pruner.start(); // disabled — never flips `running`
    await runnable(pruner).prune();

    expect(calls.order).toEqual([]);
    await pruner.stop();
  });

  it("stop() mid-drain halts the loop before the next chunk", async () => {
    const { repos, calls, metaStore } = fakeExplorer({
      // Full chunks forever — only stop() can end this drain.
      logs: [50_000, 50_000, 50_000, 50_000],
      tokenTransfers: [0],
      nativeTransfers: [0],
      transactions: [0],
    });
    const pruner = new ExplorerPruner(repos, 7, 2, 50_000, 30_000, new NoopLogger());
    runnable(pruner).running = true;
    const pass = runnable(pruner).prune();
    await pruner.stop();
    await pass;

    // One in-flight chunk at most after the flag flipped; the remaining tables
    // are skipped too — shutdown never waits behind a backlog.
    expect(calls.order.filter((t) => t === "logs").length).toBeLessThanOrEqual(2);
    expect(calls.order).not.toContain("transactions");
    // A pass cut short must NOT claim coverage: rows below the cutoff survive,
    // and claiming otherwise would skip balance deltas that are still provable
    // through PK novelty.
    expect(metaStore.get(META_BALANCES_COVERED_FROM)).toBeUndefined();
  });

  it("records the balance-coverage watermark once logs + token transfers fully drain", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(3_000_000 * 1000);
    try {
      const { repos, metaStore } = fakeExplorer({
        logs: [50_000, 3],
        tokenTransfers: [7],
        nativeTransfers: [0],
        transactions: [0],
      });
      const pruner = new ExplorerPruner(repos, 7, 2, 50_000, 30_000, new NoopLogger());
      runnable(pruner).running = true;
      await runnable(pruner).prune();

      // Everything below the base cutoff is deleted, so PK novelty can no
      // longer vouch for deltas there — coverage lands exactly on the cutoff.
      const baseCutoff = 3_000_000 - 7 * 86_400;
      expect(metaStore.get(META_BALANCES_COVERED_FROM)).toBe(String(baseCutoff));
    } finally {
      vi.useRealTimers();
    }
  });

  it("never moves the coverage watermark backwards", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(3_000_000 * 1000);
    try {
      const { repos, metaStore } = fakeExplorer({
        logs: [0],
        tokenTransfers: [0],
        nativeTransfers: [0],
        transactions: [0],
      });
      // As if a previous pass (or a longer clock) already covered further.
      const existing = 3_000_000 - 86_400;
      metaStore.set(META_BALANCES_COVERED_FROM, String(existing));
      const pruner = new ExplorerPruner(repos, 7, 2, 50_000, 30_000, new NoopLogger());
      runnable(pruner).running = true;
      await runnable(pruner).prune();

      expect(metaStore.get(META_BALANCES_COVERED_FROM)).toBe(String(existing));
    } finally {
      vi.useRealTimers();
    }
  });
});
