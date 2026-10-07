import { describe, expect, it, vi } from "vitest";

import type {
  DetachedLeafFacts,
  ExplorerHistoryTable,
  HistoryTableFacts,
  IExplorerPartitionAdmin,
  IExplorerRepositories,
  IPartitionMaintenanceSession,
  LeafNamedRelation,
  LeafShapeFacts,
  LeafSpec,
  PartitionChildFacts,
  RetentionFloorsRecord,
} from "../database/repositories/explorer";
import {
  EXPLORER_HISTORY_TABLES,
  LEAF_INDEXES,
  LEAF_RELOPTIONS,
  LegacyRangeViolation,
  MissingPartitionError,
  parseStorageFloors,
  parseRetentionFloors,
  PGLZ_COLUMNS,
  serializeRetentionFloors,
} from "../database/repositories/explorer";
import { META_ALERTS_NATIVE_BLOCK, META_ALERTS_TRANSFERS_BLOCK } from "../alerts/AlertsEvaluator";
import { META_REL_BLOCK } from "../indexers/core/RelationshipAggregator";
import { META_NFT_SALES_BLOCK } from "../nft/NftSaleNormalizer";
import { buildExplorerStorage } from "../monitoring/explorerStorage";
import { EXPLORER_PARTITIONS_KEY, parseExplorerPartitionsRecord } from "../monitoring/metaRecords";
import { EXPLORER_STORAGE_CAPABILITY } from "../monitoring/RoleRosterReporter";
import { NoopLogger } from "../test/kit";
import {
  CONSUMER_WATERMARKS,
  ExplorerPartitionManager,
  GUARD_ATTEMPT_MIN_INTERVAL_MS,
  insideRetireBand,
  leafViolations,
  staleCheckLevel,
  type ExplorerPartitionManagerConfig,
} from "./ExplorerPartitionManager";
import { ExplorerPruner } from "./ExplorerPruner";

/**
 * The partition manager (Explorer Plan A PR-3, design §5, §8.1) against an
 * in-memory catalog. The fake admin applies each DDL call to that catalog the
 * way PostgreSQL would and records every call, so a test can say both what
 * changed and what was never issued.
 */

const W = 1_000_000;
const T = EXPLORER_HISTORY_TABLES;
const utc = (h: number, m = 0, day = 8) => Date.UTC(2026, 9, day, h, m, 0);
const SEC = (ms: number) => Math.floor(ms / 1000);

interface FakeLeaf {
  name: string;
  lo: number; // -Infinity = MINVALUE
  hi: number;
  pending: boolean;
  rows: number;
  shape?: LeafShapeFacts;
  reloptions: string[] | null;
  xidAge: number | null;
}
interface FakeTable {
  relkind: "r" | "p" | null;
  oid: number;
  legacyRange: { c: number; validated: boolean } | null;
  tail: boolean;
  isPartition?: boolean;
  leaves: FakeLeaf[];
}
interface Detached {
  name: string;
  relkind: string;
  isPartition: boolean;
  upperLimit: number | null;
}

function goodShape(table: ExplorerHistoryTable, name: string): LeafShapeFacts {
  return {
    indexes: LEAF_INDEXES[table].map((s) => ({
      name: `${name}_${s.suffix}`,
      am: "btree",
      primary: s.primary,
      unique: s.primary,
      valid: true,
      columns: s.columns,
      ascending: true,
      hasExpressions: false,
      partial: s.where !== null,
      gasUsedIsNullPredicate: s.where !== null,
    })),
    compression: Object.fromEntries(PGLZ_COLUMNS[table].map((c) => [c, "p"])),
  };
}
const GOOD_OPTS = Object.entries(LEAF_RELOPTIONS).map(([k, v]) => `${k}=${v}`);

class FakeCatalog {
  tables = {} as Record<ExplorerHistoryTable, FakeTable>;
  others: LeafNamedRelation[] = [];
  detached: Detached[] = [];
  strayRows = new Map<string, number>();
  calls: string[] = [];
  /** Per-call overrides: return a value, or throw. */
  detachOutcome: "detached" | "pending" = "detached";
  finalizeOutcome: "detached" | "timeout" = "detached";
  oldTransactions = false;
  oldLockHolders = false;
  wraparound = false;
  dump = false;
  db = "nest";
  /** What a stale-CHECK drop meets: "timeout" stands for a lock holder it cannot pass (pg_dump, a long transaction). */
  guardOutcome: "dropped" | "timeout" = "dropped";
  /** Set: the maintenance session cannot be had at all (a pool acquire timeout). */
  maintenanceError: string | null = null;
  crash: string | null = null;
  /** Set by a crash step that stands for the process dying: every later meta write fails. */
  dead = false;
  constructor() {
    T.forEach((t, i) => (this.tables[t] = { relkind: "r", oid: 100 + i, legacyRange: null, tail: false, leaves: [] }));
  }
  plain(): this {
    return this;
  }
  partitioned(t: ExplorerHistoryTable, leaves: Array<[number, number, string?]>): this {
    const tab = this.tables[t];
    tab.relkind = "p";
    tab.legacyRange = null;
    tab.leaves = leaves.map(([lo, hi, name]) => this.leaf(t, lo, hi, name));
    return this;
  }
  leaf(t: ExplorerHistoryTable, lo: number, hi: number, name?: string): FakeLeaf {
    const n = name ?? (lo === -Infinity ? `${t}_legacy` : `${t}_p${String(lo / W).padStart(4, "0")}`);
    const regular = /_p\d{4}$/.test(n);
    return { name: n, lo, hi, pending: false, rows: 1, shape: regular ? goodShape(t, n) : undefined, reloptions: regular ? [...GOOD_OPTS] : null, xidAge: 1000 };
  }
  allPartitioned(leaves: Array<[number, number, string?]>): this {
    for (const t of T) this.partitioned(t, leaves);
    return this;
  }
  oidOf(name: string): number {
    let h = 0;
    for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) % 100000;
    return 1000 + h;
  }
  facts(t: ExplorerHistoryTable): HistoryTableFacts {
    const tab = this.tables[t];
    return {
      table: t,
      oid: tab.relkind === null ? null : tab.oid,
      relkind: tab.relkind,
      isPartition: tab.isPartition === true,
      legacyRange: tab.legacyRange ? { oid: tab.oid + 50, validated: tab.legacyRange.validated } : null,
      tailExists: tab.tail,
      children:
        tab.relkind === "p"
          ? tab.leaves.map((l): PartitionChildFacts => ({
              name: l.name,
              oid: this.oidOf(l.name),
              relkind: "r",
              pending: l.pending,
              bound: { kind: "range", lo: l.lo, hi: l.hi },
              tuples: l.rows,
              xidAge: l.xidAge,
              reloptions: l.reloptions,
            }))
          : [],
    };
  }
  findLeaf(name: string): { t: ExplorerHistoryTable; l: FakeLeaf } | null {
    for (const t of T) {
      const l = this.tables[t].leaves.find((x) => x.name === name);
      if (l) return { t, l };
    }
    return null;
  }
  maybeCrash(step: string): void {
    if (this.crash === step) {
      this.crash = null;
      throw new Error(`crash at ${step}`);
    }
  }
  admin(): IExplorerPartitionAdmin {
    const session: IPartitionMaintenanceSession = {
      currentDatabase: async () => (this.calls.push("currentDatabase"), this.db),
      readCatalog: async () => {
        this.calls.push("readCatalog");
        return { tables: Object.fromEntries(T.map((t) => [t, this.facts(t)])) as never, others: [...this.others] };
      },
      readLegacyRangeLimit: async (t) => (this.calls.push(`readLegacyRangeLimit:${t}`), this.tables[t].legacyRange?.c ?? null),
      readLeafShapes: async (oids) => {
        this.calls.push("readLeafShapes");
        const out = new Map<number, LeafShapeFacts>();
        for (const t of T) for (const l of this.tables[t].leaves) if (oids.includes(this.oidOf(l.name)) && l.shape) out.set(this.oidOf(l.name), l.shape);
        return out;
      },
      createLeaf: async (spec: LeafSpec) => {
        this.calls.push(`createLeaf:${spec.name}`);
        this.maybeCrash(`createLeaf:${spec.name}`);
        const tab = this.tables[spec.table];
        tab.leaves.push({ ...this.leaf(spec.table, spec.lo ?? -Infinity, spec.hi, spec.name), rows: 0 });
      },
      dropStrayLeaf: async (name) => {
        this.calls.push(`dropStrayLeaf:${name}`);
        if ((this.strayRows.get(name) ?? 0) > 0) return "not-empty";
        this.others = this.others.filter((o) => o.name !== name);
        return "dropped";
      },
      dumpSessionActive: async () => (this.calls.push("dumpSessionActive"), this.dump),
      oldLockHolders: async (rels) => (this.calls.push(`oldLockHolders:${rels.join(",")}`), this.oldLockHolders),
      wraparoundVacuumRunning: async (leaf) => (this.calls.push(`wraparound:${leaf}`), this.wraparound),
      oldTransactions: async () => (this.calls.push("oldTransactions"), this.oldTransactions),
      detachConcurrently: async (t, leaf) => {
        this.calls.push(`detachConcurrently:${leaf}`);
        this.maybeCrash(`detach-before:${leaf}`);
        const tab = this.tables[t];
        const l = tab.leaves.find((x) => x.name === leaf)!;
        if (this.detachOutcome === "pending") {
          l.pending = true;
          this.maybeCrash(`detach-pending:${leaf}`);
          return "pending";
        }
        tab.leaves = tab.leaves.filter((x) => x !== l);
        this.detached.push({ name: leaf, relkind: "r", isPartition: false, upperLimit: l.hi });
        if (this.crash === `die-after:${leaf}`) {
          this.crash = null;
          this.dead = true;
          throw new Error("process died");
        }
        this.maybeCrash(`detach-after:${leaf}`);
        return "detached";
      },
      finalizeDetach: async (t, leaf) => {
        this.calls.push(`finalizeDetach:${leaf}`);
        if (this.finalizeOutcome === "timeout") return "timeout";
        const tab = this.tables[t];
        const l = tab.leaves.find((x) => x.name === leaf)!;
        tab.leaves = tab.leaves.filter((x) => x !== l);
        this.detached.push({ name: leaf, relkind: "r", isPartition: false, upperLimit: l.hi });
        return "detached";
      },
      detachedLeafFacts: async (name): Promise<DetachedLeafFacts | null> => {
        this.calls.push(`detachedLeafFacts:${name}`);
        const d = this.detached.find((x) => x.name === name);
        if (d) return { oid: this.oidOf(name), relkind: d.relkind, isPartition: d.isPartition, upperLimit: d.upperLimit };
        return this.findLeaf(name) ? { oid: this.oidOf(name), relkind: "r", isPartition: true, upperLimit: null } : null;
      },
      dropDetachedLeaf: async (name, max) => {
        this.calls.push(`dropDetachedLeaf:${name}:${max}`);
        const d = this.detached.find((x) => x.name === name);
        if (!d || d.isPartition || d.relkind !== "r" || d.upperLimit === null || d.upperLimit > max) return "refused";
        this.detached = this.detached.filter((x) => x !== d);
        return "dropped";
      },
      dropLegacyRange: async (t, oid) => {
        this.calls.push(`dropLegacyRange:${t}`);
        if (this.guardOutcome === "timeout") return "timeout";
        const tab = this.tables[t];
        if (tab.oid !== oid || tab.relkind !== "r" || !tab.legacyRange) return "changed";
        tab.legacyRange = null;
        return "dropped";
      },
      leafSizes: async (tables) => {
        this.calls.push(`leafSizes:${tables.join(",")}`);
        const m = new Map<string, number>();
        for (const t of tables) for (const l of this.tables[t].leaves) if (!l.pending) m.set(l.name, 1000);
        return m;
      },
    };
    return {
      withMaintenance: async (fn) => {
        this.calls.push("lock");
        if (this.maintenanceError) throw new Error(this.maintenanceError);
        return { ran: true, value: await fn(session) };
      },
    };
  }
  ddl(): string[] {
    return this.calls.filter((c) => /^(createLeaf|dropStrayLeaf|detachConcurrently|finalizeDetach|dropDetachedLeaf|dropLegacyRange)/.test(c));
  }
}

interface WorldOpts {
  head?: number | "throw";
  lastBlock?: number;
  clock?: number;
  config?: Partial<ExplorerPartitionManagerConfig>;
  tsAtOrBelow?: (n: number) => number | null;
  /** blocks.maxNumberBefore, for the real ExplorerPruner beside the manager. */
  maxNumberBefore?: (cutoff: number) => number | null;
  dexBehind?: boolean;
  floors?: Partial<Record<ExplorerHistoryTable, number>>;
  floorsAt?: number;
  storage?: Partial<Record<ExplorerHistoryTable, number>>;
}

function world(cat: FakeCatalog, o: WorldOpts = {}) {
  const meta = new Map<string, string>();
  const writes: string[] = [];
  const chain = { head: o.head ?? 82_300_000 };
  const clock = { ms: o.clock ?? utc(13) };
  if (o.lastBlock !== undefined || typeof chain.head === "number") {
    meta.set("explorerLastBlock", String(o.lastBlock ?? (typeof chain.head === "number" ? chain.head : 0)));
  }
  const setFloors = (floors: Partial<Record<ExplorerHistoryTable, number>>, at: number) => {
    const nowSec = SEC(clock.ms);
    const rec: RetentionFloorsRecord = {
      policy: { days: 7, txMult: 2 },
      cutoffs: { logs: nowSec - 7 * 86_400, token_transfers: nowSec - 7 * 86_400, native_transfers: nowSec - 7 * 86_400, transactions: nowSec - 14 * 86_400 },
      floors: { logs: 0, token_transfers: 0, native_transfers: 0, transactions: 0, ...floors },
      at,
    };
    meta.set("explorer:retention_floors", serializeRetentionFloors(rec));
  };
  if (o.floors) setFloors(o.floors, o.floorsAt ?? SEC(clock.ms) - 1_200);
  if (o.storage) meta.set("explorer:storage_floors", JSON.stringify(o.storage));
  const blocksMax = vi.fn(async () => (typeof chain.head === "number" ? chain.head : null));
  const repos = {
    partitions: cat.admin(),
    meta: {
      get: async (k: string) => meta.get(k),
      set: async (k: string, v: string) => {
        if (cat.dead) throw new Error("process is dead");
        writes.push(k);
        meta.set(k, v);
        if (k === EXPLORER_PARTITIONS_KEY) cat.calls.push(`record:${(JSON.parse(v) as { tables: Record<string, { detached: Array<{ leaf: string; state: string }> }> }).tables.logs?.detached.map((d) => `${d.leaf}=${d.state}`).join(",") ?? ""}`);
      },
      getNumber: async (k: string) => (meta.has(k) ? Number(meta.get(k)) : undefined),
      setNumber: async (k: string, v: number) => void meta.set(k, String(v)),
    },
    retention: {
      readState: async () => ({
        record: parseRetentionFloors(meta.get("explorer:retention_floors")),
        storage: parseStorageFloors(meta.get("explorer:storage_floors")),
      }),
      writeRecord: async (r: RetentionFloorsRecord) => void meta.set("explorer:retention_floors", serializeRetentionFloors(r)),
    },
    blocks: {
      maxNumber: blocksMax,
      tsAtOrBelow: vi.fn(async (n: number) => (o.tsAtOrBelow ? o.tsAtOrBelow(n) : SEC(clock.ms) - 30 * 86_400)),
      maxNumberBefore: async (cutoff: number) => o.maxNumberBefore?.(cutoff) ?? null,
    },
    // Partitioned tables: every prune chunk deletes nothing, so every drain completes.
    logs: { pruneOlderThanChunk: async () => 0 },
    tokenTransfers: { pruneOlderThanChunk: async () => 0 },
    nativeTransfers: { pruneOlderThanChunk: async () => 0 },
    transactions: { pruneOlderThanChunk: async () => 0 },
  } as unknown as IExplorerRepositories;
  const getBlockNumber = vi.fn(async () => {
    if (chain.head === "throw") throw new Error("rpc down");
    return chain.head;
  });
  const config: ExplorerPartitionManagerConfig = {
    enabled: true,
    ahead: 3,
    tickMs: 300_000,
    retireWindowUtc: { startHour: 12, endHour: 20 },
    consumerHoldHours: 72,
    retentionDays: 7,
    txRetentionMultiplier: 2,
    ...o.config,
  };
  const logs: string[] = [];
  const logger = Object.assign(new NoopLogger(), {
    warn: (m: string) => void logs.push(`warn ${m}`),
    error: (m: string) => void logs.push(`error ${m}`),
    info: (m: string) => void logs.push(`info ${m}`),
    child() {
      return this;
    },
  });
  const make = () =>
    new ExplorerPartitionManager({
      repos,
      client: { getBlockNumber } as never,
      config,
      logger,
      dexLiveTailBehind: async () => o.dexBehind ?? false,
      prunerFloorStatus: () => ({ held: false, refused: [] }),
      now: () => clock.ms,
    });
  const mgr = make();
  const rec = () => parseExplorerPartitionsRecord(meta.get(EXPLORER_PARTITIONS_KEY));
  return { mgr, make, meta, writes, chain, clock, repos, getBlockNumber, blocksMax, rec, logs, setFloors, cat };
}

const names = (cat: FakeCatalog, t: ExplorerHistoryTable) => cat.tables[t].leaves.map((l) => l.name + (l.pending ? "*" : ""));

/* ------------------------------------------------------------------ */

describe("dormant on today's plain store", () => {
  it("all four tables plain, no legacy_range: one catalog read, no DDL, no head read, no size call", async () => {
    const cat = new FakeCatalog();
    const w = world(cat);
    await w.mgr.ensureAheadAtBoot();
    await w.mgr.tick();
    expect(cat.calls.filter((c) => c !== "lock" && !c.startsWith("record:"))).toEqual(["readCatalog", "readCatalog"]);
    expect(w.getBlockNumber).not.toHaveBeenCalled();
    expect(w.blocksMax).not.toHaveBeenCalled();
    const rec = w.rec();
    expect(rec && Object.values(rec.tables).map((t) => t.mode)).toEqual(["plain", "plain", "plain", "plain"]);
    expect(rec?.enabled).toBe(true);
    expect(w.meta.has("explorer:storage_floors")).toBe(false);
  });

  it("an SQLite store has no partition seam: nothing runs", async () => {
    const cat = new FakeCatalog();
    const w = world(cat);
    (w.repos as { partitions?: unknown }).partitions = undefined;
    const mgr = w.make();
    expect(mgr.available).toBe(false);
    await mgr.ensureAheadAtBoot();
    await mgr.tick();
    expect(cat.calls).toEqual([]);
  });
});

describe("create-ahead (design §5.3)", () => {
  it("a fresh store gets <t>_base below ⌊head/W⌋·W and leaves up to (⌊head/W⌋ + 1 + AHEAD)·W", async () => {
    const cat = new FakeCatalog();
    for (const t of T) cat.partitioned(t, []);
    const w = world(cat, { head: 82_300_000 });
    await w.mgr.ensureAheadAtBoot();
    for (const t of T) {
      expect(names(cat, t)).toEqual([`${t}_base`, `${t}_p0082`, `${t}_p0083`, `${t}_p0084`, `${t}_p0085`]);
      expect(cat.tables[t].leaves[0]).toMatchObject({ lo: -Infinity, hi: 82_000_000 });
    }
    const rec = w.rec();
    expect(rec?.tables.logs).toMatchObject({ mode: "partitioned", leaves: 5, lowestLo: null, highestHi: 86_000_000, runwayBlocks: 3_700_000 });
    expect(rec?.recentEvents.filter((e) => e.action === "create")).toHaveLength(20);
  });

  it("a swapped store extends contiguously from legacy's C; runway stays 3-4 leaves at any hour", async () => {
    const cat = new FakeCatalog().allPartitioned([[-Infinity, 84_000_000]]);
    const w = world(cat, { head: 82_300_000, clock: utc(23) });
    await w.mgr.tick();
    expect(names(cat, "logs")).toEqual(["logs_legacy", "logs_p0084", "logs_p0085"]);
    w.chain.head = 85_999_999;
    await w.mgr.tick();
    expect(names(cat, "logs").slice(-3)).toEqual(["logs_p0086", "logs_p0087", "logs_p0088"]);
    expect(w.rec()?.tables.logs.runwayBlocks).toBe(89_000_000 - 85_999_999);
  });

  it("at most six leaves per table per tick, the rest next tick", async () => {
    const cat = new FakeCatalog().allPartitioned([[-Infinity, 84_000_000], [84e6, 85e6], [85e6, 86e6], [86e6, 87e6], [87e6, 88e6], [88e6, 89e6]]);
    const w = world(cat, { head: 92_500_000 });
    await w.mgr.tick();
    expect(cat.ddl().filter((c) => c.startsWith("createLeaf:logs_"))).toEqual(
      ["0089", "0090", "0091", "0092", "0093", "0094"].map((n) => `createLeaf:logs_p${n}`),
    );
    await w.mgr.tick();
    expect(names(cat, "logs").at(-1)).toBe("logs_p0095");
  });

  it("the cap holds on a fresh store too: six leaves per tick, with or without a base", async () => {
    const cat = new FakeCatalog();
    for (const t of T) cat.partitioned(t, []);
    const w = world(cat, { head: 82_300_000, config: { ahead: 12 }, storage: { logs: 82_000_000 } });
    await w.mgr.tick();
    expect(names(cat, "transactions")).toEqual(["transactions_base", ...[82, 83, 84, 85, 86, 87].map((n) => `transactions_p00${n}`)]);
    // logs' storage floor sits at 82M: no base, and still six leaves, not seven
    expect(names(cat, "logs")).toEqual([82, 83, 84, 85, 86, 87].map((n) => `logs_p00${n}`));
    await w.mgr.tick();
    expect(names(cat, "logs").at(-1)).toBe("logs_p0093");
  });

  it("extending from a highest bound below the floors skips the leaves wholly under them", async () => {
    // Legacy ends at 84M, no leaf above it yet, the head at 87M and every floor at 86.5M (a long outage).
    const cat = new FakeCatalog().allPartitioned([[-Infinity, 84e6]]);
    const w = world(cat, { head: 87_000_000, clock: utc(21), storage: { logs: 86_500_000 }, floors: { logs: 86_500_000 } });
    await w.mgr.tick();
    expect(names(cat, "logs")).toEqual(["logs_legacy", "logs_p0086", "logs_p0087", "logs_p0088", "logs_p0089", "logs_p0090"]);
  });

  it("never a leaf wholly below the storage or the retention floor; no base under a floor", async () => {
    const cat = new FakeCatalog();
    for (const t of T) cat.partitioned(t, []);
    const w = world(cat, { head: 82_300_000, storage: { logs: 83_000_000 }, floors: { transactions: 82_500_000 } });
    await w.mgr.tick();
    expect(names(cat, "logs")).toEqual(["logs_p0083", "logs_p0084", "logs_p0085"]);
    // base [MINVALUE, 82M) lies wholly below the 82.5M retention floor; p0082 does not
    expect(names(cat, "transactions")).toEqual(["transactions_p0082", "transactions_p0083", "transactions_p0084", "transactions_p0085"]);
    expect(names(cat, "token_transfers")[0]).toBe("token_transfers_base");
  });

  it("inside 00:30-05:45Z it acts only below 1.5 leaves of runway", async () => {
    const cat = new FakeCatalog().allPartitioned([[-Infinity, 84e6], [84e6, 85e6], [85e6, 86e6], [86e6, 87e6]]);
    const w = world(cat, { head: 84_050_000, clock: utc(2) });
    await w.mgr.tick();
    expect(cat.ddl()).toEqual([]); // runway 2.95 leaves
    w.chain.head = 85_600_000; // runway 1.4 leaves
    await w.mgr.tick();
    expect(names(cat, "logs").slice(-2)).toEqual(["logs_p0087", "logs_p0088"]);
    w.clock.ms = utc(6); // outside the dump window: normal create-ahead
    w.chain.head = 86_100_000;
    await w.mgr.tick();
    expect(names(cat, "logs").at(-1)).toBe("logs_p0089");
  });

  it("a missing middle leaf above the floors is recreated and reported critical", async () => {
    const cat = new FakeCatalog().allPartitioned([[-Infinity, 84e6], [84e6, 85e6], [86e6, 87e6], [87e6, 88e6]]);
    const w = world(cat, { head: 84_300_000 });
    await w.mgr.tick();
    expect(names(cat, "logs")).toContain("logs_p0085");
    expect(w.rec()?.tables.logs.violations).toEqual([expect.stringContaining("missing leaf logs_p0085")]);
    await w.mgr.tick();
    expect(w.rec()?.tables.logs.violations).toEqual([]);
  });

  it("a leaf's name held by an empty unattached table is dropped and recreated; a non-empty one stops the table", async () => {
    const cat = new FakeCatalog().allPartitioned([[-Infinity, 84e6]]);
    cat.others.push({ name: "logs_p0084", oid: 5, relkind: "r", isPartition: false, parent: null });
    cat.others.push({ name: "token_transfers_p0084", oid: 6, relkind: "r", isPartition: false, parent: null });
    cat.strayRows.set("token_transfers_p0084", 3);
    const w = world(cat, { head: 82_300_000 });
    await w.mgr.tick();
    expect(cat.ddl().filter((c) => c.includes("logs_p0084"))).toEqual(["dropStrayLeaf:logs_p0084", "createLeaf:logs_p0084"]);
    expect(cat.ddl().filter((c) => c.includes("token_transfers_"))).toEqual(["dropStrayLeaf:token_transfers_p0084"]);
    expect(names(cat, "token_transfers")).toEqual(["token_transfers_legacy"]);
    expect(w.rec()?.recentEvents.some((e) => e.action === "create-blocked" && e.leaf === "token_transfers_p0084")).toBe(true);
  });

  it("a misaligned highest bound is a violation and nothing is stacked on it", async () => {
    const cat = new FakeCatalog().allPartitioned([[-Infinity, 84_500_000]]);
    const w = world(cat, { head: 82_300_000 });
    await w.mgr.tick();
    expect(cat.ddl()).toEqual([]);
    expect(w.rec()?.tables.logs.violations).toEqual([expect.stringContaining("not a multiple of the leaf width")]);
  });

  it("an RPC failure is tolerated: the head is the larger of explorerLastBlock and MAX(blocks.number)", async () => {
    const cat = new FakeCatalog().allPartitioned([[-Infinity, 84e6]]);
    const w = world(cat, { head: "throw", lastBlock: 83_100_000 });
    w.blocksMax.mockResolvedValue(83_200_000);
    await w.mgr.tick();
    expect(names(cat, "logs").at(-1)).toBe("logs_p0086");
  });

  it("EXPLORER_PARTITION_MANAGER_ENABLED=false: observe and report only, no DDL of any kind", async () => {
    const cat = new FakeCatalog().allPartitioned([[-Infinity, 84e6]]);
    cat.tables.logs.relkind = "r";
    cat.tables.logs.leaves = [];
    cat.tables.logs.legacyRange = { c: 82_310_000, validated: true };
    const w = world(cat, { head: 82_300_000, config: { enabled: false }, floors: { transactions: 90e6 } });
    await w.mgr.tick();
    expect(cat.ddl()).toEqual([]);
    expect(w.rec()).toMatchObject({ enabled: false });
    expect(w.rec()?.tables.logs.staleCheck?.level).toBe("drop");
  });

  it("a copy-back's name space (<t>_tail exists) is never created into, and its children are reported", async () => {
    const cat = new FakeCatalog().allPartitioned([[-Infinity, 84e6]]);
    cat.tables.logs.tail = true;
    cat.others.push({ name: "logs_p0090", oid: 7, relkind: "r", isPartition: true, parent: "logs_tail" });
    const w = world(cat, { head: 82_300_000 });
    await w.mgr.tick();
    expect(cat.ddl().some((c) => c.includes("logs_"))).toBe(false);
    expect(w.rec()?.tables.logs.copyback).toEqual(["logs_p0090"]);
  });

  it("the test-only width is honoured on a *_rehearsal database only", async () => {
    const a = new FakeCatalog();
    for (const t of T) a.partitioned(t, []);
    a.db = "nest_rehearsal";
    const wa = world(a, { head: 4_030_000, config: { partitionBlocksOverride: 50_000 } });
    await wa.mgr.tick();
    expect(names(a, "logs")).toEqual(["logs_base", "logs_p0080", "logs_p0081", "logs_p0082", "logs_p0083"]);
    const b = new FakeCatalog();
    for (const t of T) b.partitioned(t, []);
    const wb = world(b, { head: 4_030_000, config: { partitionBlocksOverride: 50_000 } });
    await wb.mgr.tick();
    expect(names(b, "logs")).toEqual(["logs_base", "logs_p0004", "logs_p0005", "logs_p0006", "logs_p0007"]);
    expect(wb.logs.some((l) => l.includes("ignored"))).toBe(true);
  });
});

describe("in-process triggers (design §3.2, amendment A8)", () => {
  it("MissingPartitionError creates ahead at once; a storm of them runs one pass per 5 s", async () => {
    const cat = new FakeCatalog().allPartitioned([[-Infinity, 84e6]]);
    const w = world(cat, { head: 82_300_000 });
    const err = new MissingPartitionError("logs", 84_000_001, null);
    w.mgr.onPartitionError(err);
    w.mgr.onPartitionError(err);
    w.mgr.onPartitionError(err);
    await w.mgr.tick(); // waits for the queued work
    expect(cat.ddl().filter((c) => c === "createLeaf:logs_p0084")).toHaveLength(1);
    expect(cat.calls.filter((c) => c === "lock").length).toBeLessThanOrEqual(2);
  });

  it("a drop the lock cannot get is attempted once per GUARD_ATTEMPT_MIN_INTERVAL_MS outside the tick; every tick still tries (reviews mgr-3, ops-5)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const t0 = utc(3); // inside the dump window: pg_dump holds ACCESS SHARE on logs, so no drop can be granted
      vi.setSystemTime(t0);
      const cat = new FakeCatalog();
      cat.tables.logs.legacyRange = { c: 82_200_000, validated: true }; // the head has passed C
      cat.guardOutcome = "timeout";
      const w = world(cat, { head: 82_300_000, clock: t0 });
      const settle = async () => {
        const m = w.mgr as unknown as { inflight: Promise<void> | null };
        while (m.inflight) await m.inflight;
      };
      const violation = new LegacyRangeViolation("logs", "logs_legacy_range", null);
      // Live windows retry every 3 s and each one hits the CHECK.
      for (let i = 0; i < 10; i++) {
        vi.setSystemTime(t0 + i * 3_000);
        w.mgr.onPartitionError(violation);
        await settle();
      }
      expect(cat.ddl()).toEqual(["dropLegacyRange:logs"]);
      // A pass a missing partition starts is paced the same way, though the distance alone says drop.
      vi.setSystemTime(t0 + 40_000);
      w.mgr.onPartitionError(new MissingPartitionError("transactions", 82_300_001, null));
      await settle();
      expect(cat.ddl()).toEqual(["dropLegacyRange:logs"]);
      // After the interval the next failure tries again; the regular tick always does.
      vi.setSystemTime(t0 + GUARD_ATTEMPT_MIN_INTERVAL_MS + 1);
      w.mgr.onPartitionError(violation);
      await settle();
      expect(cat.ddl()).toEqual(["dropLegacyRange:logs", "dropLegacyRange:logs"]);
      await w.mgr.tick();
      expect(cat.ddl()).toHaveLength(3);
      expect(w.rec()?.recentEvents.filter((e) => e.action === "drop-check-timeout")).toHaveLength(3);
      // The holder gone, the next attempt drops the CHECK.
      cat.guardOutcome = "dropped";
      vi.setSystemTime(t0 + 2 * GUARD_ATTEMPT_MIN_INTERVAL_MS + 2);
      w.mgr.onPartitionError(violation);
      await settle();
      expect(cat.tables.logs.legacyRange).toBeNull();
      // A drop that went through paces nothing: a CHECK added again a second later goes at once.
      cat.tables.logs.legacyRange = { c: 82_200_000, validated: false };
      vi.setSystemTime(t0 + 2 * GUARD_ATTEMPT_MIN_INTERVAL_MS + 1_002);
      w.mgr.onPartitionError(violation);
      await settle();
      expect(cat.tables.logs.legacyRange).toBeNull();
      expect(cat.ddl()).toHaveLength(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it("LegacyRangeViolation drops that table's stale CHECK at once, whatever the distance, and only that table's", async () => {
    const cat = new FakeCatalog();
    cat.tables.logs.legacyRange = { c: 83_500_000, validated: false }; // 1.2M ahead: no action by distance
    cat.tables.transactions.legacyRange = { c: 83_500_000, validated: false };
    const w = world(cat, { head: 82_300_000 });
    w.mgr.onPartitionError(new LegacyRangeViolation("logs", "logs_legacy_range", null));
    await w.mgr.tick();
    expect(cat.ddl()).toEqual(["dropLegacyRange:logs"]);
    expect(cat.tables.transactions.legacyRange).not.toBeNull();
  });
});

describe("the stale-CHECK guard (design §2.8, amendment A1)", () => {
  it.each([
    [700_000, "none", false],
    [550_000, "warn", false],
    [250_000, "critical", false],
    [100_000, "drop", true],
    [-5_000, "drop", true],
  ] as const)("(a) a constrained plain table at C - head = %d: %s", async (d, level, dropped) => {
    const head = 82_300_000;
    const cat = new FakeCatalog();
    cat.tables.native_transfers.legacyRange = { c: head + d, validated: true };
    const w = world(cat, { head, clock: utc(3) }); // inside the dump window: the drop still happens
    await w.mgr.tick();
    expect(staleCheckLevel(d)).toBe(level);
    expect(cat.ddl()).toEqual(dropped ? ["dropLegacyRange:native_transfers"] : []);
    if (!dropped) expect(w.rec()?.tables.native_transfers.staleCheck).toMatchObject({ c: head + d, distance: d, level });
  });

  it("only a plain, non-partition public.<t> is ever guarded: a CHECK on a partitioned parent or on a partition is left alone", async () => {
    const cat = new FakeCatalog().allPartitioned([[-Infinity, 84e6], [84e6, 85e6], [85e6, 86e6]]);
    cat.tables.logs.legacyRange = { c: 82_310_000, validated: true }; // on the partitioned parent itself
    cat.tables.transactions.relkind = "r";
    cat.tables.transactions.leaves = [];
    cat.tables.transactions.isPartition = true; // public.transactions attached somewhere
    cat.tables.transactions.legacyRange = { c: 82_310_000, validated: true };
    const w = world(cat, { head: 82_300_000 });
    await w.mgr.tick();
    expect(cat.calls.some((c) => /LegacyRange/.test(c))).toBe(false);
  });

  it("(b) swapped, legacy attached: the legacy CHECK is never looked at", async () => {
    const cat = new FakeCatalog().allPartitioned([[-Infinity, 84e6]]);
    const w = world(cat, { head: 83_990_000 });
    await w.mgr.tick();
    expect(cat.calls.some((c) => c.startsWith("readLegacyRangeLimit") || c.startsWith("dropLegacyRange"))).toBe(false);
    expect(Object.values(w.rec()!.tables).every((t) => t.staleCheck === null)).toBe(true);
  });

  it("(c) legacy detached (a plain table carrying the CHECK) and (d) a copy-back: no warning, no page, no SQL", async () => {
    const cat = new FakeCatalog().allPartitioned([[84e6, 85e6], [85e6, 86e6], [86e6, 87e6], [87e6, 88e6]]);
    cat.detached.push({ name: "logs_legacy", relkind: "r", isPartition: false, upperLimit: 84e6 });
    cat.others.push({ name: "logs_legacy", oid: 9, relkind: "r", isPartition: false, parent: null });
    cat.tables.transactions.relkind = "r"; // (d) copy-back phase 1: legacy renamed back, parent renamed to _tail
    cat.tables.transactions.leaves = [];
    cat.tables.transactions.tail = true;
    cat.others.push({ name: "transactions_p0084", oid: 10, relkind: "r", isPartition: true, parent: "transactions_tail" });
    const w = world(cat, { head: 84_100_000 });
    await w.mgr.tick();
    expect(cat.calls.some((c) => /LegacyRange|transactions_p0084/.test(c))).toBe(false);
    expect(Object.values(w.rec()!.tables).every((t) => t.staleCheck === null)).toBe(true);
    expect(w.rec()?.tables.transactions.copyback).toEqual(["transactions_p0084"]);
  });
});

describe("invariants (design §5.2 step 3)", () => {
  it("names every shape problem of a regular leaf, and none for a good one", () => {
    const leaf = { name: "transactions_p0085", lo: 85e6, hi: 86e6, reloptions: GOOD_OPTS };
    expect(leafViolations("transactions", leaf, goodShape("transactions", "transactions_p0085"), W)).toEqual([]);
    const bad = goodShape("transactions", "transactions_p0085");
    const [pk, block, unenriched] = bad.indexes as unknown as Array<Record<string, unknown>>;
    pk.valid = false;
    block.columns = ["block_number"];
    unenriched.gasUsedIsNullPredicate = false;
    (bad.indexes as unknown[]).push({ ...pk, name: "transactions_p0085_extra", primary: false, valid: true });
    (bad.compression as Record<string, string>).input = "l";
    const v = leafViolations("transactions", { ...leaf, hi: 87e6, reloptions: ["fillfactor=90"] }, bad, W);
    expect(v).toEqual([
      expect.stringContaining("does not match its name"),
      "transactions_p0085_pkey: invalid",
      "transactions_p0085_block_idx: columns (block_number)",
      "transactions_p0085_unenriched_idx: predicate is not gas_used IS NULL",
      "transactions_p0085: unexpected index transactions_p0085_extra",
      "transactions_p0085.input: compression 'l', expected pglz",
      expect.stringContaining("storage parameters"),
    ]);
    expect(leafViolations("logs", { ...leaf, name: "logs_p0085", reloptions: null }, { indexes: [], compression: {} }, W)).toEqual([
      "logs_p0085: missing index logs_p0085_pkey",
      "logs_p0085: missing index logs_p0085_topic0_idx",
      "logs_p0085.data: compression 'missing', expected pglz",
      "logs_p0085.decoded: compression 'missing', expected pglz",
      "logs_p0085: storage parameters []",
    ]);
  });

  it("a violation is recorded per table and blocks that table's retirement", async () => {
    const cat = new FakeCatalog().allPartitioned([[-Infinity, 84e6], [84e6, 85e6], [85e6, 86e6], [86e6, 87e6], [87e6, 88e6], [88e6, 89e6], [89e6, 90e6], [90e6, 91e6], [91e6, 92e6], [92e6, 93e6], [93e6, 94e6]]);
    cat.tables.logs.leaves[1].shape = { indexes: [], compression: {} };
    const w = world(cat, { head: 90_500_000, floors: { logs: 88e6, token_transfers: 88e6, native_transfers: 88e6, transactions: 88e6 } });
    await w.mgr.tick();
    expect(w.rec()?.tables.logs.violations.length).toBeGreaterThan(0);
    expect(w.rec()?.tables.logs.blockedBy).toEqual(["invariants"]);
    expect(cat.ddl()).not.toContain("detachConcurrently:logs_legacy");
    expect(cat.ddl()).toContain("detachConcurrently:token_transfers_legacy");
  });
});

/* -------------------------------------------- retirement (design §5.4) */

/** A swapped store eight days on: legacy below 84M, leaves to 94M, head 90.5M, floors 88M published 20 min ago. */
function retiring(over: WorldOpts = {}) {
  const cat = new FakeCatalog().allPartitioned([
    [-Infinity, 84e6], [84e6, 85e6], [85e6, 86e6], [86e6, 87e6], [87e6, 88e6], [88e6, 89e6],
    [89e6, 90e6], [90e6, 91e6], [91e6, 92e6], [92e6, 93e6], [93e6, 94e6],
  ]);
  const w = world(cat, {
    head: 90_500_000,
    floors: { logs: 88e6, token_transfers: 88e6, native_transfers: 88e6, transactions: 88e6 },
    ...over,
  });
  return { cat, w };
}

describe("retirement (design §5.4)", () => {
  it("raises the storage floor, records the DETACH durably, then DETACHes CONCURRENTLY; DROP only on a later tick", async () => {
    const { cat, w } = retiring();
    await w.mgr.tick();
    for (const t of T) expect(names(cat, t)).not.toContain(`${t}_legacy`);
    expect(JSON.parse(w.meta.get("explorer:storage_floors")!)).toEqual({ logs: 84e6, token_transfers: 84e6, native_transfers: 84e6, transactions: 84e6 });
    // Order per table: storage floor write, the ledger record with 'detaching', then the DETACH.
    const order = cat.calls.filter((c) => c === "detachConcurrently:logs_legacy" || c.startsWith("record:"));
    expect(order.indexOf("record:logs_legacy=detaching")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("record:logs_legacy=detaching")).toBeLessThan(order.indexOf("detachConcurrently:logs_legacy"));
    expect(cat.ddl().filter((c) => c.startsWith("dropDetached"))).toEqual([]);
    expect(w.rec()?.tables.logs.detached).toEqual([expect.objectContaining({ leaf: "logs_legacy", state: "detached", hi: 84e6 })]);
    w.clock.ms += 300_000;
    await w.mgr.tick();
    expect(cat.ddl().filter((c) => c.startsWith("dropDetached"))).toEqual(T.map((t) => `dropDetachedLeaf:${t}_legacy:84000000`));
    expect(w.rec()?.tables.logs.detached).toEqual([]);
    expect(w.rec()?.recentEvents.filter((e) => e.table === "logs").map((e) => e.action)).toEqual(["storage-floor", "detach", "drop"]);
  });

  it("DROP only on a later tick: a second pass at the same instant does not drop what the first detached", async () => {
    const { cat, w } = retiring();
    await w.mgr.tick();
    await w.mgr.tick(); // same clock
    expect(cat.ddl().filter((c) => c.startsWith("dropDetached"))).toEqual([]);
    w.clock.ms += 1;
    await w.mgr.tick();
    expect(cat.ddl().filter((c) => c.startsWith("dropDetached"))).toHaveLength(4);
  });

  it("one leaf per table per tick, oldest first", async () => {
    const { cat, w } = retiring();
    for (let i = 0; i < 4; i++) {
      await w.mgr.tick();
      w.clock.ms += 300_000;
    }
    // tick 1 detach legacy, 2 drop it, 3 detach p0084, 4 drop it
    expect(cat.ddl().filter((c) => c.includes(":logs_"))).toEqual([
      "detachConcurrently:logs_legacy",
      "dropDetachedLeaf:logs_legacy:84000000",
      "detachConcurrently:logs_p0084",
      "dropDetachedLeaf:logs_p0084:85000000",
    ]);
  });

  it.each([
    ["floor below the leaf's top", { floors: { logs: 83_999_999 } }, "floor"],
    ["floor published less than 10 minutes ago", { floorsAt: SEC(utc(13)) - 300 }, "grace"],
    ["chain time: the block below hi is not past the cutoff", { tsAtOrBelow: (): number => SEC(utc(13)) - 86_400 }, "chain-time"],
    ["chain time unreadable", { tsAtOrBelow: (): null => null }, "chain-time"],
  ] as const)("not eligible: %s", async (_label, over, reason) => {
    const { cat, w } = retiring(over);
    await w.mgr.tick();
    expect(cat.ddl().filter((c) => c.includes(":logs_legacy"))).toEqual([]);
    expect(w.rec()?.tables.logs.blockedBy).toEqual([reason]);
  });

  it("the grace counts from when this manager first saw the floor at or above the leaf's top, per candidate, and survives a restart (reviews mgr-1, ops-1)", async () => {
    // Floors republished at every tick, as the pruner does every 30 s: `at` is always fresh.
    const all = (logs: number) => ({ logs, token_transfers: 88e6, native_transfers: 88e6, transactions: 88e6 });
    const { cat, w } = retiring({ floorsAt: SEC(utc(13)) });
    await w.mgr.tick();
    expect(w.rec()?.tables.logs).toMatchObject({ blockedBy: ["grace"], next: { leaf: "logs_legacy", floorSince: utc(13) } });
    // A floor seen below the top starts the clock again.
    w.clock.ms = utc(13, 5);
    w.setFloors(all(83_000_000), SEC(w.clock.ms));
    await w.mgr.tick();
    expect(w.rec()?.tables.logs).toMatchObject({ blockedBy: ["floor"], next: { leaf: "logs_legacy", floorSince: null } });
    // A new process at 13:10 reads each table's clock back from the record.
    w.clock.ms = utc(13, 10);
    w.setFloors(all(88e6), SEC(w.clock.ms));
    const again = w.make();
    await again.tick();
    expect(w.rec()?.tables.logs).toMatchObject({ blockedBy: ["grace"], next: { floorSince: utc(13, 10) } });
    expect(cat.ddl()).toEqual(["token_transfers", "native_transfers", "transactions"].map((t) => `detachConcurrently:${t}_legacy`));
    w.clock.ms = utc(13, 20);
    w.setFloors(all(88e6), SEC(w.clock.ms));
    await again.tick();
    expect(cat.ddl()).toContain("detachConcurrently:logs_legacy");
  });

  it("the grace runs out while the real pruner raises a floor on every 30 s pass (reviews mgr-1, ops-1)", async () => {
    // The real ExplorerPruner on its production cadence beside the manager's 5-minute tick. On
    // partitioned tables every chunk deletes nothing, so every pass completes and restamps `at`.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const start = utc(13);
      const N0 = 90_500_000; // the head at 13:00Z, ten blocks a second
      const head = (ms: number) => N0 + Math.floor((ms - start) / 100);
      const tsOf = (n: number) => SEC(start) + Math.floor((n - N0) / 10);
      const { cat, w } = retiring({
        floors: undefined, // the pruner publishes them
        tsAtOrBelow: (n) => tsOf(n),
        maxNumberBefore: (cutoff) => N0 + (cutoff - SEC(start)) * 10 - 1,
      });
      const pruner = new ExplorerPruner(w.repos, { getBlockNumber: w.getBlockNumber } as never, 7, 2, 50_000, 30_000, new NoopLogger());
      const seam = pruner as unknown as { running: boolean; prune(): Promise<void> };
      seam.running = true;
      const ages: number[] = [];
      const ticks: Array<{ at: number; logs: string[] }> = [];
      for (let ms = start; ms <= start + 30 * 60_000; ms += 15_000) {
        vi.setSystemTime(ms);
        w.clock.ms = ms;
        w.chain.head = head(ms);
        w.meta.set("explorerLastBlock", String(head(ms)));
        if ((ms - start) % 30_000 === 0) await seam.prune();
        if ((ms - start) % 300_000 === 15_000) {
          await w.mgr.tick();
          ages.push(SEC(ms) - parseRetentionFloors(w.meta.get("explorer:retention_floors"))!.at);
          ticks.push({ at: ms, logs: cat.ddl().filter((c) => c.includes(":logs_legacy")) });
        }
      }
      // The pruner was live throughout: `at` was at most one pass old at every tick.
      expect(Math.max(...ages)).toBeLessThanOrEqual(15);
      // Legacy is seen eligible at 13:00:15, held by the grace for 10 minutes, detached, then dropped.
      expect(ticks.map((t) => t.logs.length)).toEqual([0, 0, 1, 2, 2, 2]);
      expect(ticks[2].logs).toEqual(["detachConcurrently:logs_legacy"]);
      expect(ticks[3].logs).toEqual(["detachConcurrently:logs_legacy", "dropDetachedLeaf:logs_legacy:84000000"]);
      // transactions keep 14 days: their floor (~78.4M) is still below legacy's top.
      expect(cat.ddl()).not.toContain("detachConcurrently:transactions_legacy");
      expect(w.rec()?.tables.transactions.blockedBy).toEqual(["floor"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["outside 12:00-20:00Z", { clock: utc(21) }, "window"],
    ["inside the heal band even when configured in", { clock: utc(7), config: { retireWindowUtc: { startHour: 0, endHour: 24 } } }, "window"],
    ["inside the dump window even when configured in", { clock: utc(1), config: { retireWindowUtc: { startHour: 0, endHour: 24 } } }, "window"],
    ["DEX live tail behind", { dexBehind: true }, "dex"],
    ["explorer lag above 500", { head: 90_500_000, lastBlock: 90_499_000 }, "lag"],
    ["retention off", { config: { retentionDays: 0 } }, "retention"],
  ] as const)("gated: %s", async (_label, over, gate) => {
    const { cat, w } = retiring(over);
    await w.mgr.tick();
    expect(cat.ddl().filter((c) => /detach|drop/i.test(c))).toEqual([]);
    expect(w.rec()?.tables.logs.blockedBy).toContain(gate);
  });

  it("gated: a pg_dump session, and the operator's prune switch", async () => {
    const a = retiring();
    a.cat.dump = true;
    await a.w.mgr.tick();
    expect(a.w.rec()?.tables.logs.blockedBy).toContain("dump");
    const b = retiring();
    b.w.meta.set("explorer:prune_enabled", "0");
    await b.w.mgr.tick();
    expect(b.w.rec()?.tables.logs.blockedBy).toContain("switch");
    expect([...a.cat.ddl(), ...b.cat.ddl()].filter((c) => /detach|drop/i.test(c))).toEqual([]);
  });

  it("the lag gate is sticky: closed above 500, open again only at 150", async () => {
    const { cat, w } = retiring({ lastBlock: 90_499_400 }); // 600 behind
    await w.mgr.tick();
    expect(w.rec()?.tables.logs.blockedBy).toContain("lag");
    w.meta.set("explorerLastBlock", String(90_499_700)); // 300 behind: still closed
    await w.mgr.tick();
    expect(w.rec()?.tables.logs.blockedBy).toContain("lag");
    w.meta.set("explorerLastBlock", String(90_499_900)); // 100 behind: open
    await w.mgr.tick();
    expect(cat.ddl()).toContain("detachConcurrently:logs_legacy");
  });

  it("each forward consumer holds its tables' leaf, at most CONSUMER_HOLD_HOURS past eligibility", async () => {
    expect(CONSUMER_WATERMARKS).toEqual({
      transactions: [META_REL_BLOCK, META_NFT_SALES_BLOCK],
      token_transfers: [META_REL_BLOCK, META_NFT_SALES_BLOCK, META_ALERTS_TRANSFERS_BLOCK],
      native_transfers: [META_ALERTS_NATIVE_BLOCK],
      logs: [META_NFT_SALES_BLOCK],
    });
    const { cat, w } = retiring();
    w.meta.set(META_REL_BLOCK, "83000000");
    w.meta.set(META_ALERTS_NATIVE_BLOCK, "83999999"); // = hi - 1: passed
    await w.mgr.tick();
    expect(w.rec()?.tables.transactions.blockedBy).toEqual(["consumer:explorerRelBlock"]);
    expect(w.rec()?.tables.token_transfers.blockedBy).toEqual(["consumer:explorerRelBlock"]);
    expect(cat.ddl()).toEqual(expect.arrayContaining(["detachConcurrently:logs_legacy", "detachConcurrently:native_transfers_legacy"]));
    const since = w.rec()?.tables.transactions.next?.eligibleSince;
    expect(since).toBe(utc(13));
    w.clock.ms += 71 * 3_600_000;
    await w.mgr.tick();
    expect(cat.ddl()).not.toContain("detachConcurrently:transactions_legacy");
    w.clock.ms += 2 * 3_600_000; // 73 h past eligibility
    w.setFloors({ logs: 88e6, token_transfers: 88e6, native_transfers: 88e6, transactions: 88e6 }, SEC(w.clock.ms) - 1_200);
    await w.mgr.tick();
    expect(cat.ddl()).toContain("detachConcurrently:transactions_legacy");
    expect(w.rec()?.recentEvents.some((e) => e.action === "consumer-hold-expired" && e.table === "transactions")).toBe(true);
  });

  it("A2 pre-checks: an old lock holder on the parent or leaf, or an anti-wraparound vacuum, skips the DETACH", async () => {
    const a = retiring();
    a.cat.oldLockHolders = true;
    await a.w.mgr.tick();
    expect(a.cat.ddl()).toEqual([]);
    expect(a.cat.calls).toContain("oldLockHolders:public.logs,public.logs_legacy");
    expect(a.w.rec()?.tables.logs.blockedBy).toEqual(["old-lock"]);
    const b = retiring();
    b.cat.wraparound = true;
    await b.w.mgr.tick();
    expect(b.cat.ddl()).toEqual([]);
    expect(b.w.rec()?.tables.logs.blockedBy).toEqual(["wraparound-vacuum"]);
  });

  it("a DETACH cut short leaves the leaf pending; FINALIZE comes first next tick, and waits out old transactions", async () => {
    const { cat, w } = retiring();
    cat.detachOutcome = "pending";
    await w.mgr.tick();
    expect(names(cat, "logs")[0]).toBe("logs_legacy*");
    expect(w.rec()?.tables.logs.detachPending).toMatchObject({ leaf: "logs_legacy" });
    cat.oldTransactions = true;
    w.clock.ms += 300_000;
    await w.mgr.tick();
    expect(cat.ddl().filter((c) => c.startsWith("finalize"))).toEqual([]);
    expect(w.rec()?.tables.logs.blockedBy).toEqual(["old-transaction"]);
    expect(cat.ddl().filter((c) => c === "detachConcurrently:logs_p0084")).toEqual([]); // never a second DETACH while one is pending
    cat.oldTransactions = false;
    w.clock.ms += 300_000;
    await w.mgr.tick();
    expect(cat.ddl()).toContain("finalizeDetach:logs_legacy");
    expect(w.rec()?.tables.logs.detachPending).toBeNull();
    w.clock.ms += 300_000;
    await w.mgr.tick();
    expect(cat.ddl()).toContain("dropDetachedLeaf:logs_legacy:84000000");
  });

  it("a FINALIZE that times out is retried, never escalated", async () => {
    const { cat, w } = retiring();
    cat.detachOutcome = "pending";
    await w.mgr.tick();
    cat.finalizeOutcome = "timeout";
    w.clock.ms += 300_000;
    await w.mgr.tick();
    expect(w.rec()?.recentEvents.some((e) => e.action === "finalize-timeout")).toBe(true);
    cat.finalizeOutcome = "detached";
    w.clock.ms += 300_000;
    await w.mgr.tick();
    expect(names(cat, "logs")).not.toContain("logs_legacy*");
  });

  it("DROP re-verification: a CHECK above the storage floor or a table that is a partition again is refused", async () => {
    const { cat, w } = retiring();
    await w.mgr.tick();
    cat.detached.find((d) => d.name === "logs_legacy")!.upperLimit = 85e6; // not what was detached
    cat.detached.find((d) => d.name === "native_transfers_legacy")!.isPartition = true;
    w.clock.ms += 300_000;
    await w.mgr.tick();
    expect(cat.ddl().filter((c) => c.startsWith("dropDetached"))).toEqual(["dropDetachedLeaf:token_transfers_legacy:84000000", "dropDetachedLeaf:transactions_legacy:84000000"]);
    expect(w.rec()?.tables.logs.violations).toEqual([expect.stringContaining("DROP refused")]);
    expect(w.rec()?.tables.native_transfers.violations).toEqual([expect.stringContaining("DROP refused")]);
  });

  it("never drops what it did not detach: a detached leaf-named table missing from the ledger stays", async () => {
    const { cat, w } = retiring();
    cat.detached.push({ name: "logs_p0070", relkind: "r", isPartition: false, upperLimit: 71e6 });
    await w.mgr.tick();
    w.clock.ms += 300_000;
    await w.mgr.tick();
    expect(cat.ddl().filter((c) => c.includes("logs_p0070"))).toEqual([]);
  });

  it("a pending detach it did not start is finalized, never entered in the ledger, and never dropped", async () => {
    // The storage floor already covers logs_legacy, so only the ledger stands between it and a DROP.
    const { cat, w } = retiring({ storage: { logs: 84e6 } });
    cat.tables.logs.leaves[0].pending = true; // someone else's DETACH ... CONCURRENTLY, cut short
    await w.mgr.tick();
    expect(cat.ddl()).toContain("finalizeDetach:logs_legacy");
    expect(w.rec()?.recentEvents.find((e) => e.action === "finalize" && e.leaf === "logs_legacy")?.detail).toContain("not detached by this manager");
    expect(w.rec()?.tables.logs.detached.map((e) => e.leaf)).not.toContain("logs_legacy");
    expect(w.logs.some((l) => l.includes("did not start is pending"))).toBe(true);
    for (let i = 0; i < 3; i++) {
      w.clock.ms += 300_000;
      await w.mgr.tick();
    }
    expect(cat.ddl().filter((c) => c.startsWith("dropDetachedLeaf:logs_legacy"))).toEqual([]);
    expect(cat.detached.map((d) => d.name)).toContain("logs_legacy");
    // Retirement itself carried on with the manager's own leaves.
    expect(cat.ddl()).toContain("dropDetachedLeaf:logs_p0084:85000000");
  });

  describe("the ledger lives in the stored record, read under the lock on every pass (reviews mgr-2, ops-4)", () => {
    it("a pass that cannot read the record runs no DDL and writes nothing; the next one drops what the ledger lists", async () => {
      const { cat, w } = retiring();
      await w.mgr.tick(); // every legacy detached and recorded
      const stored = w.meta.get(EXPLORER_PARTITIONS_KEY);
      // A restart whose first read of the record fails once (a pool acquire timeout, a reset connection).
      const again = w.make();
      const get = w.repos.meta.get.bind(w.repos.meta);
      let failures = 1;
      (w.repos.meta as { get: (k: string) => Promise<string | undefined> }).get = async (k) => {
        if (k === EXPLORER_PARTITIONS_KEY && failures-- > 0) throw new Error("timeout exceeded when trying to connect");
        return get(k);
      };
      const ddl = cat.ddl().length;
      w.clock.ms += 300_000;
      await again.tick();
      expect(cat.ddl()).toHaveLength(ddl);
      expect(w.meta.get(EXPLORER_PARTITIONS_KEY)).toBe(stored);
      w.clock.ms += 300_000;
      await again.tick();
      expect(cat.ddl().slice(ddl)).toEqual(T.map((t) => `dropDetachedLeaf:${t}_legacy:84000000`));
      expect(w.rec()?.tables.logs.detached).toEqual([]);
    });

    it("a second explorer process cannot write its stale copy over the first one's ledger", async () => {
      const { cat, w } = retiring();
      const a = w.mgr;
      const b = w.make();
      await b.ensureAheadAtBoot(); // B's copy of the record lists nothing detached
      await a.tick(); // A detaches every legacy and records it
      expect(w.rec()?.tables.logs.detached.map((d) => d.leaf)).toEqual(["logs_legacy"]);
      w.clock.ms += 300_000;
      await b.tick(); // B works from the record it read under the lock, not from its own copy
      expect(cat.ddl().filter((c) => c.startsWith("dropDetached"))).toEqual(T.map((t) => `dropDetachedLeaf:${t}_legacy:84000000`));
      expect(w.rec()?.tables.logs.detached).toEqual([]);
    });

    it("a record that does not parse is left as it is: no DDL and no write until it is repaired or deleted", async () => {
      const { cat, w } = retiring();
      w.meta.set(EXPLORER_PARTITIONS_KEY, '{"tables":"not a record"}');
      await w.mgr.tick();
      expect(cat.ddl()).toEqual([]);
      expect(w.meta.get(EXPLORER_PARTITIONS_KEY)).toBe('{"tables":"not a record"}');
      expect(w.logs.some((l) => l.includes("does not parse"))).toBe(true);
      w.meta.delete(EXPLORER_PARTITIONS_KEY);
      w.clock.ms += 300_000;
      await w.mgr.tick();
      expect(cat.ddl()).toContain("detachConcurrently:logs_legacy");
    });
  });

  it("a pass that fails before it reaches the catalog writes nothing, so the record ages instead of looking fresh (review ops-3)", async () => {
    const { cat, w } = retiring();
    await w.mgr.tick();
    const good = w.meta.get(EXPLORER_PARTITIONS_KEY);
    cat.maintenanceError = "timeout exceeded when trying to connect";
    for (let i = 0; i < 12; i++) {
      w.clock.ms += 300_000; // an hour of failing ticks, each past the record's 5-minute keepalive
      await w.mgr.tick();
    }
    expect(w.meta.get(EXPLORER_PARTITIONS_KEY)).toBe(good);
    expect(w.logs.filter((l) => l === "error Partition maintenance error")).toHaveLength(12);
    const view = buildExplorerStorage({ record: w.rec(), miss: null, roster: [], nowMs: w.clock.ms });
    expect(view?.fresh).toBe(false);
    expect(view?.issues.map((i) => (i as { key?: string }).key)).toContain("stale");
  });

  describe("a crash at every step reconciles from the catalog and the record", () => {
    it("after the storage floor, before the record: the next manager detaches with the floor already in place", async () => {
      const { cat, w } = retiring();
      cat.crash = "detach-before:logs_legacy";
      await w.mgr.tick();
      expect(names(cat, "logs")[0]).toBe("logs_legacy");
      const again = w.make();
      w.clock.ms += 300_000;
      await again.tick();
      expect(names(cat, "logs")[0]).toBe("logs_p0084");
      expect(JSON.parse(w.meta.get("explorer:storage_floors")!).logs).toBe(84e6);
    });

    it("the process dies right after the DETACH, before anything else is written: the intent written before it lets the next manager drop the leaf", async () => {
      const { cat, w } = retiring();
      cat.crash = "die-after:logs_legacy";
      await w.mgr.tick();
      cat.dead = false; // a new process
      expect(w.rec()?.tables.logs.detached).toEqual([expect.objectContaining({ leaf: "logs_legacy", state: "detaching" })]);
      const again = w.make();
      w.clock.ms += 300_000;
      await again.tick();
      expect(cat.ddl()).toContain("dropDetachedLeaf:logs_legacy:84000000");
    });

    it("during phase 2 (left pending): the next manager FINALIZEs", async () => {
      const { cat, w } = retiring();
      cat.detachOutcome = "pending";
      cat.crash = "detach-pending:logs_legacy";
      await w.mgr.tick();
      cat.detachOutcome = "detached";
      const again = w.make();
      w.clock.ms += 300_000;
      await again.tick();
      expect(cat.ddl()).toContain("finalizeDetach:logs_legacy");
    });

    it("after the DETACH, before its outcome was recorded: the next manager drops it as its own", async () => {
      const { cat, w } = retiring();
      cat.crash = "detach-after:logs_legacy";
      await w.mgr.tick();
      expect(w.rec()?.tables.logs.detached).toEqual([expect.objectContaining({ leaf: "logs_legacy", state: "detaching" })]);
      const again = w.make();
      w.clock.ms += 300_000;
      await again.tick();
      expect(cat.ddl()).toContain("dropDetachedLeaf:logs_legacy:84000000");
    });

    it("a leaf's creation that failed is simply created next tick", async () => {
      const cat = new FakeCatalog().allPartitioned([[-Infinity, 84e6]]);
      const w = world(cat, { head: 82_300_000 });
      cat.crash = "createLeaf:logs_p0084";
      await w.mgr.tick();
      expect(names(cat, "logs")).toEqual(["logs_legacy"]);
      expect(w.rec()?.lastError).toContain("create-ahead failed");
      await w.mgr.tick();
      expect(names(cat, "logs")).toEqual(["logs_legacy", "logs_p0084", "logs_p0085"]);
      expect(w.rec()?.lastError).toBeNull();
    });
  });
});

describe("the status record (design §7) and the roster (amendment A4)", () => {
  it("carries runway, leaves, legacy, sizes and the last 50 events", async () => {
    const { w } = retiring();
    await w.mgr.tick();
    const rec = w.rec()!;
    expect(rec).toMatchObject({ width: W, ahead: 3, head: 90_500_000, retentionDays: 7, pruneEnabled: true });
    expect(rec.tables.logs).toMatchObject({ mode: "partitioned", leaves: 10, lowestLo: 84e6, highestHi: 94e6, runwayBlocks: 3_500_000, storageFloor: 84e6, bytes: 10_000 });
    expect(rec.tables.logs.runwayHours).toBeCloseTo(97.2, 1);
  });

  it("a fresh roster record without explorer-storage/2 is a violation while any table is partitioned; a stale one is not", async () => {
    const { w } = retiring();
    const now = utc(13);
    w.meta.set("monitor:roster:api", JSON.stringify({ role: "api", updatedAt: now - 10_000, capabilities: [] }));
    w.meta.set("monitor:roster:indexer", JSON.stringify({ role: "indexer", updatedAt: now - 10_000, capabilities: [EXPLORER_STORAGE_CAPABILITY] }));
    w.meta.set("monitor:roster:explorer", JSON.stringify({ role: "explorer", updatedAt: now - 600_000, capabilities: [] }));
    await w.mgr.tick();
    expect(w.rec()?.rosterViolations).toEqual(["api"]);
    const plain = world(new FakeCatalog());
    plain.meta.set("monitor:roster:api", JSON.stringify({ role: "api", updatedAt: now - 10_000, capabilities: [] }));
    await plain.mgr.tick();
    expect(plain.rec()?.rosterViolations).toEqual([]);
  });
});

describe("pure helpers", () => {
  it("the retirement band excludes the dump window and the heal band whatever is configured", () => {
    const w = { startHour: 12, endHour: 20 };
    expect(insideRetireBand(utc(12), w)).toBe(true);
    expect(insideRetireBand(utc(19, 59), w)).toBe(true);
    expect(insideRetireBand(utc(20), w)).toBe(false);
    expect(insideRetireBand(utc(11, 59), w)).toBe(false);
    const all = { startHour: 0, endHour: 24 };
    expect(insideRetireBand(utc(0, 29), all)).toBe(true);
    expect(insideRetireBand(utc(0, 30), all)).toBe(false);
    expect(insideRetireBand(utc(5, 44), all)).toBe(false);
    expect(insideRetireBand(utc(5, 45), all)).toBe(true);
    expect(insideRetireBand(utc(6), all)).toBe(false);
    expect(insideRetireBand(utc(9, 59), all)).toBe(false);
    expect(insideRetireBand(utc(10), all)).toBe(true);
  });
});
