import { describe, expect, it, vi } from "vitest";

import type {
  IExplorerRepositories,
  IExplorerRetentionRepository,
  RetentionFloorsRecord,
  TableNumbers,
} from "../database/repositories/explorer";
import {
  META_BALANCES_COVERED_FROM,
  META_EXPLORER_PRUNE_ENABLED,
  META_EXPLORER_RETENTION_FLOORS,
  META_EXPLORER_STORAGE_FLOORS,
  parseRetentionFloors,
  parseStorageFloors,
  RETENTION_WRITE_VIEW_KEYS,
  serializeRetentionFloors,
  writeViewFromMeta,
  writeViewOf,
} from "../database/repositories/explorer";
import { META_EXPLORER_LAST_BLOCK } from "../indexers/core/CoreIndexer";
import { CoreIndexer } from "../indexers/core/CoreIndexer";
import type { IChainClient } from "../interfaces";
import type { RpcBlock } from "../types";
import { fakeClient, makeEnv, NoopLogger } from "../test/kit";
import { ExplorerPruner, reconcileRetentionFloorsAtBoot, RETENTION_CHAIN_TIME_SLACK_SEC } from "./ExplorerPruner";

/**
 * Retention floors (Explorer Plan A PR-2, design §3.6, amendment A5): the
 * pruner publishes a table's floor only after that table's own drain to its
 * cutoff completed, raises it only while the wall clock is within an hour of
 * chain time, and under one policy only ever raises it; a longer window lowers
 * it at boot, never below the storage floor and never held.
 */

const DAY = 86_400;
/** The chain these use: block N0 at ts T0, ten blocks per second (Nitro shares a second between blocks). */
const N0 = 80_000_000;
const T0 = 1_790_000_000;
const tsOf = (n: number) => T0 + Math.floor((n - N0) / 10);
const blockAt = (ts: number) => N0 + (ts - T0) * 10; // first block of second `ts`
const NOW = T0 + 20 * DAY;
const HEAD = blockAt(NOW) + 5;

const nums = (logs: number, tt: number, nt: number, tx: number): TableNumbers => ({
  logs,
  token_transfers: tt,
  native_transfers: nt,
  transactions: tx,
});

type Table = "logs" | "tokenTransfers" | "nativeTransfers" | "transactions";

/**
 * Explorer repos with a Postgres-like retention store over the meta map (the
 * real record codec), a blocks model of the chain above, and chunk results
 * per table. `indexed(n)` says whether block n has a blocks row.
 */
function fakeExplorer(opts: {
  results?: Partial<Record<Table, number[]>>;
  onChunk?: (t: Table) => void;
  indexed?: (n: number) => boolean;
  keepsFloors?: boolean;
} = {}) {
  const meta = new Map<string, string>();
  const reads = { maxNumberBefore: [] as number[], writes: 0 };
  const indexed = opts.indexed ?? (() => true);
  const table = (name: Table) => ({
    pruneOlderThanChunk: async () => {
      opts.onChunk?.(name);
      return opts.results?.[name]?.shift() ?? 0;
    },
  });
  const retention: IExplorerRetentionRepository = {
    readForWrite: async () =>
      writeViewOf(parseRetentionFloors(meta.get(META_EXPLORER_RETENTION_FLOORS)), parseStorageFloors(meta.get(META_EXPLORER_STORAGE_FLOORS))),
    readState: async () =>
      opts.keepsFloors === false
        ? null
        : {
            record: parseRetentionFloors(meta.get(META_EXPLORER_RETENTION_FLOORS)),
            storage: parseStorageFloors(meta.get(META_EXPLORER_STORAGE_FLOORS)),
          },
    writeRecord: async (r) => {
      reads.writes++;
      meta.set(META_EXPLORER_RETENTION_FLOORS, serializeRetentionFloors(r));
    },
  };
  const repos = {
    logs: table("logs"),
    tokenTransfers: table("tokenTransfers"),
    nativeTransfers: table("nativeTransfers"),
    transactions: table("transactions"),
    retention,
    blocks: {
      maxNumberBefore: async (before: number) => {
        reads.maxNumberBefore.push(before);
        // Highest INDEXED block whose ts < before.
        for (let n = blockAt(before) - 1; n >= blockAt(before) - 50_000; n--) if (indexed(n)) return n;
        return null;
      },
      tsAtOrBelow: async (n: number) => {
        for (let b = n; b >= n - 50_000; b--) if (indexed(b)) return tsOf(b);
        return null;
      },
      maxNumber: async () => HEAD,
    },
    meta: {
      get: async (key: string) => meta.get(key),
      set: async (key: string, value: string) => void meta.set(key, value),
      getNumber: async (key: string) => (meta.has(key) ? Number(meta.get(key)) : undefined),
      setNumber: async (key: string, value: number) => void meta.set(key, String(value)),
    },
  } as unknown as IExplorerRepositories;
  const record = () => parseRetentionFloors(meta.get(META_EXPLORER_RETENTION_FLOORS));
  return { repos, meta, reads, record };
}

function headClient(head = HEAD) {
  const state = { head };
  return { client: { getBlockNumber: async () => state.head } as unknown as IChainClient, state };
}

function pruner(repos: IExplorerRepositories, days = 7, txMult = 2, client = headClient().client) {
  const p = new ExplorerPruner(repos, client, days, txMult, 50_000, 30_000, new NoopLogger());
  const seam = p as unknown as { running: boolean; prune(): Promise<void> };
  seam.running = true;
  return seam;
}

async function at<T>(nowSec: number, fn: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(nowSec * 1000);
  try {
    return await fn();
  } finally {
    vi.useRealTimers();
  }
}

const baseFloorAt = (now: number, days = 7) => blockAt(now - days * DAY); // 1 + highest block below the cutoff

describe("ExplorerPruner publishes retention floors", () => {
  it("after a complete pass: each table's floor is 1 + the highest indexed block below its own cutoff", async () => {
    const f = fakeExplorer();
    f.meta.set(META_EXPLORER_LAST_BLOCK, String(HEAD));
    await at(NOW, () => pruner(f.repos).prune());

    expect(f.record()).toEqual({
      policy: { days: 7, txMult: 2 },
      cutoffs: nums(NOW - 7 * DAY, NOW - 7 * DAY, NOW - 7 * DAY, NOW - 14 * DAY),
      floors: nums(baseFloorAt(NOW), baseFloorAt(NOW), baseFloorAt(NOW), baseFloorAt(NOW, 14)),
      at: NOW,
    } satisfies RetentionFloorsRecord);
    // "max below + 1": block floor - 1 has ts below the cutoff, the floor itself does not.
    expect(tsOf(baseFloorAt(NOW) - 1)).toBeLessThan(NOW - 7 * DAY);
    expect(tsOf(baseFloorAt(NOW))).toBe(NOW - 7 * DAY);
    // One blocks seek per distinct cutoff (base, transactions).
    expect(f.reads.maxNumberBefore).toEqual([NOW - 7 * DAY, NOW - 14 * DAY]);
    // covered_from still advances exactly as before.
    expect(f.meta.get(META_BALANCES_COVERED_FROM)).toBe(String(NOW - 7 * DAY));
  });

  it("an unhealed gap just above the cutoff stays at or above the floor", async () => {
    // Blocks of the second before the cutoff are owed (not indexed): the
    // floor stops below them instead of jumping to the first indexed block
    // at/after the cutoff, so their late heal is still stored and shown.
    const cutoff = NOW - 7 * DAY;
    const gapLo = blockAt(cutoff - 1);
    const f = fakeExplorer({ indexed: (n) => n < gapLo || n >= blockAt(cutoff) });
    f.meta.set(META_EXPLORER_LAST_BLOCK, String(HEAD));
    await at(NOW, () => pruner(f.repos).prune());
    expect(f.record()?.floors.logs).toBe(gapLo);
  });

  it("a table whose drain was cut short keeps its floor; the others publish", async () => {
    const { client, state } = headClient();
    const f = fakeExplorer({
      results: { transactions: [50_000, 50_000] },
      onChunk: (t) => {
        if (t === "transactions") state.head = HEAD + 10_000; // the gate closes mid-drain
      },
    });
    f.meta.set(META_EXPLORER_LAST_BLOCK, String(HEAD));
    await at(NOW, () => pruner(f.repos, 7, 2, client).prune());
    expect(f.record()?.floors).toEqual(nums(baseFloorAt(NOW), baseFloorAt(NOW), baseFloorAt(NOW), 0));
    expect(f.record()?.cutoffs.transactions).toBe(0);
  });

  it("nothing is published when every drain was cut short (stop, switch or gate)", async () => {
    const f = fakeExplorer();
    f.meta.set(META_EXPLORER_LAST_BLOCK, String(HEAD - 900)); // 900 behind: the gate is shut
    await at(NOW, () => pruner(f.repos).prune());
    expect(f.record()).toBeUndefined();
    f.meta.set(META_EXPLORER_LAST_BLOCK, String(HEAD));
    f.meta.set("explorer:prune_enabled", "0");
    await at(NOW, () => pruner(f.repos).prune());
    expect(f.record()).toBeUndefined();
  });

  it("under one policy floors only rise, and an unchanged record is not rewritten", async () => {
    const f = fakeExplorer();
    f.meta.set(META_EXPLORER_LAST_BLOCK, String(HEAD));
    const p = pruner(f.repos);
    await at(NOW, () => p.prune());
    const first = f.record()!;
    // A clock stepped back an hour: computed floors are lower, the stored ones stay.
    await at(NOW - 3_600, () => p.prune());
    expect(f.record()).toEqual(first);
    expect(f.reads.writes).toBe(1);
    // Time moves on: they rise.
    await at(NOW + 30, () => p.prune());
    expect(f.record()!.floors.logs).toBe(first.floors.logs + 300);
    expect(f.record()!.at).toBe(NOW + 30);
  });

  it("chain-time check: a wall clock over an hour ahead of the explorer's newest block holds every floor, not the deletes", async () => {
    const f = fakeExplorer({ results: { logs: [3] } });
    const lastTs = NOW - RETENTION_CHAIN_TIME_SLACK_SEC - 1;
    f.meta.set(META_EXPLORER_LAST_BLOCK, String(blockAt(lastTs))); // the node stalled; the clock ran on
    await at(NOW, () => pruner(f.repos, 7, 2, headClient(blockAt(lastTs) + 5).client).prune());
    expect(f.record()).toBeUndefined();
    // Today's pruner ran as always (its deletes and covered_from are unchanged by PR-2).
    expect(f.meta.get(META_BALANCES_COVERED_FROM)).toBe(String(NOW - 7 * DAY));
    // Exactly an hour ahead still publishes.
    const g = fakeExplorer();
    g.meta.set(META_EXPLORER_LAST_BLOCK, String(blockAt(NOW - RETENTION_CHAIN_TIME_SLACK_SEC)));
    await at(NOW, () => pruner(g.repos, 7, 2, headClient(blockAt(NOW - 3_600) + 5).client).prune());
    expect(g.record()).toBeDefined();
  });

  it("logs a hold once when it starts and once when it ends, not every pass", async () => {
    const f = fakeExplorer();
    const lines: string[] = [];
    const logger = Object.assign(new NoopLogger(), {
      error: (m: string) => void lines.push(`error ${m}`),
      info: (m: string) => void lines.push(`info ${m}`),
      child() {
        return logger;
      },
    });
    const p = new ExplorerPruner(f.repos, headClient(blockAt(NOW - 7_200) + 5).client, 7, 2, 50_000, 30_000, logger);
    const seam = p as unknown as { running: boolean; prune(): Promise<void> };
    seam.running = true;
    f.meta.set(META_EXPLORER_LAST_BLOCK, String(blockAt(NOW - 7_200)));
    await at(NOW, () => seam.prune());
    await at(NOW + 30, () => seam.prune());
    f.meta.set(META_EXPLORER_LAST_BLOCK, String(HEAD));
    await at(NOW + 60, () => seam.prune());
    const holds = lines.filter((l) => /Retention floors (held|moving again)/.test(l));
    expect(holds).toEqual([
      "error Retention floors held: no floor rises until chain time catches up",
      "info Retention floors moving again: chain time is within bounds",
    ]);
    expect(f.record()).toBeDefined();
  });

  it("reports the hold only while no pass has been skipped since it was found (reviews dorm-1, ops-2)", async () => {
    const f = fakeExplorer();
    const stalled = blockAt(NOW - 7_200);
    const { client, state } = headClient(stalled + 5);
    const p = new ExplorerPruner(f.repos, client, 7, 2, 50_000, 30_000, new NoopLogger());
    const seam = p as unknown as { running: boolean; prune(): Promise<void> };
    seam.running = true;
    // The node stalled two hours ago and the explorer sits at its head: the pass finds the hold.
    f.meta.set(META_EXPLORER_LAST_BLOCK, String(stalled));
    await at(NOW, () => seam.prune());
    expect(p.floorStatus().held).toBe(true);
    // The node recovers and the explorer trails it by 3,000: the lag gate skips the pass, which
    // reads no chain time, so the stall's hold is not reported as though it still stood.
    state.head = HEAD;
    f.meta.set(META_EXPLORER_LAST_BLOCK, String(HEAD - 3_000));
    await at(NOW + 30, () => seam.prune());
    expect(p.floorStatus().held).toBe(false);
    // A pass that runs while chain time is still behind finds it again...
    state.head = stalled + 5;
    f.meta.set(META_EXPLORER_LAST_BLOCK, String(stalled));
    await at(NOW + 60, () => seam.prune());
    expect(p.floorStatus().held).toBe(true);
    // ...and a pass the operator's switch skips drops it the same way.
    f.meta.set(META_EXPLORER_PRUNE_ENABLED, "0");
    await at(NOW + 90, () => seam.prune());
    expect(p.floorStatus().held).toBe(false);
  });

  it("holds every floor when no committed block gives a chain time", async () => {
    const f = fakeExplorer({ indexed: () => false });
    f.meta.set(META_EXPLORER_LAST_BLOCK, String(HEAD));
    await at(NOW, () => pruner(f.repos).prune());
    expect(f.record()).toBeUndefined();
  });

  it("block-distance check: a floor closer to the head than 2 blocks a second of its window is refused", async () => {
    // A bad block timestamp: the base cutoff's floor lands just under the head.
    const f = fakeExplorer();
    const bad = f.repos.blocks.maxNumberBefore;
    f.repos.blocks.maxNumberBefore = async (before) => (before === NOW - 7 * DAY ? HEAD - 1_000 : bad(before));
    f.meta.set(META_EXPLORER_LAST_BLOCK, String(HEAD));
    await at(NOW, () => pruner(f.repos).prune());
    // Base tables refused, transactions (a sane floor) published.
    expect(f.record()?.floors).toEqual(nums(0, 0, 0, baseFloorAt(NOW, 14)));
  });

  it("a store that keeps no floors (SQLite) reads and writes nothing for them", async () => {
    const f = fakeExplorer({ keepsFloors: false });
    f.meta.set(META_EXPLORER_LAST_BLOCK, String(HEAD));
    await at(NOW, () => pruner(f.repos).prune());
    expect(f.reads.writes).toBe(0);
    expect(f.reads.maxNumberBefore).toEqual([]);
    expect(f.meta.get(META_BALANCES_COVERED_FROM)).toBe(String(NOW - 7 * DAY));
  });

  it("a shorter window raises floors only at the next complete drain under it", async () => {
    const f = fakeExplorer();
    f.meta.set(META_EXPLORER_LAST_BLOCK, String(HEAD));
    await at(NOW, () => pruner(f.repos, 7).prune());
    expect(await at(NOW, () => reconcileRetentionFloorsAtBoot(f.repos, { days: 3, txMult: 2 }, new NoopLogger()))).toBe("unchanged");
    expect(f.record()?.policy).toEqual({ days: 7, txMult: 2 });
    await at(NOW, () => pruner(f.repos, 3).prune());
    expect(f.record()?.policy).toEqual({ days: 3, txMult: 2 });
    expect(f.record()?.floors).toEqual(nums(baseFloorAt(NOW, 3), baseFloorAt(NOW, 3), baseFloorAt(NOW, 3), baseFloorAt(NOW, 6)));
  });

  it("a publish under a longer window than the record's lowers first when the boot pass did not land", async () => {
    const f = fakeExplorer();
    f.meta.set(META_EXPLORER_LAST_BLOCK, String(HEAD));
    await at(NOW, () => pruner(f.repos, 7).prune());
    await at(NOW + 60, () => pruner(f.repos, 14).prune());
    expect(f.record()?.policy).toEqual({ days: 14, txMult: 2 });
    expect(f.record()?.floors).toEqual(
      nums(baseFloorAt(NOW + 60, 14), baseFloorAt(NOW + 60, 14), baseFloorAt(NOW + 60, 14), baseFloorAt(NOW + 60, 28)),
    );
  });

  it("that lowering is not held by the chain-time check, which holds the raise alone (finding ops-1)", async () => {
    const f = fakeExplorer();
    f.meta.set(META_EXPLORER_LAST_BLOCK, String(HEAD)); // ts(HEAD) = NOW
    await at(NOW, () => pruner(f.repos, 7).prune());
    const before = f.record()!;
    // The boot pass did not land, and the node has stalled for two hours.
    const wall = NOW + 7_200;
    await at(wall, () => pruner(f.repos, 14, 2, headClient(HEAD + 2).client).prune());
    // Lowered at no more than the slack past chain time: further back than the wall clock's line.
    const lowerAt = NOW + RETENTION_CHAIN_TIME_SLACK_SEC;
    expect(f.record()).toEqual({
      policy: { days: 14, txMult: 2 },
      cutoffs: nums(lowerAt - 14 * DAY, lowerAt - 14 * DAY, lowerAt - 14 * DAY, lowerAt - 28 * DAY),
      floors: nums(baseFloorAt(lowerAt, 14), baseFloorAt(lowerAt, 14), baseFloorAt(lowerAt, 14), baseFloorAt(lowerAt, 28)),
      at: before.at,
    } satisfies RetentionFloorsRecord);
    // Chain time caught up: the next pass raises the floors to the wall clock's 14-day line.
    f.meta.set(META_EXPLORER_LAST_BLOCK, String(blockAt(wall)));
    await at(wall, () => pruner(f.repos, 14, 2, headClient(blockAt(wall) + 5).client).prune());
    expect(f.record()?.floors.logs).toBe(baseFloorAt(wall, 14));
    expect(f.record()?.at).toBe(wall);
  });
});

describe("reconcileRetentionFloorsAtBoot (amendment A5)", () => {
  async function published(days = 7, txMult = 2) {
    const f = fakeExplorer();
    f.meta.set(META_EXPLORER_LAST_BLOCK, String(HEAD));
    await at(NOW, () => pruner(f.repos, days, txMult).prune());
    return f;
  }

  it("a longer window lowers every floor to the new cutoff's, clamped at the storage floor, keeping `at`", async () => {
    const f = await published();
    const stored = f.record()!;
    f.meta.set(META_EXPLORER_STORAGE_FLOORS, JSON.stringify({ logs: baseFloorAt(NOW, 10) }));
    const outcome = await at(NOW + 120, () => reconcileRetentionFloorsAtBoot(f.repos, { days: 14, txMult: 2 }, new NoopLogger()));
    expect(outcome).toBe("lowered");
    expect(f.record()).toEqual({
      policy: { days: 14, txMult: 2 },
      cutoffs: nums(NOW + 120 - 14 * DAY, NOW + 120 - 14 * DAY, NOW + 120 - 14 * DAY, NOW + 120 - 28 * DAY),
      floors: nums(
        baseFloorAt(NOW, 10), // leaves below the storage floor are gone: clamped
        baseFloorAt(NOW + 120, 14),
        baseFloorAt(NOW + 120, 14),
        baseFloorAt(NOW + 120, 28),
      ),
      at: stored.at,
    });
  });

  it("is never held: after a node stall or a long downtime it lowers, at most an hour past chain time (finding vis-2)", async () => {
    // The explorer's newest committed block (ts NOW) is two hours old at the
    // restart. Lowering only ever lowers, so it is not held; bounded by chain
    // time, it reaches further back than the wall clock's 14-day line.
    const f = await published();
    const stored = f.record()!;
    const outcome = await at(NOW + 7_200, () => reconcileRetentionFloorsAtBoot(f.repos, { days: 14, txMult: 2 }, new NoopLogger()));
    expect(outcome).toBe("lowered");
    const lowerAt = NOW + RETENTION_CHAIN_TIME_SLACK_SEC;
    expect(f.record()).toEqual({
      policy: { days: 14, txMult: 2 },
      cutoffs: nums(lowerAt - 14 * DAY, lowerAt - 14 * DAY, lowerAt - 14 * DAY, lowerAt - 28 * DAY),
      floors: nums(baseFloorAt(lowerAt, 14), baseFloorAt(lowerAt, 14), baseFloorAt(lowerAt, 14), baseFloorAt(lowerAt, 28)),
      at: stored.at,
    } satisfies RetentionFloorsRecord);
  });

  it("retention off is never held either: every floor falls to its storage floor (finding write-1)", async () => {
    const f = await published();
    f.meta.set(META_EXPLORER_STORAGE_FLOORS, JSON.stringify({ logs: 9 }));
    expect(await at(NOW + 7_200, () => reconcileRetentionFloorsAtBoot(f.repos, { days: 0, txMult: 2 }, new NoopLogger()))).toBe("lowered");
    expect(f.record()!.floors).toEqual(nums(9, 0, 0, 0));
    expect(f.record()!.cutoffs).toEqual(nums(0, 0, 0, 0));
  });

  it("txMult 2 -> 3 lowers only the transactions floor", async () => {
    const f = await published();
    const before = f.record()!;
    expect(await at(NOW, () => reconcileRetentionFloorsAtBoot(f.repos, { days: 7, txMult: 3 }, new NoopLogger()))).toBe("lowered");
    expect(f.record()!.floors).toEqual({ ...before.floors, transactions: baseFloorAt(NOW, 21) });
  });

  it("retention off lowers every floor to its storage floor, every cutoff to 0", async () => {
    const f = await published();
    f.meta.set(META_EXPLORER_STORAGE_FLOORS, JSON.stringify({ native_transfers: 5 }));
    expect(await at(NOW, () => reconcileRetentionFloorsAtBoot(f.repos, { days: 0, txMult: 2 }, new NoopLogger()))).toBe("lowered");
    expect(f.record()!.floors).toEqual(nums(0, 0, 5, 0));
    expect(f.record()!.cutoffs).toEqual(nums(0, 0, 0, 0));
  });

  it("does nothing under the same policy, with no record, or on a store that keeps no floors", async () => {
    const f = await published();
    const writes = f.reads.writes;
    expect(await at(NOW, () => reconcileRetentionFloorsAtBoot(f.repos, { days: 7, txMult: 2 }, new NoopLogger()))).toBe("unchanged");
    expect(f.reads.writes).toBe(writes);
    expect(await reconcileRetentionFloorsAtBoot(fakeExplorer().repos, { days: 14, txMult: 2 }, new NoopLogger())).toBe("none");
    expect(await reconcileRetentionFloorsAtBoot(makeEnv().explorer, { days: 14, txMult: 2 }, new NoopLogger())).toBe("none");
  });
});

describe("end to end: heals inside an extended window are stored", () => {
  /**
   * The real CoreIndexer and pruner on SQLite, with a Postgres-like floors
   * store over its meta table whose writer view is the Postgres rule itself
   * (writeViewFromMeta over the same keys). `start()` indexes a 10-day-old
   * block and the tail (ts NOW - 1, the explorer's newest committed block),
   * then runs a 7-day pass at NOW: it deletes the old block's rows and
   * publishes the floors.
   */
  function e2e() {
    const env = makeEnv();
    const meta = env.explorer.meta;
    const retention: IExplorerRetentionRepository = {
      readForWrite: async () => {
        const values = new Map<string, string>();
        for (const key of RETENTION_WRITE_VIEW_KEYS) {
          const value = await meta.get(key);
          if (value !== undefined) values.set(key, value);
        }
        return writeViewFromMeta(values);
      },
      readState: async () => ({
        record: parseRetentionFloors(await meta.get(META_EXPLORER_RETENTION_FLOORS)),
        storage: parseStorageFloors(undefined),
      }),
      writeRecord: async (r) => meta.set(META_EXPLORER_RETENTION_FLOORS, serializeRetentionFloors(r)),
    };
    const wrap = (r: IExplorerRepositories): IExplorerRepositories =>
      new Proxy(r, {
        get(target, prop, receiver) {
          if (prop === "retention") return retention;
          if (prop === "transaction") {
            return <T>(fn: (tx: IExplorerRepositories) => Promise<T>) => target.transaction((tx) => fn(wrap(tx)));
          }
          return Reflect.get(target, prop, receiver) as unknown;
        },
      });
    const explorer = wrap(env.explorer);
    const blocks: Record<number, RpcBlock> = {};
    /** Block n on the fake chain: one native transfer. */
    const put = (n: number): number => {
      blocks[n] = {
        number: n, hash: `0xb${n.toString(16)}`, parentHash: null, timestamp: tsOf(n), miner: null,
        gasUsed: 0n, gasLimit: 0n, baseFeePerGas: null,
        transactions: [{ hash: `0x${n.toString(16)}`, from: "0x1111111111111111111111111111111111111111", to: "0x2222222222222222222222222222222222222222", value: 1n, nonce: 0, gasLimit: 21_000n, gasPrice: 1n, maxFeePerGas: null, maxPriorityFeePerGas: null, type: 0, data: "0x", index: 0 }],
      };
      return n;
    };
    const client = fakeClient({ head: HEAD, blocks });
    const indexer = new CoreIndexer(client, explorer, env.repos.tokens, {
      chainId: 4663, confirmations: 2, pollIntervalMs: 1000, maxBlocksPerTick: 8, backfillBlocks: 10,
      historyBackfillBlocks: 0, receiptConcurrency: 2, blockConcurrency: 2, maxLagBlocks: 0, resolveBytecode: false,
    }, new NoopLogger());
    (indexer as unknown as { running: boolean }).running = true;
    const tail = put(blockAt(NOW) - 10);
    /** A never-ingested block `days` old by chain time (ts(tail) = NOW - 1). */
    const old = (days: number) => put(blockAt(NOW - days * DAY));
    const nativeRows = (n: number) =>
      (env.db.db.prepare(`SELECT COUNT(*) AS c FROM native_transfers WHERE block_number = ?`).get(n) as { c: number }).c;
    /** A pruner pass; the node's head sits 2 blocks past the tail (lag 2). */
    const pass = (days: number, nowSec: number) =>
      at(nowSec, () => pruner(explorer, days, 2, fakeClient({ head: tail + 2 }) as never).prune());
    const start = async () => {
      const old10 = old(10);
      await indexer.healRange(old10, old10);
      await indexer.healRange(tail, tail);
      await meta.setNumber(META_EXPLORER_LAST_BLOCK, tail);
      await pass(7, NOW);
      expect(nativeRows(old10)).toBe(0); // today's deletes
    };
    return {
      meta,
      old,
      nativeRows,
      pass,
      start,
      heal: (n: number, nowSec: number) => at(nowSec, () => indexer.healRange(n, n)),
      /** An explorer restart under a new window: the boot reconciliation. */
      boot: (days: number, nowSec: number) =>
        at(nowSec, () => reconcileRetentionFloorsAtBoot(explorer, { days, txMult: 2 }, new NoopLogger())),
    };
  }
  async function started() {
    const e = e2e();
    await e.start();
    return e;
  }

  it("7 days: an 8-day-old heal stores nothing; after a raise to 14 days a 9-day-old one is stored", async () => {
    const e = await started();
    const old8 = e.old(8);
    await e.heal(old8, NOW);
    expect(e.nativeRows(old8)).toBe(0); // A9: older than the published cutoff, not written
    expect(await e.boot(14, NOW + 5)).toBe("lowered");
    const old9 = e.old(9);
    await e.heal(old9, NOW + 5);
    expect(e.nativeRows(old9)).toBe(1); // inside the 14-day window: stored again
  });

  it("a restart during a node stall: the raise to 14 days is not held, so a heal inside it is stored and kept (finding vis-2)", async () => {
    const e = await started();
    // The node stops producing blocks; two hours on, the explorer restarts with 14 days.
    const wall = NOW + 7_200;
    expect(await e.boot(14, wall)).toBe("lowered");
    // The healer (lag 2, its gate open) heals a 9-day-old owed block during the stall.
    const old9 = e.old(9);
    await e.heal(old9, wall);
    expect(e.nativeRows(old9)).toBe(1);
    // The pruner's passes during the stall delete by the wall clock, as today, and raise nothing.
    await e.pass(14, wall);
    expect(e.nativeRows(old9)).toBe(1);
  });

  it("a restart after a two-hour downtime with retention off: a 30-day-old heal is stored (finding write-1)", async () => {
    const e = await started();
    // The explorer was down two hours (its newest block is that old) and comes back keeping everything.
    expect(await e.boot(0, NOW + 7_200)).toBe("lowered");
    const old30 = e.old(30);
    await e.heal(old30, NOW + 7_200);
    expect(e.nativeRows(old30)).toBe(1);
  });

  it("pruning paused: an 8-day-old heal is stored, so a raise to 14 days applied before pruning resumes keeps it (finding write-2)", async () => {
    const e = await started();
    await e.meta.set(META_EXPLORER_PRUNE_ENABLED, "0"); // the operator pauses pruning
    await e.pass(7, NOW + 60); // a paused pass deletes and publishes nothing
    const old8 = e.old(8);
    await e.heal(old8, NOW + 60);
    expect(e.nativeRows(old8)).toBe(1); // as today's paused pruner keeps it
    // Retention is settled at 14 days and the explorer restarted, still paused; then pruning resumes.
    expect(await e.boot(14, NOW + 120)).toBe("lowered");
    await e.meta.set(META_EXPLORER_PRUNE_ENABLED, "1");
    await e.pass(14, NOW + 180);
    expect(e.nativeRows(old8)).toBe(1); // inside the 14-day window: kept
  });

  it("pruning paused under an unchanged window: what the pause stored goes at the first pass after it, as today", async () => {
    const e = await started();
    await e.meta.set(META_EXPLORER_PRUNE_ENABLED, "off");
    const old8 = e.old(8);
    await e.heal(old8, NOW + 60);
    expect(e.nativeRows(old8)).toBe(1);
    await e.meta.set(META_EXPLORER_PRUNE_ENABLED, "on");
    await e.pass(7, NOW + 90);
    expect(e.nativeRows(old8)).toBe(0);
    // Pruning runs again, so the floors apply to writers again.
    const older = e.old(8.5);
    await e.heal(older, NOW + 90);
    expect(e.nativeRows(older)).toBe(0);
  });
});
