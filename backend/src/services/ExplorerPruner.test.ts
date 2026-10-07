import { describe, expect, it, vi } from "vitest";

import type { PgExecutor } from "../database/PgDatabase";
import type { IExplorerRepositories } from "../database/repositories/explorer";
import { createPgExplorerRepositories, META_BALANCES_COVERED_FROM } from "../database/repositories/explorer";
import { META_EXPLORER_LAST_BLOCK } from "../indexers/core/CoreIndexer";
import type { IChainClient } from "../interfaces";
import { NoopLogger } from "../test/kit";
import { ExplorerPruner, META_EXPLORER_PRUNE_ENABLED } from "./ExplorerPruner";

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

function fakeExplorer(results: Record<Table, number[]>, onChunk?: (table: Table) => void) {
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
      onChunk?.(name);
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

/**
 * Head source for the live-lag gate. `state.head` is mutable so a test can move
 * the chain mid-drain. The pre-existing tests leave META_EXPLORER_LAST_BLOCK
 * unset — no live tail in that deployment — so the gate deliberately stays
 * open for them (the documented fail-open case).
 */
function fakeClient(head: number) {
  const state = { head };
  const client = { getBlockNumber: async () => state.head } as unknown as IChainClient;
  return { client, state };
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
      const pruner = new ExplorerPruner(repos, fakeClient(1_000).client, 7, 2, 50_000, 30_000, new NoopLogger());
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
      const pruner = new ExplorerPruner(repos, fakeClient(1_000).client, 7, 2, 50_000, 30_000, new NoopLogger());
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
    const pruner = new ExplorerPruner(repos, fakeClient(1_000).client, 0, 2, 50_000, 30_000, new NoopLogger());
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
    const pruner = new ExplorerPruner(repos, fakeClient(1_000).client, 7, 2, 50_000, 30_000, new NoopLogger());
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
      const pruner = new ExplorerPruner(repos, fakeClient(1_000).client, 7, 2, 50_000, 30_000, new NoopLogger());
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
      const pruner = new ExplorerPruner(repos, fakeClient(1_000).client, 7, 2, 50_000, 30_000, new NoopLogger());
      runnable(pruner).running = true;
      await runnable(pruner).prune();

      expect(metaStore.get(META_BALANCES_COVERED_FROM)).toBe(String(existing));
    } finally {
      vi.useRealTimers();
    }
  });

  it("skips a pass while the live tail is behind and resumes only under the floor (sticky)", async () => {
    const { repos, calls, metaStore } = fakeExplorer({
      logs: [1],
      tokenTransfers: [1],
      nativeTransfers: [1],
      transactions: [1],
    });
    const { client } = fakeClient(1_000);
    metaStore.set(META_EXPLORER_LAST_BLOCK, "100"); // 900 behind: past the 500 pause line
    const pruner = new ExplorerPruner(repos, client, 7, 2, 50_000, 30_000, new NoopLogger());
    runnable(pruner).running = true;

    await runnable(pruner).prune();
    expect(calls.order).toEqual([]); // yielded to the live tail

    // 300 behind: below the ceiling but ABOVE the 150 resume floor — a paused
    // gate stays shut, which is the whole point of hysteresis (no flapping).
    metaStore.set(META_EXPLORER_LAST_BLOCK, "700");
    await runnable(pruner).prune();
    expect(calls.order).toEqual([]);

    // 100 behind: under the floor — pruning resumes on the same instance.
    metaStore.set(META_EXPLORER_LAST_BLOCK, "900");
    await runnable(pruner).prune();
    expect(calls.order).toEqual(["logs", "tokenTransfers", "nativeTransfers", "transactions"]);

    // A FRESH pruner 300 behind is open — only crossing 500 closes the gate
    // (mirrors ExplorerGapHealer.test.ts's hysteresis scenario).
    const mid = fakeExplorer({ logs: [1], tokenTransfers: [1], nativeTransfers: [1], transactions: [1] });
    mid.metaStore.set(META_EXPLORER_LAST_BLOCK, "700");
    const midPruner = new ExplorerPruner(mid.repos, fakeClient(1_000).client, 7, 2, 50_000, 30_000, new NoopLogger());
    runnable(midPruner).running = true;
    await runnable(midPruner).prune();
    expect(mid.calls.order).toHaveLength(4);
  });

  it("a gate close mid-drain cuts the pass and never claims coverage", async () => {
    const { client, state } = fakeClient(200);
    const { repos, calls, metaStore } = fakeExplorer(
      {
        logs: [50_000, 50_000, 3],
        tokenTransfers: [1],
        nativeTransfers: [1],
        transactions: [1],
      },
      () => {
        state.head = 10_000; // the chain runs away after the first chunk
      },
    );
    metaStore.set(META_EXPLORER_LAST_BLOCK, "100"); // 100 behind: permitted at pass start
    const pruner = new ExplorerPruner(repos, client, 7, 2, 50_000, 30_000, new NoopLogger());
    runnable(pruner).running = true;
    await runnable(pruner).prune();

    // One chunk landed, then the between-chunk gate check saw 9,900 lag and cut
    // the pass — the remaining tables were never touched, and an incomplete
    // drain must NOT advance the balance-coverage watermark.
    expect(calls.order).toEqual(["logs"]);
    expect(metaStore.get(META_BALANCES_COVERED_FROM)).toBeUndefined();
  });

  it("operator meta flag pauses and resumes pruning without a restart", async () => {
    const { repos, calls, metaStore } = fakeExplorer({
      logs: [1],
      tokenTransfers: [1],
      nativeTransfers: [1],
      transactions: [1],
    });
    metaStore.set(META_EXPLORER_PRUNE_ENABLED, "0");
    const pruner = new ExplorerPruner(repos, fakeClient(1_000).client, 7, 2, 50_000, 30_000, new NoopLogger());
    runnable(pruner).running = true;
    await runnable(pruner).prune();
    expect(calls.order).toEqual([]); // paused by operator

    metaStore.set(META_EXPLORER_PRUNE_ENABLED, "1"); // toggled back on — same instance, no restart
    await runnable(pruner).prune();
    expect(calls.order).toEqual(["logs", "tokenTransfers", "nativeTransfers", "transactions"]);
  });
});

describe("ExplorerPruner over the Postgres repositories, plain and partitioned tables (Plan A PR-1)", () => {
  /**
   * The real Pg repositories over a fake executor: the relkind of each table
   * comes from `kinds`, a plain table's DELETEs report the next count queued
   * for it, and every statement is recorded.
   */
  function pgExplorer(kinds: Record<string, string>, deletes: Record<string, number[]>) {
    const statements: string[] = [];
    const exec: PgExecutor = {
      query: async <T>(text: string, params?: readonly unknown[]) => {
        statements.push(text);
        let rows: unknown[] = [];
        if (text.startsWith("SELECT relkind::text AS kind FROM pg_class")) {
          const kind = kinds[String(params?.[0])];
          rows = kind ? [{ kind }] : [];
        } else if (text.startsWith("DELETE FROM ONLY public.")) {
          const table = /^DELETE FROM ONLY public\.(\w+)/.exec(text)![1];
          rows = Array.from({ length: deletes[table]?.shift() ?? 0 }, () => ({}));
        }
        return { rows: rows as T[], rowCount: rows.length };
      },
    };
    const pg = createPgExplorerRepositories({ exec, withTransaction: (fn: (e: PgExecutor) => Promise<unknown>) => fn(exec) } as never);
    const metaStore = new Map<string, string>();
    const repos = {
      ...pg,
      meta: {
        get: async (key: string) => metaStore.get(key),
        set: async (key: string, value: string) => {
          metaStore.set(key, value);
        },
        getNumber: async (key: string) => (metaStore.has(key) ? Number(metaStore.get(key)) : undefined),
        setNumber: async (key: string, value: number) => {
          metaStore.set(key, String(value));
        },
      },
    } as IExplorerRepositories;
    return { repos, statements, metaStore };
  }

  it("partitioned tables delete nothing and count as drained; plain ones drain with ONLY deletes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(3_000_000 * 1000);
    try {
      const { repos, statements, metaStore } = pgExplorer(
        {
          "public.logs": "p",
          "public.token_transfers": "p",
          "public.native_transfers": "r",
          "public.transactions": "r",
        },
        { native_transfers: [2, 1], transactions: [0] },
      );
      const pruner = new ExplorerPruner(repos, fakeClient(1_000).client, 7, 2, 2, 30_000, new NoopLogger());
      runnable(pruner).running = true;
      await runnable(pruner).prune();

      const deletes = statements.filter((s) => s.startsWith("DELETE"));
      expect(deletes.map((s) => /^DELETE FROM ONLY public\.(\w+)/.exec(s)?.[1])).toEqual([
        "native_transfers",
        "native_transfers", // a full chunk of 2, then a short one
        "transactions",
      ]);
      // Never a DELETE without ONLY, and never against a partitioned parent.
      expect(deletes.every((s) => s.includes("WHERE ctid IN (SELECT ctid FROM ONLY public."))).toBe(true);
      // Logs and token_transfers counted as drained, so coverage advanced.
      expect(metaStore.get(META_BALANCES_COVERED_FROM)).toBe(String(3_000_000 - 7 * 86_400));
    } finally {
      vi.useRealTimers();
    }
  });

  it("re-reads the relkind before every chunk, so a table swapped mid-drain stops being deleted from", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(3_000_000 * 1000);
    try {
      const kinds: Record<string, string> = {
        "public.logs": "r",
        "public.token_transfers": "r",
        "public.native_transfers": "r",
        "public.transactions": "r",
      };
      const { repos, statements, metaStore } = pgExplorer(kinds, { logs: [2, 2, 2, 2] });
      const original = repos.logs.pruneOlderThanChunk.bind(repos.logs);
      let chunks = 0;
      repos.logs.pruneOlderThanChunk = async (cutoff, limit) => {
        const n = await original(cutoff, limit);
        if (++chunks === 1) kinds["public.logs"] = "p"; // the cutover swap lands between chunks
        return n;
      };
      const pruner = new ExplorerPruner(repos, fakeClient(1_000).client, 7, 2, 2, 30_000, new NoopLogger());
      runnable(pruner).running = true;
      await runnable(pruner).prune();

      // One full chunk before the swap; the next chunk saw 'p' and deleted nothing.
      expect(statements.filter((s) => s.startsWith("DELETE FROM ONLY public.logs"))).toHaveLength(1);
      expect(chunks).toBe(2);
      expect(metaStore.get(META_BALANCES_COVERED_FROM)).toBe(String(3_000_000 - 7 * 86_400));
    } finally {
      vi.useRealTimers();
    }
  });
});
