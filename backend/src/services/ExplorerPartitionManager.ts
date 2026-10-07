import type {
  ExplorerHistoryTable,
  HistoryTableFacts,
  IExplorerRepositories,
  IPartitionMaintenanceSession,
  LeafNamedRelation,
  LeafShapeFacts,
  LeafSpec,
  PartitionChildFacts,
  PartitionGateError,
  RetentionFloorsRecord,
  TableNumbers,
} from "../database/repositories/explorer";
import {
  baseLeafName,
  EXPLORER_HISTORY_TABLES,
  EXPLORER_PARTITION_BLOCKS,
  isExplorerPruneEnabled,
  LEAF_INDEXES,
  LEAF_RELOPTIONS,
  legacyLeafName,
  META_EXPLORER_PRUNE_ENABLED,
  META_EXPLORER_STORAGE_FLOORS,
  MissingPartitionError,
  parseLeafName,
  PGLZ_COLUMNS,
  regularLeafName,
  retentionCutoff,
  tailTableName,
  ZERO_TABLE_NUMBERS,
} from "../database/repositories/explorer";
import { META_EXPLORER_LAST_BLOCK } from "../indexers/core/CoreIndexer";
import type { IChainClient, ILifecycle, ILogger } from "../interfaces";
import { BackgroundWork } from "../lifecycle/BackgroundWork";
import {
  ChangeGatedRecord,
  type DetachedLeafEntry,
  EXPLORER_PARTITIONS_KEEPALIVE_MS,
  EXPLORER_PARTITIONS_KEY,
  type ExplorerPartitionsRecord,
  PARTITION_EVENTS_KEPT,
  type PartitionEvent,
  type PartitionTableMode,
  type PartitionTableStatus,
  parseExplorerPartitionsRecord,
} from "../monitoring/metaRecords";
import {
  EXPLORER_STORAGE_CAPABILITY,
  ROLE_ROSTER_KEY_PREFIX,
  ROLE_ROSTER_STALE_MS,
} from "../monitoring/RoleRosterReporter";

/**
 * The explorer partition manager (Explorer Plan A PR-3, design §5).
 *
 * Once the cutover (PR-4) has partitioned an explorer history table, or on a
 * fresh store whose schema creates partitioned parents, this keeps it
 * healthy: leaves created ahead of the head at any hour, each leaf's shape
 * checked, and leaves past retention retired whole, DETACH ... CONCURRENTLY
 * on one tick and DROP on a later one, only inside the 12:00-20:00Z band and
 * behind every gate. It also guards a cutover abandoned between `constrain`
 * and `swap`: a `<t>_legacy_range` CHECK on a still-plain table that the
 * head is about to reach is dropped before it can reject live inserts
 * (design §2.8, amendment A1).
 *
 * DORMANT ON TODAY'S STORE: with all four tables plain and no
 * `<t>_legacy_range`, a tick reads two catalog queries and a few meta rows
 * and writes its status record. No DDL, no lock on any of the four tables,
 * no size call, no head read.
 *
 * Each tick (design §5.2), on one dedicated session behind a single-instance
 * advisory lock: read the status record `monitor:partitions:explorer` back
 * and then the catalog; check invariants; create ahead (never gated); run the
 * stale-CHECK guard (never gated); retire (gated); publish the record (design
 * §7), which is also the audit trail (recentEvents) and the ledger of leaves
 * it detached. Every pass starts from the record it just read under the lock,
 * and one that cannot read it does nothing. The manager holds no SQL:
 * PgPartitionAdmin does (IExplorerRepositories.partitions).
 *
 * In process, MissingPartitionError (a window above the newest leaf) calls
 * {@link ensureAheadNow} and LegacyRangeViolation calls {@link guardNow}
 * (amendment A8); both run at once, at any hour, though outside the tick a
 * stale-CHECK drop the lock turned away is retried at most once a minute per
 * table.
 */

/** A leaf retires only after its table's floor has stood at or above its top this long (design §5.4). */
export const RETIRE_FLOOR_GRACE_SEC = 600;
/** Stale-CHECK guard thresholds on C - head (design §2.8). */
export const STALE_CHECK_WARN_BLOCKS = 600_000;
export const STALE_CHECK_CRITICAL_BLOCKS = 300_000;
export const STALE_CHECK_DROP_BLOCKS = 150_000;
/** The retirement lag gate, sticky (the pruner's and the healer's numbers). */
const LAG_PAUSE_BLOCKS = 500;
const LAG_RESUME_BLOCKS = 150;
/** "Old" for the A2 pre-checks. */
export const OLD_TRANSACTION_SEC = 30;
/** Leaves created per table per tick at most (design §5.3). */
export const MAX_LEAVES_PER_TICK = 6;
/** Inside the dump window create-ahead acts only below this many leaves of runway (design §5.3). */
export const DUMP_WINDOW_MIN_RUNWAY_LEAVES = 1.5;
/** Runway in hours assumes 10 blocks/s, the fast side of the measured 9.87 (design §10.1). */
export const CHAIN_BLOCKS_PER_HOUR = 36_000;
/** ensureAheadAtBoot gives up waiting after this (design §5.1); the pass itself finishes in the background. */
export const BOOT_BUDGET_MS = 60_000;
/**
 * Passes triggered by MissingPartitionError (one per failed window while a
 * leaf is missing) start this far apart at least, in real time.
 */
const MISS_PASS_MIN_INTERVAL_MS = 5_000;
/**
 * A stale-CHECK drop asks for ACCESS EXCLUSIVE on a hot plain table, and
 * every reader and writer of it queues behind the request for up to its 4 s
 * lock_timeout. After an attempt the lock turned away, passes other than the
 * regular tick (a LegacyRangeViolation, a missing partition) try that table
 * again only this much later, in real time; the tick and the boot pass still
 * try every time (design §2.8). Without it a holder the drop cannot pass
 * (pg_dump, a long transaction) met one attempt after another for as long as
 * it held (reviews mgr-3, ops-5).
 */
export const GUARD_ATTEMPT_MIN_INTERVAL_MS = 60_000;
/** The first loop tick after start(). */
const FIRST_TICK_DELAY_MS = 30_000;

/** 00:30-05:45Z: the nightly pg_dump (design §2.7). Minutes after midnight UTC. */
export const DUMP_WINDOW_UTC = { from: 30, to: 5 * 60 + 45 } as const;
/** 06:00-10:00Z: the heal and snapshot band; FINALIZE, DETACH and DROP never run in it (design §2.7). */
export const HEAL_BAND_UTC = { from: 6 * 60, to: 10 * 60 } as const;

/** The roles whose roster record must advertise explorer-storage/2 once a table is partitioned (A4). */
export const ROSTER_ROLES = ["explorer", "api", "indexer"] as const;

/**
 * Forward consumers each table's rows feed, by meta watermark (design §5.4):
 * explorerRelBlock (RelationshipAggregator), explorer:nft_sales_block
 * (NftSaleNormalizer), alerts:transfers_block / alerts:native_block
 * (AlertsEvaluator). Spelled out here to keep this module free of those
 * services' imports; a test pins them to the services' own constants.
 */
export const CONSUMER_WATERMARKS: Readonly<Record<ExplorerHistoryTable, readonly string[]>> = Object.freeze({
  transactions: ["explorerRelBlock", "explorer:nft_sales_block"],
  token_transfers: ["explorerRelBlock", "explorer:nft_sales_block", "alerts:transfers_block"],
  native_transfers: ["alerts:native_block"],
  logs: ["explorer:nft_sales_block"],
});

export interface ExplorerPartitionManagerConfig {
  /** EXPLORER_PARTITION_MANAGER_ENABLED: false = observe and report only, no DDL of any kind. */
  readonly enabled: boolean;
  /** EXPLORER_PARTITION_AHEAD: leaves kept above the head's (3). */
  readonly ahead: number;
  /** EXPLORER_PARTITION_TICK_MS (300000), plus up to 10% jitter. */
  readonly tickMs: number;
  /** EXPLORER_PARTITION_RETIRE_WINDOW_UTC (12-20): [startHour, endHour) UTC. */
  readonly retireWindowUtc: { readonly startHour: number; readonly endHour: number };
  /** EXPLORER_PARTITION_CONSUMER_HOLD_HOURS (72). */
  readonly consumerHoldHours: number;
  readonly retentionDays: number;
  readonly txRetentionMultiplier: number;
  /**
   * EXPLORER_PARTITION_TEST_BLOCKS: a test-only leaf width, honoured only on a
   * database whose name ends in `_rehearsal` (design §1.1).
   */
  readonly partitionBlocksOverride?: number;
}

export interface ExplorerPartitionManagerDeps {
  readonly repos: IExplorerRepositories;
  /** Head source: the RPC head (a failure is tolerated, design §5.3). */
  readonly client: IChainClient;
  readonly config: ExplorerPartitionManagerConfig;
  readonly logger: ILogger;
  /** isDexLiveTailBehind over the DEX meta: a retirement gate (design §5.4). */
  readonly dexLiveTailBehind?: () => Promise<boolean>;
  /** The pruner's floor hold and refusals, in process, for the status record (design §7). */
  readonly prunerFloorStatus?: () => { held: boolean; refused: readonly string[] } | null;
  /** Wall clock (ms); tests inject one. */
  readonly now?: () => number;
}

/**
 * What one pass does. A full tick does everything; the in-process triggers do
 * one part. The stale-CHECK guard is not a flag: every pass runs it.
 */
interface PassPlan {
  ahead: boolean;
  retire: boolean;
  /** Tables whose stale CHECK a LegacyRangeViolation proved reached (amendment A8). */
  forceGuard: Set<ExplorerHistoryTable>;
  reason: "tick" | "boot" | "miss" | "violation";
}

interface AttachedLeaf {
  readonly child: PartitionChildFacts;
  /** -Infinity for MINVALUE (legacy, base). */
  readonly lo: number;
  readonly hi: number;
}

interface TableView {
  readonly table: ExplorerHistoryTable;
  readonly facts: HistoryTableFacts;
  readonly mode: PartitionTableMode;
  /** Attached, not pending, range-bounded children, by lower bound. */
  readonly attached: AttachedLeaf[];
  readonly pending: PartitionChildFacts | null;
  /** Children no rule accounts for (no usable bound, DEFAULT, not a plain leaf). */
  readonly odd: string[];
}

interface Gates {
  readonly blockedBy: string[];
}

/** Retention policy facts a pass needs, read once. */
interface FloorFacts {
  readonly record: RetentionFloorsRecord | undefined;
  readonly storage: TableNumbers;
  readonly pruneEnabled: boolean | null;
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const utcMinutes = (ms: number): number => {
  const d = new Date(ms);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
};
const within = (m: number, w: { from: number; to: number }): boolean => m >= w.from && m < w.to;

function modeOf(facts: HistoryTableFacts): PartitionTableMode {
  if (facts.relkind === null) return "missing";
  if (facts.relkind === "r") return "plain";
  if (facts.relkind === "p") return "partitioned";
  return "other";
}

function viewOf(facts: HistoryTableFacts): TableView {
  const attached: AttachedLeaf[] = [];
  let pending: PartitionChildFacts | null = null;
  const odd: string[] = [];
  for (const c of facts.children) {
    if (c.pending) {
      pending = c;
      continue;
    }
    if (c.relkind !== "r") odd.push(`${c.name}: child is relkind '${c.relkind}', not a plain leaf`);
    if (!c.bound || c.bound.kind !== "range") {
      odd.push(`${c.name}: ${c.bound ? "DEFAULT partition" : "bound is not a single block_number range"}`);
      continue;
    }
    attached.push({ child: c, lo: c.bound.lo, hi: c.bound.hi });
  }
  attached.sort((a, b) => a.lo - b.lo);
  return { table: facts.table, facts, mode: modeOf(facts), attached, pending, odd };
}

/** The end of contiguous attached coverage starting at the leaf that holds `head`, or null when none holds it. */
function coverageEnd(view: TableView, head: number): number | null {
  const start = view.attached.find((a) => a.lo <= head && head < a.hi);
  if (!start) return null;
  let end = start.hi;
  for (const a of view.attached) {
    if (a.lo === end) end = a.hi;
  }
  return end;
}

/**
 * The invariant violations of one regular leaf (design §5.2 step 3): exactly
 * the expected key and indexes, all valid, btree, ascending; pglz on the
 * pinned columns; the leaf storage parameters; a bound that matches its name.
 */
export function leafViolations(
  table: ExplorerHistoryTable,
  leaf: AttachedLeafLike,
  shape: LeafShapeFacts | undefined,
  width: number,
): string[] {
  const out: string[] = [];
  const name = leaf.name;
  const parsed = parseLeafName(name);
  if (parsed?.kind === "p" && parsed.index !== null) {
    const lo = parsed.index * width;
    if (leaf.lo !== lo || leaf.hi !== lo + width) {
      out.push(`${name}: bound [${leaf.lo}, ${leaf.hi}) does not match its name ([${lo}, ${lo + width}))`);
    }
  }
  if (!shape) {
    out.push(`${name}: shape not readable`);
    return out;
  }
  const expected = LEAF_INDEXES[table];
  const byName = new Map(shape.indexes.map((i) => [i.name, i]));
  for (const spec of expected) {
    const ix = byName.get(`${name}_${spec.suffix}`);
    if (!ix) {
      out.push(`${name}: missing index ${name}_${spec.suffix}`);
      continue;
    }
    const problems: string[] = [];
    if (!ix.valid) problems.push("invalid");
    if (ix.am !== "btree") problems.push(`access method ${ix.am}`);
    if (ix.primary !== spec.primary || (spec.primary && !ix.unique)) problems.push("primary/unique flags");
    if (ix.columns.join(",") !== spec.columns.join(",")) problems.push(`columns (${ix.columns.join(", ")})`);
    if (!ix.ascending) problems.push("not ascending");
    if (ix.hasExpressions) problems.push("expression columns");
    if (ix.partial !== (spec.where !== null)) problems.push(spec.where ? "not partial" : "partial");
    if (spec.where !== null && !ix.gasUsedIsNullPredicate) problems.push("predicate is not gas_used IS NULL");
    if (problems.length > 0) out.push(`${ix.name}: ${problems.join(", ")}`);
  }
  for (const ix of shape.indexes) {
    if (!expected.some((s) => `${name}_${s.suffix}` === ix.name)) out.push(`${name}: unexpected index ${ix.name}`);
  }
  for (const col of PGLZ_COLUMNS[table]) {
    const c = shape.compression[col];
    if (c !== "p") out.push(`${name}.${col}: compression '${c ?? "missing"}', expected pglz`);
  }
  const opts = new Map((leaf.reloptions ?? []).map((o) => o.split("=", 2) as [string, string]));
  const want = Object.entries(LEAF_RELOPTIONS);
  if (opts.size !== want.length || want.some(([k, v]) => opts.get(k) !== v)) {
    out.push(`${name}: storage parameters ${JSON.stringify(leaf.reloptions ?? [])}`);
  }
  return out;
}

/** The parts of an attached leaf {@link leafViolations} reads. */
export interface AttachedLeafLike {
  readonly name: string;
  readonly lo: number;
  readonly hi: number;
  readonly reloptions: readonly string[] | null;
}

/** The stale-CHECK level for C - head (design §2.8). */
export function staleCheckLevel(distance: number): "none" | "warn" | "critical" | "drop" {
  if (distance < STALE_CHECK_DROP_BLOCKS) return "drop";
  if (distance < STALE_CHECK_CRITICAL_BLOCKS) return "critical";
  if (distance < STALE_CHECK_WARN_BLOCKS) return "warn";
  return "none";
}

/** Whether `nowMs` is inside the configured retirement band and outside the dump and heal windows. */
export function insideRetireBand(nowMs: number, w: { startHour: number; endHour: number }): boolean {
  const m = utcMinutes(nowMs);
  if (within(m, DUMP_WINDOW_UTC) || within(m, HEAL_BAND_UTC)) return false;
  return m >= w.startHour * 60 && m < w.endHour * 60;
}

function emptyStatus(mode: PartitionTableMode): PartitionTableStatus {
  return {
    mode,
    leaves: 0,
    lowestLo: null,
    highestHi: null,
    runwayBlocks: null,
    runwayHours: null,
    retentionFloor: 0,
    storageFloor: 0,
    storageFloorAt: null,
    detachPending: null,
    legacy: null,
    bytes: null,
    violations: [],
    blockedBy: [],
    next: null,
    detached: [],
    staleCheck: null,
    copyback: [],
  };
}

export class ExplorerPartitionManager implements ILifecycle {
  private readonly logger: ILogger;
  private readonly repos: IExplorerRepositories;
  private readonly config: ExplorerPartitionManagerConfig;
  private readonly now: () => number;
  private readonly record: ChangeGatedRecord<Omit<ExplorerPartitionsRecord, "updatedAt">>;
  private running = false;
  private timer: NodeJS.Timeout | undefined;
  /** The scheduled ticks, for stop() to wait on (a requested pass is `inflight`). */
  private readonly background = new BackgroundWork();
  /** Blocks per leaf, resolved on the first pass (the test override needs the database name). */
  private width: number | null = null;
  /** The record as this process last read it under the lock or published it: ledger, events, timers. */
  private state: ExplorerPartitionsRecord | null = null;
  private inflight: Promise<void> | null = null;
  private queued: PassPlan | null = null;
  /** Real time (Date.now) the last miss-triggered pass was requested. */
  private lastMissPassAt = 0;
  /** Real time (Date.now) of the last stale-CHECK drop attempt that did not go through, per table. */
  private readonly lastGuardAttemptAt = new Map<ExplorerHistoryTable, number>();
  /** Sticky retirement lag gate (design §5.4). */
  private lagOpen = true;
  /** Onset logging: a condition is logged when it starts, not every tick. */
  private readonly logged = new Set<string>();

  constructor(private readonly deps: ExplorerPartitionManagerDeps) {
    this.logger = deps.logger.child("explorer-partitions");
    this.repos = deps.repos;
    this.config = deps.config;
    this.now = deps.now ?? (() => Date.now());
    this.record = new ChangeGatedRecord(deps.repos.meta, EXPLORER_PARTITIONS_KEY, {
      keepaliveMs: EXPLORER_PARTITIONS_KEEPALIVE_MS,
      stampField: "updatedAt",
      onError: (err) => this.logger.warn("Could not persist the partition status record", { error: errorText(err) }),
    });
  }

  /** Whether this store has a partition seam at all (Postgres). */
  public get available(): boolean {
    return this.repos.partitions !== undefined;
  }

  public async start(): Promise<void> {
    if (this.running || !this.available) return;
    this.running = true;
    this.background.reset();
    this.logger.info("Explorer partition manager started", {
      enabled: this.config.enabled,
      ahead: this.config.ahead,
      tickMs: this.config.tickMs,
      retireWindowUtc: `${this.config.retireWindowUtc.startHour}-${this.config.retireWindowUtc.endHour}`,
      consumerHoldHours: this.config.consumerHoldHours,
    });
    this.schedule(FIRST_TICK_DELAY_MS);
  }

  /**
   * Waits for a pass in flight, but only as long as Application's shutdown
   * budget allows (lifecycle/shutdown.ts): a DETACH still running when the
   * pools close is killed with the process, leaves its leaf pending, and
   * FINALIZE completes it next tick.
   */
  public async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    await this.background.settle();
    if (this.inflight) await this.inflight.catch(() => undefined);
  }

  /**
   * Create-ahead before any explorer component starts (design §5.1): bounded
   * to {@link BOOT_BUDGET_MS}, never throws. On a fresh store this is what
   * creates the base leaf and the first leaves before the first window.
   */
  public async ensureAheadAtBoot(): Promise<void> {
    if (!this.available) return;
    let timer: NodeJS.Timeout | undefined;
    const budget = new Promise<"budget">((resolve) => {
      timer = setTimeout(() => resolve("budget"), BOOT_BUDGET_MS);
      timer.unref?.();
    });
    try {
      const pass = this.request({ ahead: true, retire: false, reason: "boot" }).then(() => "done" as const);
      if ((await Promise.race([pass, budget])) === "budget") {
        this.logger.warn("Partition create-ahead at boot is still running after its budget; boot continues", {
          budgetMs: BOOT_BUDGET_MS,
        });
      }
    } catch (err) {
      this.logger.error("Partition create-ahead at boot failed; the loop retries", { error: errorText(err) });
    } finally {
      clearTimeout(timer);
    }
  }

  /** A window failed on a missing partition: create ahead now, at any hour (design §3.2, §5.3). */
  public ensureAheadNow(): void {
    if (!this.available) return;
    // A missing leaf fails every window until it exists; the next failure
    // after the interval asks again, so a skipped request is never lost.
    // Real time, not the injectable wall clock: this paces work, it decides nothing.
    const real = Date.now();
    if (real - this.lastMissPassAt < MISS_PASS_MIN_INTERVAL_MS) return;
    this.lastMissPassAt = real;
    void this.request({ ahead: true, retire: false, reason: "miss" }).catch(() => {});
  }

  /** A write hit `<t>_legacy_range`: run the stale-CHECK guard now (amendment A8). */
  public guardNow(table?: ExplorerHistoryTable): void {
    if (!this.available) return;
    // While the table's last attempt is that recent the pass would not try
    // again; the next failure after the interval asks, and every tick tries
    // regardless, so a skipped request is never lost.
    if (table && this.guardPaced(table)) return;
    void this.request({ ahead: false, retire: false, reason: "violation" }, table).catch(() => {});
  }

  /** Whether a stale-CHECK drop on `table` was turned away under GUARD_ATTEMPT_MIN_INTERVAL_MS ago (real time). */
  private guardPaced(table: ExplorerHistoryTable): boolean {
    const last = this.lastGuardAttemptAt.get(table);
    return last !== undefined && Date.now() - last < GUARD_ATTEMPT_MIN_INTERVAL_MS;
  }

  /** The CoreIndexer hook for a partition gate error (amendment A8). */
  public onPartitionError(err: PartitionGateError): void {
    if (err instanceof MissingPartitionError) this.ensureAheadNow();
    else this.guardNow(err.table);
  }

  /** One full tick, awaited (the loop and the tests). */
  public async tick(): Promise<void> {
    await this.request({ ahead: true, retire: true, reason: "tick" });
  }

  /** The record as this process last read it under the lock or published it. */
  public status(): ExplorerPartitionsRecord | null {
    return this.state;
  }

  private schedule(delayMs: number): void {
    if (!this.running) return;
    const jitter = Math.floor(Math.random() * Math.min(30_000, this.config.tickMs * 0.1));
    this.timer = setTimeout(() => {
      this.background.run(() =>
        this.tick()
          .catch((err) =>
            this.background.logFailure(this.logger, "error", "Partition maintenance tick failed", {
              error: errorText(err),
            }),
          )
          .finally(() => this.schedule(this.config.tickMs)),
      );
    }, delayMs + jitter);
    this.timer.unref?.();
  }

  /** Single-flight: requests made while a pass runs merge into one more pass after it. */
  private request(
    plan: Omit<PassPlan, "forceGuard">,
    forceTable?: ExplorerHistoryTable,
  ): Promise<void> {
    const q = this.queued ?? { ahead: false, retire: false, forceGuard: new Set(), reason: plan.reason };
    q.ahead ||= plan.ahead;
    q.retire ||= plan.retire;
    if (forceTable) q.forceGuard.add(forceTable);
    if (plan.reason === "tick" || plan.reason === "boot") q.reason = plan.reason;
    this.queued = q;
    if (!this.inflight) {
      this.inflight = this.drain().finally(() => {
        this.inflight = null;
      });
    }
    return this.inflight;
  }

  private async drain(): Promise<void> {
    while (this.queued) {
      const plan = this.queued;
      this.queued = null;
      await this.pass(plan);
    }
  }

  /** One pass on the maintenance session. Never throws: failures land in lastError and the log. */
  private async pass(plan: PassPlan): Promise<void> {
    const admin = this.repos.partitions;
    if (!admin) return;
    this.passErrors = [];
    this.lastError = null;
    let outcome: { ran: boolean };
    try {
      outcome = await admin.withMaintenance((session) => this.passInSession(session, plan));
    } catch (err) {
      // Nothing is written for a pass that did not finish. Outside the lock a
      // write could carry over another process's newer ledger, and a rewrite
      // would keep the record looking fresh while no pass completes; the
      // record's lastPassAt simply ages (reviews mgr-2, ops-3).
      this.noteError(`maintenance pass failed: ${errorText(err)}`);
      return;
    }
    if (!outcome.ran) this.logger.debug("Partition maintenance lock busy; pass skipped", { reason: plan.reason });
  }

  /**
   * The stored status record, read under the maintenance lock at the start of
   * every pass: null when there is none yet, undefined when it cannot be read
   * or parsed. The ledger DROP relies on lives in it, so a pass works only from
   * the copy it just read. Another process's newer ledger (a deploy overlap)
   * or a read that failed once can then never be written over from a stale or
   * empty copy (reviews mgr-2, ops-4).
   */
  private async readStoredRecord(): Promise<ExplorerPartitionsRecord | null | undefined> {
    let raw: string | undefined;
    try {
      raw = await this.repos.meta.get(EXPLORER_PARTITIONS_KEY);
    } catch (err) {
      this.noteError(`status record not readable, pass skipped: ${errorText(err)}`);
      return undefined;
    }
    if (raw === undefined || raw.trim() === "") {
      this.logged.delete("record-unparseable");
      return null;
    }
    const parsed = parseExplorerPartitionsRecord(raw);
    if (!parsed) {
      // Not a record this code wrote. It is left exactly as it is, so the
      // leaves its ledger lists can still be found by hand; deleting the key
      // lets the manager start a new, empty ledger.
      this.onset("record-unparseable", "The partition status record does not parse; maintenance passes are skipped until it is repaired or deleted", {
        key: EXPLORER_PARTITIONS_KEY,
      });
      return undefined;
    }
    this.logged.delete("record-unparseable");
    return parsed;
  }

  private async resolveWidth(session: IPartitionMaintenanceSession): Promise<number> {
    if (this.width !== null) return this.width;
    let width = EXPLORER_PARTITION_BLOCKS;
    const override = this.config.partitionBlocksOverride;
    if (override !== undefined && override > 0) {
      const db = await session.currentDatabase();
      if (db.endsWith("_rehearsal")) {
        width = override;
        this.logger.warn("Partition width override in force (rehearsal database)", { db, width });
      } else {
        this.logger.error("EXPLORER_PARTITION_TEST_BLOCKS ignored: only a database named *_rehearsal honours it", {
          db,
          width,
        });
      }
    }
    this.width = width;
    return width;
  }

  private async passInSession(s: IPartitionMaintenanceSession, plan: PassPlan): Promise<void> {
    const nowMs = this.now();
    // No DDL and no publish without the stored record: what this pass would
    // write could lose the ledger (readStoredRecord).
    const prev = await this.readStoredRecord();
    if (prev === undefined) return;
    this.state = prev;
    const width = await this.resolveWidth(s);
    let catalog = await s.readCatalog();
    const views = EXPLORER_HISTORY_TABLES.map((t) => viewOf(catalog.tables[t]));
    const partitioned = views.filter((v) => v.mode === "partitioned");
    const checked = views.filter((v) => this.guardSelects(v.facts));
    const tables: Record<string, PartitionTableStatus> = {};
    for (const v of views) {
      const before = prev?.tables[v.table];
      tables[v.table] = {
        ...emptyStatus(v.mode),
        detached: before?.detached ?? [],
        storageFloorAt: before?.storageFloorAt ?? null,
        next: before?.next ?? null,
        detachPending: before?.detachPending ?? null,
        copyback: copybackChildren(v.table, catalog.others),
      };
    }
    const events: PartitionEvent[] = [];
    const record = (e: Omit<PartitionEvent, "at">) => {
      const ev = { at: this.now(), ...e };
      events.push(ev);
      this.logger.info(`Partition ${e.action}`, { ...e });
    };

    // Floors and the switch: meta reads only, cheap at any mode.
    const floors = await this.readFloors();
    const prunerStatus = this.deps.prunerFloorStatus?.() ?? null;

    let head: number | null = null;
    let rosterViolations: string[] = [];
    let ddl = false;

    if (partitioned.length > 0 || checked.length > 0 || plan.forceGuard.size > 0) {
      head = await this.readHead();
    }

    // 3. Invariants (partitioned tables) and the A4 roster check.
    const shapes = new Map<number, LeafShapeFacts>();
    if (partitioned.length > 0) {
      const regular = partitioned.flatMap((v) =>
        v.attached.filter((a) => parseLeafName(a.child.name)?.kind === "p").map((a) => a.child.oid),
      );
      for (const [oid, shape] of await s.readLeafShapes(regular)) shapes.set(oid, shape);
      for (const v of partitioned) tables[v.table].violations = this.invariants(v, shapes, width);
      rosterViolations = await this.rosterViolations(nowMs);
      if (rosterViolations.length > 0) {
        this.onset("roster", "A role runs a build without explorer-storage/2 while a table is partitioned", {
          roles: rosterViolations,
        });
      } else this.logged.delete("roster");
    }

    // 4. Create-ahead: never gated (only the dump window defers it while the runway is long).
    if (plan.ahead && head !== null) {
      for (const v of partitioned) {
        try {
          if (await this.createAhead(s, v, tables[v.table], catalog.others, head, width, floors, nowMs, record)) {
            ddl = true;
          }
        } catch (err) {
          this.noteError(`${v.table}: create-ahead failed: ${errorText(err)}`);
          record({ table: v.table, action: "create-failed", leaf: null, lo: null, hi: null, detail: errorText(err) });
        }
      }
    }

    // 5. Stale-CHECK guard: every pass, never gated, not even in the dump
    // window (design §2.8). Only the A1 selector's tables: none on today's store.
    // A drop attempt outside the tick and the boot pass is paced per table.
    const paced = plan.reason !== "tick" && plan.reason !== "boot";
    for (const v of checked) {
      try {
        const outcome = await this.guard(s, v, head, plan.forceGuard.has(v.table), paced, record);
        tables[v.table].staleCheck = outcome.status;
        if (outcome.dropped) ddl = true;
      } catch (err) {
        this.noteError(`${v.table}: stale-CHECK guard failed: ${errorText(err)}`);
      }
    }

    // 6. Retirement: gated.
    if (plan.retire && partitioned.length > 0) {
      const gates = await this.gates(nowMs, s);
      for (const v of partitioned) {
        const st = tables[v.table];
        if (st.violations.length > 0) {
          st.blockedBy = ["invariants"];
          continue;
        }
        try {
          if (await this.retire(s, v, st, floors, gates, nowMs, record)) ddl = true;
        } catch (err) {
          this.noteError(`${v.table}: retirement failed: ${errorText(err)}`);
          record({ table: v.table, action: "retire-failed", leaf: null, lo: null, hi: null, detail: errorText(err) });
        }
      }
    } else if (!plan.retire) {
      for (const v of partitioned) tables[v.table].blockedBy = prev?.tables[v.table]?.blockedBy ?? [];
    }

    // 7. Status: re-read the catalog after DDL, then sizes (manager-only, after its DDL, A2).
    if (ddl) catalog = await s.readCatalog();
    const finalViews = EXPLORER_HISTORY_TABLES.map((t) => viewOf(catalog.tables[t]));
    let sizes: Map<string, number> | null = null;
    const sizeTables = finalViews.filter((v) => v.mode === "partitioned").map((v) => v.table);
    if (plan.retire && sizeTables.length > 0) {
      try {
        sizes = await s.leafSizes(sizeTables);
      } catch (err) {
        this.logger.debug("Leaf sizes not read this tick", { error: errorText(err) });
      }
    }
    for (const v of finalViews) {
      const st = tables[v.table];
      st.mode = v.mode;
      this.describe(v, st, head, floors, sizes, prev?.tables[v.table] ?? null);
    }

    const next: Omit<ExplorerPartitionsRecord, "updatedAt"> = {
      enabled: this.config.enabled,
      width,
      ahead: this.config.ahead,
      head,
      retentionDays: this.config.retentionDays,
      pruneEnabled: floors.pruneEnabled,
      floorsAt: floors.record?.at ?? null,
      floorsHeld: prunerStatus?.held ?? false,
      floorsRefused: [...(prunerStatus?.refused ?? [])],
      rosterViolations,
      tables,
      lastPassAt: nowMs,
      lastError: this.lastError,
      recentEvents: [...(prev?.recentEvents ?? []), ...events].slice(-PARTITION_EVENTS_KEPT),
    };
    this.state = { ...next, updatedAt: nowMs };
    // A full tick (every few minutes) and any pass with DDL events always
    // persist: the record is the audit trail and the ledger DROP relies on.
    await this.publish(this.state, events.length > 0 || plan.retire);
  }

  /** Errors of the pass in progress; the record carries the last pass's. */
  private passErrors: string[] = [];
  private lastError: string | null = null;

  private noteError(message: string): void {
    this.passErrors.push(message);
    this.lastError = this.passErrors.join("; ").slice(0, 1_000);
    this.background.logFailure(this.logger, "error", "Partition maintenance error", { error: message });
  }

  private onset(key: string, message: string, meta: Record<string, unknown>): void {
    if (this.logged.has(key)) return;
    this.logged.add(key);
    this.logger.error(message, meta);
  }

  /** Publish the record: forced (written now) or offered through the change gate. */
  private async publish(state: ExplorerPartitionsRecord | null, force: boolean): Promise<void> {
    if (!state) return;
    const { updatedAt: _ignored, ...content } = state;
    const body = { ...content, lastError: this.lastError };
    if (force) {
      try {
        await this.record.write(body, this.now());
      } catch (err) {
        this.logger.warn("Could not persist the partition status record", { error: errorText(err) });
      }
    } else {
      await this.record.offer(body, this.now(), { keepalive: true });
    }
  }

  /** The amendment A1 selector: public.<t> itself plain, not a partition, carrying `<t>_legacy_range`. */
  private guardSelects(facts: HistoryTableFacts): boolean {
    return facts.relkind === "r" && !facts.isPartition && facts.legacyRange !== null;
  }

  private async readHead(): Promise<number | null> {
    const seen: number[] = [];
    try {
      seen.push(await this.deps.client.getBlockNumber());
    } catch {
      /* an RPC failure is tolerated (design §5.3) */
    }
    try {
      const last = await this.repos.meta.getNumber(META_EXPLORER_LAST_BLOCK);
      if (last !== undefined) seen.push(last);
    } catch {
      /* best effort */
    }
    try {
      const top = await this.repos.blocks.maxNumber();
      if (top !== null) seen.push(top);
    } catch {
      /* best effort */
    }
    const finite = seen.filter((n) => Number.isSafeInteger(n) && n >= 0);
    return finite.length > 0 ? Math.max(...finite) : null;
  }

  private async readFloors(): Promise<FloorFacts> {
    let record: RetentionFloorsRecord | undefined;
    let storage: TableNumbers = ZERO_TABLE_NUMBERS;
    let pruneEnabled: boolean | null;
    try {
      const st = await this.repos.retention.readState();
      record = st?.record;
      storage = st?.storage ?? ZERO_TABLE_NUMBERS;
    } catch (err) {
      this.logger.debug("Retention floors not readable this pass", { error: errorText(err) });
    }
    try {
      pruneEnabled = isExplorerPruneEnabled(await this.repos.meta.get(META_EXPLORER_PRUNE_ENABLED));
    } catch {
      pruneEnabled = null;
    }
    return { record, storage, pruneEnabled };
  }

  private async rosterViolations(nowMs: number): Promise<string[]> {
    const out: string[] = [];
    for (const role of ROSTER_ROLES) {
      let raw: string | undefined;
      try {
        raw = await this.repos.meta.get(`${ROLE_ROSTER_KEY_PREFIX}${role}`);
      } catch {
        continue;
      }
      if (!raw) continue;
      try {
        const rec = JSON.parse(raw) as { updatedAt?: unknown; capabilities?: unknown };
        const updatedAt = typeof rec.updatedAt === "number" ? rec.updatedAt : 0;
        if (nowMs - updatedAt > ROLE_ROSTER_STALE_MS) continue;
        const caps = Array.isArray(rec.capabilities) ? rec.capabilities : [];
        if (!caps.includes(EXPLORER_STORAGE_CAPABILITY)) out.push(role);
      } catch {
        out.push(role);
      }
    }
    return out;
  }

  private invariants(v: TableView, shapes: Map<number, LeafShapeFacts>, width: number): string[] {
    const out = [...v.odd];
    for (const a of v.attached) {
      const parsed = parseLeafName(a.child.name);
      if (!parsed || parsed.table !== v.table) {
        out.push(`${a.child.name}: attached child of ${v.table} with a name the manager does not own`);
        continue;
      }
      if (parsed.kind !== "p") {
        if (a.lo !== -Infinity) out.push(`${a.child.name}: ${parsed.kind} leaf must start at MINVALUE`);
        continue;
      }
      out.push(
        ...leafViolations(
          v.table,
          { name: a.child.name, lo: a.lo, hi: a.hi, reloptions: a.child.reloptions },
          shapes.get(a.child.oid),
          width,
        ),
      );
    }
    for (let i = 1; i < v.attached.length; i++) {
      if (v.attached[i].lo < v.attached[i - 1].hi) {
        out.push(`${v.attached[i - 1].child.name} and ${v.attached[i].child.name} overlap`);
      }
    }
    return out;
  }

  /**
   * Create-ahead for one partitioned table (design §5.3). Returns whether DDL ran.
   *
   * Target upper bound (⌊head/W⌋ + 1 + AHEAD)·W, leaves contiguous from the
   * highest attached upper bound, at most MAX_LEAVES_PER_TICK; a parent with
   * no leaf first gets `<t>_base`; a hole between attached leaves above the
   * floors is recreated (a critical violation); nothing is created below a
   * floor; inside the dump window only when the runway is under 1.5 leaves.
   */
  private async createAhead(
    s: IPartitionMaintenanceSession,
    v: TableView,
    st: PartitionTableStatus,
    others: readonly LeafNamedRelation[],
    head: number,
    width: number,
    floors: FloorFacts,
    nowMs: number,
    record: (e: Omit<PartitionEvent, "at">) => void,
  ): Promise<boolean> {
    if (v.facts.tailExists) return false; // a copy-back owns this name space (A3)
    const target = (Math.floor(head / width) + 1 + this.config.ahead) * width;
    // Never a leaf wholly below a floor: writers store nothing there (design §5.3).
    const floor = Math.max(floors.storage[v.table], floors.record?.floors[v.table] ?? 0);
    const pendingRange = v.pending?.bound?.kind === "range" ? v.pending.bound : null;
    const overlapsPending = (lo: number, hi: number): boolean =>
      pendingRange !== null && lo < pendingRange.hi && pendingRange.lo < hi;
    const wanted: LeafSpec[] = [];
    const holes: string[] = [];
    if (v.attached.length === 0 && v.pending === null) {
      // A parent with no leaf at all: a fresh store. Its base holds history below the first leaf.
      const bottom = Math.floor(head / width) * width;
      if (bottom > floor) wanted.push({ table: v.table, name: baseLeafName(v.table), lo: null, hi: bottom });
      let made = 0;
      for (let lo = bottom; lo < target && made < MAX_LEAVES_PER_TICK; lo += width) {
        if (lo + width <= floor) continue;
        wanted.push({ table: v.table, name: regularLeafName(v.table, lo, width), lo, hi: lo + width });
        made += 1;
      }
    } else {
      // A hole between attached leaves, above the floors: rows there would
      // fail, so it is recreated, and reported critical (it should never happen).
      for (let i = 1; i < v.attached.length; i++) {
        const gapLo = v.attached[i - 1].hi;
        const gapHi = v.attached[i].lo;
        if (gapHi <= gapLo) continue;
        if (gapLo % width !== 0 || gapHi % width !== 0) {
          st.violations.push(`hole [${gapLo}, ${gapHi}) is not aligned to ${width}-block leaves`);
          continue;
        }
        for (let lo = gapLo; lo < gapHi; lo += width) {
          if (lo + width <= floor) continue;
          if (overlapsPending(lo, lo + width)) {
            st.violations.push(`hole [${lo}, ${lo + width}) overlaps the detach-pending ${v.pending?.name ?? "leaf"}`);
            continue;
          }
          const name = regularLeafName(v.table, lo, width);
          wanted.push({ table: v.table, name, lo, hi: lo + width });
          holes.push(name);
        }
      }
      const highest = v.attached.length > 0 ? v.attached[v.attached.length - 1].hi : null;
      if (highest !== null && highest !== Infinity) {
        if (highest % width !== 0) {
          // No leaf can follow it: the live tail stops at this bound (A6's short leaf is not adopted).
          st.violations.push(`highest bound ${highest} is not a multiple of the leaf width ${width}`);
        } else {
          let made = 0;
          for (let lo = highest; lo < target && made < MAX_LEAVES_PER_TICK; lo += width) {
            if (lo + width <= floor) continue;
            wanted.push({ table: v.table, name: regularLeafName(v.table, lo, width), lo, hi: lo + width });
            made += 1;
          }
        }
      }
    }
    if (holes.length > 0) {
      st.violations.push(`missing ${holes.length === 1 ? "leaf" : "leaves"} ${holes.join(", ")} between attached leaves`);
    }
    if (wanted.length === 0 || !this.config.enabled) return false;
    const end = coverageEnd(v, head);
    const runway = end === null ? 0 : end - head;
    if (
      within(utcMinutes(nowMs), DUMP_WINDOW_UTC) &&
      runway >= DUMP_WINDOW_MIN_RUNWAY_LEAVES * width &&
      holes.length === 0
    ) {
      return false;
    }
    if (holes.length > 0) {
      this.onset(`hole:${v.table}`, "A partition is missing between attached leaves; recreating it", {
        table: v.table,
        leaves: holes,
      });
    }
    let ddl = false;
    for (const spec of wanted) {
      const clash = others.find((o) => o.name === spec.name);
      if (clash) {
        if (clash.parent !== null && clash.parent === tailTableName(v.table)) return ddl; // copy-back (A3)
        if (clash.isPartition || clash.relkind !== "r") {
          this.onset(`clash:${spec.name}`, "A relation with a leaf's name stands where the leaf must go", {
            table: v.table,
            leaf: spec.name,
            parent: clash.parent,
          });
          record({ table: v.table, action: "create-blocked", leaf: spec.name, lo: spec.lo, hi: spec.hi, detail: "name taken" });
          return ddl;
        }
        const dropped = await s.dropStrayLeaf(spec.name);
        if (dropped !== "dropped") {
          this.onset(`clash:${spec.name}`, "A non-empty unattached table holds a leaf's name; create-ahead stops for the table", {
            table: v.table,
            leaf: spec.name,
            outcome: dropped,
          });
          record({ table: v.table, action: "create-blocked", leaf: spec.name, lo: spec.lo, hi: spec.hi, detail: dropped });
          return ddl;
        }
        record({ table: v.table, action: "drop-stray", leaf: spec.name, lo: spec.lo, hi: spec.hi, detail: "empty, unattached" });
      }
      ddl = true;
      await s.createLeaf(spec);
      record({ table: v.table, action: "create", leaf: spec.name, lo: spec.lo, hi: spec.hi, detail: null });
    }
    return ddl;
  }

  /**
   * The stale-CHECK guard for one plain table the A1 selector picked (design
   * §2.8). With `paced`, a drop the lock turned away on this table under
   * GUARD_ATTEMPT_MIN_INTERVAL_MS ago is not attempted again.
   */
  private async guard(
    s: IPartitionMaintenanceSession,
    v: TableView,
    head: number | null,
    force: boolean,
    paced: boolean,
    record: (e: Omit<PartitionEvent, "at">) => void,
  ): Promise<{ status: NonNullable<PartitionTableStatus["staleCheck"]>; dropped: boolean }> {
    const check = v.facts.legacyRange!;
    const c = await s.readLegacyRangeLimit(v.table);
    const distance = c !== null && head !== null ? c - head : null;
    let level: "none" | "warn" | "critical" | "drop" = distance === null ? "none" : staleCheckLevel(distance);
    if (force) level = "drop";
    const status = { c, validated: check.validated, distance, level };
    if (level === "warn" || level === "critical") {
      this.onset(`stale-check:${v.table}:${level}`, "A cutover CHECK on a still-plain table nears the head", {
        table: v.table,
        c,
        head,
        distance,
        level,
      });
    }
    if (level !== "drop" || !this.config.enabled || v.facts.oid === null) {
      return { status, dropped: false };
    }
    if (paced && this.guardPaced(v.table)) return { status, dropped: false };
    this.lastGuardAttemptAt.set(v.table, Date.now());
    const outcome = await s.dropLegacyRange(v.table, v.facts.oid);
    // Only an attempt the lock turned away (or one that threw) paces the next:
    // after a drop, or a table that changed under the lock, nothing is left to retry.
    if (outcome !== "timeout") this.lastGuardAttemptAt.delete(v.table);
    record({
      table: v.table,
      action: outcome === "dropped" ? "drop-check" : `drop-check-${outcome}`,
      leaf: null,
      lo: null,
      hi: c,
      detail: force ? "a write hit the CHECK" : `C - head = ${distance}`,
    });
    if (outcome === "dropped") {
      this.logger.error("Dropped a stale cutover CHECK so live inserts keep landing", {
        table: v.table,
        c,
        head,
        forced: force,
      });
    }
    return { status: { ...status, level: outcome === "dropped" ? "none" : level }, dropped: outcome === "dropped" };
  }

  /** The retirement gates of this pass (design §5.4 condition 5), read once. */
  private async gates(nowMs: number, s: IPartitionMaintenanceSession): Promise<Gates> {
    const blockedBy: string[] = [];
    if (!this.config.enabled) blockedBy.push("disabled");
    if (!(this.config.retentionDays > 0)) blockedBy.push("retention");
    if (!insideRetireBand(nowMs, this.config.retireWindowUtc)) blockedBy.push("window");
    if (blockedBy.length > 0) return { blockedBy };
    try {
      if (!isExplorerPruneEnabled(await this.repos.meta.get(META_EXPLORER_PRUNE_ENABLED))) blockedBy.push("switch");
    } catch {
      blockedBy.push("switch");
    }
    try {
      if (await s.dumpSessionActive()) blockedBy.push("dump");
    } catch {
      blockedBy.push("dump");
    }
    if (!(await this.lagGateOpen())) blockedBy.push("lag");
    try {
      if (this.deps.dexLiveTailBehind && (await this.deps.dexLiveTailBehind())) blockedBy.push("dex");
    } catch {
      blockedBy.push("dex");
    }
    return { blockedBy };
  }

  /** Sticky 500/150 explorer lag gate; fails closed when the lag cannot be read. */
  private async lagGateOpen(): Promise<boolean> {
    try {
      const last = await this.repos.meta.getNumber(META_EXPLORER_LAST_BLOCK);
      if (last === undefined) return false;
      const lag = (await this.deps.client.getBlockNumber()) - last;
      if (this.lagOpen && lag > LAG_PAUSE_BLOCKS) this.lagOpen = false;
      else if (!this.lagOpen && lag <= LAG_RESUME_BLOCKS) this.lagOpen = true;
      return this.lagOpen;
    } catch {
      return false;
    }
  }

  /**
   * Retirement for one partitioned table (design §5.4, amendment A2): at most
   * one DDL step per table per tick, oldest first. A pending detach is
   * FINALIZEd first; a leaf this manager detached on an earlier tick is
   * dropped after re-verification; otherwise the lowest leaf, once eligible,
   * gets its storage floor raised and is detached CONCURRENTLY.
   * Returns whether DDL ran.
   */
  private async retire(
    s: IPartitionMaintenanceSession,
    v: TableView,
    st: PartitionTableStatus,
    floors: FloorFacts,
    gates: Gates,
    nowMs: number,
    record: (e: Omit<PartitionEvent, "at">) => void,
  ): Promise<boolean> {
    const t = v.table;
    // The ledger: forget leaves that no longer exist; a 'detaching' entry whose
    // leaf is attached and not pending never started its DETACH (crash before).
    const ledger: DetachedLeafEntry[] = [];
    for (const e of st.detached) {
      const attached = v.attached.some((a) => a.child.name === e.leaf);
      const pending = v.pending?.name === e.leaf;
      if (attached && e.state === "detaching") continue;
      if (!attached && !pending) {
        const facts = await s.detachedLeafFacts(e.leaf);
        if (!facts) {
          record({ table: t, action: "gone", leaf: e.leaf, lo: e.lo, hi: e.hi, detail: "no longer in the catalog" });
          continue;
        }
        ledger.push({ ...e, state: "detached" });
        continue;
      }
      ledger.push(e);
    }
    st.detached = ledger;

    // 1. A pending detach: FINALIZE, behind the gates and the A2 pre-check.
    if (v.pending) {
      const pendingLeaf = v.pending.name;
      const since = st.detachPending?.leaf === pendingLeaf ? st.detachPending.since : nowMs;
      st.detachPending = { leaf: pendingLeaf, since };
      // One this manager did not start (no ledger entry) is still finalized:
      // it blocks every other DETACH on the parent, and finishing a detach
      // destroys nothing. It never enters the ledger, so the manager never
      // drops it (design §5.4: only what the record lists as its own).
      const own = st.detached.some((e) => e.leaf === pendingLeaf);
      if (!own) {
        this.onset(`foreign-pending:${pendingLeaf}`, "A detach this manager did not start is pending; it will be finalized and left in place", {
          table: t,
          leaf: pendingLeaf,
        });
      }
      if (gates.blockedBy.length > 0) {
        st.blockedBy = [...gates.blockedBy];
        return false;
      }
      if (await s.oldTransactions(OLD_TRANSACTION_SEC)) {
        st.blockedBy = ["old-transaction"];
        return false;
      }
      const outcome = await s.finalizeDetach(t, pendingLeaf);
      record({
        table: t,
        action: outcome === "detached" ? "finalize" : "finalize-timeout",
        leaf: pendingLeaf,
        lo: null,
        hi: null,
        detail: own ? null : "not detached by this manager: left in place, never dropped",
      });
      if (outcome === "detached") {
        st.detachPending = null;
        st.detached = st.detached.map((e) => (e.leaf === pendingLeaf ? { ...e, state: "detached" } : e));
        return true;
      }
      return false;
    }
    st.detachPending = null;

    // 2. A leaf detached on an earlier tick: DROP after re-verification.
    const detached = st.detached.find((e) => e.state === "detached" && e.at < nowMs);
    if (detached) {
      if (gates.blockedBy.length > 0) {
        st.blockedBy = [...gates.blockedBy];
        return false;
      }
      const facts = await s.detachedLeafFacts(detached.leaf);
      const storageFloor = floors.storage[t];
      const refusal = !facts
        ? "gone"
        : parseLeafName(detached.leaf)?.table !== t
          ? "name"
          : facts.relkind !== "r"
            ? "relkind"
            : facts.isPartition
              ? "still a partition"
              : facts.upperLimit === null
                ? "no bound CHECK"
                : facts.upperLimit > storageFloor
                  ? `bound ${facts.upperLimit} above the storage floor ${storageFloor}`
                  : null;
      if (refusal !== null) {
        if (refusal === "gone") {
          st.detached = st.detached.filter((e) => e !== detached);
          record({ table: t, action: "gone", leaf: detached.leaf, lo: detached.lo, hi: detached.hi, detail: null });
          return false;
        }
        st.violations.push(`${detached.leaf}: DROP refused (${refusal})`);
        record({ table: t, action: "drop-refused", leaf: detached.leaf, lo: detached.lo, hi: detached.hi, detail: refusal });
        return false;
      }
      const outcome = await s.dropDetachedLeaf(detached.leaf, storageFloor);
      record({
        table: t,
        action: outcome === "dropped" ? "drop" : `drop-${outcome}`,
        leaf: detached.leaf,
        lo: detached.lo,
        hi: detached.hi,
        detail: null,
      });
      if (outcome === "dropped") {
        st.detached = st.detached.filter((e) => e !== detached);
        return true;
      }
      if (outcome === "refused") st.violations.push(`${detached.leaf}: DROP refused under its lock`);
      return false;
    }

    // 3. The lowest attached leaf, once eligible. With retention off nothing
    // ever is: no cutoff exists to be past.
    if (!(this.config.retentionDays > 0)) {
      st.next = null;
      st.blockedBy = ["retention"];
      return false;
    }
    const lowest = v.attached[0];
    if (!lowest || lowest.hi === Infinity) {
      st.next = null;
      return false;
    }
    const leaf = lowest.child.name;
    const hi = lowest.hi;
    const held: string[] = [];
    const record_ = floors.record;
    const retentionFloor = record_?.floors[t] ?? 0;
    const policy = { days: this.config.retentionDays, txMult: this.config.txRetentionMultiplier };
    const sameCandidate = st.next?.leaf === leaf && st.next.hi === hi;
    // Condition 2 (design §5.4): the floor has stood at or above hi for the
    // grace. Either clock proves it. floorSince is when this manager first saw
    // it there for this candidate (kept in `next`, so it survives a restart;
    // a floor seen below hi starts it again). The floors record's `at` is the
    // last raise of any floor (a lowering keeps it and can only have lowered
    // this one to where it is now), so a quiet `at` proves it too. `at` alone
    // never ran out while the pruner raised some floor on every 30 s pass
    // (reviews mgr-1, ops-1).
    const floorSince =
      !record_ || retentionFloor < hi ? null : sameCandidate && st.next?.floorSince != null ? st.next.floorSince : nowMs;
    if (!record_ || floorSince === null) held.push("floor");
    else if (nowMs - floorSince < RETIRE_FLOOR_GRACE_SEC * 1000 && nowMs / 1000 - record_.at < RETIRE_FLOOR_GRACE_SEC) {
      held.push("grace");
    }
    if (held.length === 0) {
      const ts = await this.repos.blocks.tsAtOrBelow(hi - 1);
      const cutoff = policy.days > 0 ? retentionCutoff(policy, t, Math.floor(nowMs / 1000)) : -Infinity;
      if (ts === null || !(ts < cutoff)) held.push("chain-time");
    }
    if (held.length > 0) {
      st.next = { leaf, hi, eligibleSince: null, floorSince };
      st.blockedBy = held;
      return false;
    }
    const eligibleSince = sameCandidate && st.next?.eligibleSince != null ? st.next.eligibleSince : nowMs;
    st.next = { leaf, hi, eligibleSince, floorSince };
    // Forward consumers (design §5.4 condition 4), held at most CONSUMER_HOLD_HOURS past eligibility.
    const behind: string[] = [];
    for (const key of CONSUMER_WATERMARKS[t]) {
      const wm = await this.repos.meta.getNumber(key);
      if (wm !== undefined && wm < hi - 1) behind.push(`consumer:${key}`);
    }
    const holdExpired = nowMs - eligibleSince >= this.config.consumerHoldHours * 3_600_000;
    if (behind.length > 0 && !holdExpired) {
      st.blockedBy = behind;
      return false;
    }
    if (gates.blockedBy.length > 0) {
      st.blockedBy = [...gates.blockedBy];
      return false;
    }
    // A2 pre-checks: an old transaction on the parent or the leaf, or an
    // anti-wraparound vacuum on the leaf, would make DETACH wait on it.
    if (await s.oldLockHolders([`public.${t}`, `public.${leaf}`], OLD_TRANSACTION_SEC)) {
      st.blockedBy = ["old-lock"];
      return false;
    }
    if (await s.wraparoundVacuumRunning(leaf)) {
      st.blockedBy = ["wraparound-vacuum"];
      return false;
    }
    if (behind.length > 0) {
      this.logger.warn("Retiring a leaf a consumer has not passed: the hold expired", {
        table: t,
        leaf,
        consumers: behind,
        holdHours: this.config.consumerHoldHours,
      });
      record({ table: t, action: "consumer-hold-expired", leaf, lo: null, hi, detail: behind.join(",") });
    }
    // Storage floor first (monotonic): writers then skip below hi (design §5.4).
    if (floors.storage[t] < hi) {
      await this.raiseStorageFloor(t, hi);
      st.storageFloor = hi;
      st.storageFloorAt = this.now();
      record({ table: t, action: "storage-floor", leaf, lo: null, hi, detail: null });
    }
    // The intent is durable before the DETACH is issued, so a crash at any
    // point leaves a ledger entry the next tick reconciles (crash → re-read).
    const lo = lowest.lo === -Infinity ? null : lowest.lo;
    st.detached = [...st.detached.filter((e) => e.leaf !== leaf), { leaf, lo, hi, at: this.now(), state: "detaching" }];
    await this.writeIntent(t, st);
    const outcome = await s.detachConcurrently(t, leaf);
    st.blockedBy = [];
    st.next = null;
    if (outcome === "detached") {
      st.detached = st.detached.map((e) => (e.leaf === leaf ? { ...e, state: "detached", at: this.now() } : e));
      record({ table: t, action: "detach", leaf, lo, hi, detail: null });
    } else {
      st.detachPending = { leaf, since: this.now() };
      record({ table: t, action: "detach-pending", leaf, lo, hi, detail: "cut short after phase 1; FINALIZE next tick" });
    }
    return true;
  }

  /** Write the ledger entry before a DETACH; refuses the DETACH when it cannot be made durable. */
  private async writeIntent(table: ExplorerHistoryTable, st: PartitionTableStatus): Promise<void> {
    const base = this.state ?? null;
    const tables = { ...(base?.tables ?? {}), [table]: st };
    const content: Omit<ExplorerPartitionsRecord, "updatedAt"> = {
      enabled: this.config.enabled,
      width: this.width ?? EXPLORER_PARTITION_BLOCKS,
      ahead: this.config.ahead,
      head: base?.head ?? null,
      retentionDays: this.config.retentionDays,
      pruneEnabled: base?.pruneEnabled ?? null,
      floorsAt: base?.floorsAt ?? null,
      floorsHeld: base?.floorsHeld ?? false,
      floorsRefused: base?.floorsRefused ?? [],
      rosterViolations: base?.rosterViolations ?? [],
      tables,
      lastPassAt: base?.lastPassAt ?? null,
      lastError: this.lastError,
      recentEvents: base?.recentEvents ?? [],
    };
    await this.record.write(content, this.now());
    this.state = { ...content, updatedAt: this.now() };
  }

  /** explorer:storage_floors, per-table max (design §5.4); this manager is its only writer. */
  private async raiseStorageFloor(table: ExplorerHistoryTable, hi: number): Promise<void> {
    const current = (await this.repos.retention.readState())?.storage ?? ZERO_TABLE_NUMBERS;
    const next: Record<string, number> = {};
    for (const t of EXPLORER_HISTORY_TABLES) next[t] = current[t];
    next[table] = Math.max(current[table], hi);
    await this.repos.meta.set(META_EXPLORER_STORAGE_FLOORS, JSON.stringify(next));
  }

  /** Fill the descriptive fields of one table's status from the final catalog view. */
  private describe(
    v: TableView,
    st: PartitionTableStatus,
    head: number | null,
    floors: FloorFacts,
    sizes: Map<string, number> | null,
    prev: PartitionTableStatus | null,
  ): void {
    st.retentionFloor = floors.record?.floors[v.table] ?? 0;
    st.storageFloor = Math.max(st.storageFloor, floors.storage[v.table]);
    if (v.mode !== "partitioned") {
      st.detached = v.mode === "plain" ? [] : st.detached;
      return;
    }
    st.leaves = v.attached.length;
    const first = v.attached[0];
    const last = v.attached[v.attached.length - 1];
    st.lowestLo = first && first.lo !== -Infinity ? first.lo : null;
    st.highestHi = last && last.hi !== Infinity ? last.hi : null;
    if (head !== null) {
      const end = coverageEnd(v, head);
      st.runwayBlocks = end === null ? 0 : end - head;
      st.runwayHours = Math.round((st.runwayBlocks / CHAIN_BLOCKS_PER_HOUR) * 10) / 10;
    }
    if (!v.pending) st.detachPending = null;
    else if (st.detachPending?.leaf !== v.pending.name) {
      st.detachPending = { leaf: v.pending.name, since: prev?.detachPending?.leaf === v.pending.name ? prev.detachPending.since : this.now() };
    }
    const legacyName = legacyLeafName(v.table);
    const legacy = v.attached.find((a) => a.child.name === legacyName);
    st.legacy = legacy
      ? { attached: true, c: legacy.hi, bytes: sizes?.get(legacyName) ?? prev?.legacy?.bytes ?? null, xidAge: legacy.child.xidAge }
      : st.detached.some((e) => e.leaf === legacyName)
        ? { attached: false, c: st.detached.find((e) => e.leaf === legacyName)!.hi, bytes: null, xidAge: null }
        : null;
    if (sizes) {
      let total = 0;
      for (const a of v.attached) total += sizes.get(a.child.name) ?? 0;
      st.bytes = total;
    } else {
      st.bytes = prev?.bytes ?? null;
    }
  }
}

/** Children of public.<t>_tail (amendment A3): reported, never touched. */
function copybackChildren(table: ExplorerHistoryTable, others: readonly LeafNamedRelation[]): string[] {
  const tail = tailTableName(table);
  return others.filter((o) => o.parent === tail).map((o) => o.name);
}
