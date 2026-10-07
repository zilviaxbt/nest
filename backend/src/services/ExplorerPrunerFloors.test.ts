import { describe, expect, it, vi } from "vitest";

import type {
  IExplorerRepositories,
  IExplorerRetentionRepository,
  RetentionFloorsRecord,
  TableNumbers,
} from "../database/repositories/explorer";
import {
  META_BALANCES_COVERED_FROM,
  META_EXPLORER_RETENTION_FLOORS,
  META_EXPLORER_STORAGE_FLOORS,
  parseRetentionFloors,
  parseStorageFloors,
  serializeRetentionFloors,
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
 * cutoff completed, only while the wall clock is within an hour of chain
 * time, and under one policy only ever raises it; a longer window lowers it at
 * boot, never below the storage floor.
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
      "error Retention floors held: no floor moves until chain time catches up",
      "info Retention floors moving again: chain time is within bounds",
    ]);
    expect(f.record()).toBeDefined();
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

  it("a publish under a longer window than the record's lowers first when the boot pass was held", async () => {
    const f = fakeExplorer();
    f.meta.set(META_EXPLORER_LAST_BLOCK, String(HEAD));
    await at(NOW, () => pruner(f.repos, 7).prune());
    await at(NOW + 60, () => pruner(f.repos, 14).prune());
    expect(f.record()?.policy).toEqual({ days: 14, txMult: 2 });
    expect(f.record()?.floors).toEqual(
      nums(baseFloorAt(NOW + 60, 14), baseFloorAt(NOW + 60, 14), baseFloorAt(NOW + 60, 14), baseFloorAt(NOW + 60, 28)),
    );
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

  it("is held, loudly, while the wall clock is over an hour ahead of chain time", async () => {
    const f = await published();
    const stored = f.meta.get(META_EXPLORER_RETENTION_FLOORS);
    const errors: string[] = [];
    const logger = Object.assign(new NoopLogger(), { error: (m: string) => void errors.push(m) });
    const outcome = await at(NOW + RETENTION_CHAIN_TIME_SLACK_SEC + 1, () =>
      reconcileRetentionFloorsAtBoot(f.repos, { days: 14, txMult: 2 }, logger),
    );
    expect(outcome).toBe("held");
    expect(f.meta.get(META_EXPLORER_RETENTION_FLOORS)).toBe(stored);
    expect(errors.join()).toMatch(/NOT lowered/);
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

describe("end to end: a heal inside an extended window is stored once the window is raised", () => {
  it("7 days: an 8-day-old heal stores nothing; after a raise to 14 days a 9-day-old one is stored", async () => {
    // SQLite store with a Postgres-like floors store over its meta table.
    const env = makeEnv();
    const meta = env.explorer.meta;
    const retention: IExplorerRetentionRepository = {
      readForWrite: async () =>
        writeViewOf(parseRetentionFloors(await meta.get(META_EXPLORER_RETENTION_FLOORS)), parseStorageFloors(undefined)),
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
    const put = (n: number) => {
      blocks[n] = {
        number: n, hash: `0xb${n.toString(16)}`, parentHash: null, timestamp: tsOf(n), miner: null,
        gasUsed: 0n, gasLimit: 0n, baseFeePerGas: null,
        transactions: [{ hash: `0x${n.toString(16)}`, from: "0x1111111111111111111111111111111111111111", to: "0x2222222222222222222222222222222222222222", value: 1n, nonce: 0, gasLimit: 21_000n, gasPrice: 1n, maxFeePerGas: null, maxPriorityFeePerGas: null, type: 0, data: "0x", index: 0 }],
      };
    };
    const client = fakeClient({ head: HEAD, blocks });
    const indexer = new CoreIndexer(client, explorer, env.repos.tokens, {
      chainId: 4663, confirmations: 2, pollIntervalMs: 1000, maxBlocksPerTick: 8, backfillBlocks: 10,
      historyBackfillBlocks: 0, receiptConcurrency: 2, blockConcurrency: 2, maxLagBlocks: 0, resolveBytecode: false,
    }, new NoopLogger());
    (indexer as unknown as { running: boolean }).running = true;
    const nativeRows = (n: number) =>
      (env.db.db.prepare(`SELECT COUNT(*) AS c FROM native_transfers WHERE block_number = ?`).get(n) as { c: number }).c;

    const tail = blockAt(NOW) - 10;
    const old10 = blockAt(NOW - 10 * DAY);
    const old8 = blockAt(NOW - 8 * DAY);
    const old9 = blockAt(NOW - 9 * DAY);
    for (const n of [old10, tail]) put(n);
    put(old8);
    put(old9);
    await indexer.healRange(old10, old10);
    await indexer.healRange(tail, tail);
    await meta.setNumber(META_EXPLORER_LAST_BLOCK, tail);

    await at(NOW, () => pruner(explorer, 7, 2, fakeClient({ head: tail + 2 }) as never).prune());
    expect(nativeRows(old10)).toBe(0); // today's deletes
    await at(NOW, () => indexer.healRange(old8, old8));
    expect(nativeRows(old8)).toBe(0); // A9: older than the published cutoff, not written

    expect(await at(NOW + 5, () => reconcileRetentionFloorsAtBoot(explorer, { days: 14, txMult: 2 }, new NoopLogger()))).toBe("lowered");
    await at(NOW + 5, () => indexer.healRange(old9, old9));
    expect(nativeRows(old9)).toBe(1); // inside the 14-day window: stored again
  });
});
