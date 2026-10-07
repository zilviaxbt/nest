import { childFor, listLiveChildren, relkindOf } from "../pgCatalog";
import { approxPgCount } from "../pgCount";
import type {
  AddressEntity,
  AddressRelationship,
  AddressStat,
  EntityLabel,
  EntityType,
  NftCollectionWindowStats,
  StoredBlock,
  StoredContractCreation,
  StoredLog,
  StoredNativeTransfer,
  StoredNft1155Balance,
  StoredNft1155Transfer,
  StoredNftCollection,
  StoredNftSale,
  StoredNftToken,
  StoredNftTransfer,
  StoredTokenTransfer,
  StoredTransaction,
} from "../../../types";
import type { PgDatabase, PgExecutor } from "../../PgDatabase";
import type {
  AddressTouch,
  BlockWindowCounts,
  HolderBalance,
  BlockedBlock,
  BlockedBlockSummary,
  ExplorerGapSummary,
  IExplorerGapRepository,
  IExplorerMeta,
  IExplorerRepositories,
  Nft1155ApplyResult,
  Nft1155LogRow,
  NftCollectionStats,
  NftHolderDistribution,
  NftLeaderboardRow,
  NftLeaderboardSort,
  NftSaleAggregates,
  NftSaleCursor,
  NftTransferLogRow,
  NftVenueCount,
  RelTransferAgg,
  RelTxAgg,
  TxDirection,
  TxReceiptData,
} from "./IExplorerRepositories";
import type { IExplorerRetentionRepository, RetentionState } from "./IExplorerRepositories";
import { META_EXPLORER_DELTA_FLOOR_BLOCK } from "./IExplorerRepositories";
import { type BalanceDelta, mergeBalanceDeltas, parseDeltaFloor } from "./balanceDeltas";
import { aggregate1155Deltas, coalesceNftOwnership, NFT_BURN_ADDRESSES } from "./NftRepository";
import { classifyPartitionWriteError } from "./partitionErrors";
import {
  DEFAULT_PARTITION_TIMEOUTS,
  PARTITION_MAINTENANCE_APP,
  type PartitionAdminTimeouts,
  PgPartitionAdmin,
} from "./PgPartitionAdmin";
import {
  EXPLORER_HISTORY_TABLES,
  type ExplorerHistoryTable,
  META_EXPLORER_LEGACY_PREFIX,
  META_EXPLORER_RETENTION_FLOORS,
  META_EXPLORER_STORAGE_FLOORS,
  parseLegacyLo,
  parseRetentionFloors,
  parseStorageFloors,
  RETENTION_WRITE_VIEW_KEYS,
  type RetentionFloorsRecord,
  type RetentionWriteView,
  serializeRetentionFloors,
  type TableNumbers,
  writeViewFromMeta,
  ZERO_TABLE_NUMBERS,
} from "./retentionFloors";
import type { LiveChild } from "../pgCatalog";

const MAX_HI = Number.MAX_SAFE_INTEGER;
const PG_PARAM_LIMIT = 60000;

/** Runs `fn` in a transaction (a fresh client on the pool, or the current one if nested). */
type Batch = <T>(fn: (exec: PgExecutor) => Promise<T>) => Promise<T>;

/**
 * Bulk INSERT `rows` (each an ordered value tuple matching `columns`) with a
 * conflict clause, chunked to stay under Postgres's parameter limit. Returns the
 * rows produced by `returning` (empty when omitted), flattened across chunks.
 */
async function bulkInsert(
  exec: PgExecutor,
  table: string,
  columns: string[],
  rows: unknown[][],
  conflict: string,
  returning = "",
): Promise<Record<string, unknown>[]> {
  if (rows.length === 0) return [];
  const perRow = columns.length;
  const chunkSize = Math.max(1, Math.floor(PG_PARAM_LIMIT / perRow));
  const out: Record<string, unknown>[] = [];
  for (let i = 0; i < rows.length; i += chunkSize) {
    const chunk = rows.slice(i, i + chunkSize);
    const params: unknown[] = [];
    const tuples = chunk.map((r) => {
      const placeholders = r.map((v) => {
        params.push(v);
        return `$${params.length}`;
      });
      return `(${placeholders.join(",")})`;
    });
    const sql =
      `INSERT INTO ${table} (${columns.join(", ")}) VALUES ${tuples.join(", ")} ${conflict}` +
      (returning ? ` RETURNING ${returning}` : "");
    const res = await exec.query(sql, params);
    if (returning) out.push(...res.rows);
  }
  return out;
}

/**
 * Deadlock guard: fix ONE shared total order for an aggregated delta batch
 * before its ON CONFLICT upsert. Postgres takes each row's lock in VALUES
 * order, and these batches are built in Map-insertion (block-content decode)
 * order — so a gap-heal replay and the live tail upserting an overlapping key
 * set lock the same rows in opposite orders and deadlock (~239/5d, clustered
 * 08:00-11:00Z). The order carries no meaning; every writer agreeing on it is
 * the whole fix — the second writer queues instead of deadlocking. Plain
 * string compare on the conflict key; copies, never mutates the caller's
 * array. Sorting BEFORE bulkInsert also keeps the order consistent across its
 * parameter-limit chunks, which run as separate statements in one transaction.
 */
function sortByConflictKey<T>(rows: T[], key: (row: T) => string): T[] {
  return [...rows].sort((a, b) => {
    const ka = key(a);
    const kb = key(b);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
}

/**
 * One bounded retention chunk for the ExplorerPruner: delete at most `limit`
 * rows with ts < cutoffTs from the table itself, never from a partition.
 *
 * ctid identifies a tuple only within one physical relation, so on a
 * partitioned parent `WHERE ctid IN (SELECT ctid ...)` without ONLY would
 * match the ctids picked in one partition against every other partition and
 * delete unrelated in-retention rows. Both the DELETE and its subquery
 * therefore name ONLY the table. On a plain table ONLY changes nothing.
 *
 * The relkind is read before every chunk. On a partitioned table (Explorer
 * Plan A) retention is the retirement of whole partitions, so the chunk
 * deletes nothing and reports 0, which the pruner's drain reads as drained.
 * Should the table be swapped to a partitioned parent between that read and
 * the DELETE, ONLY scans the empty parent itself: 0 rows, never a leaf. A
 * table that is missing or of another kind is refused loudly, as the DELETE
 * itself would have failed.
 */
async function pruneChunkOnly(
  exec: PgExecutor,
  table: ExplorerHistoryTable,
  cutoffTs: number,
  limit: number,
): Promise<number> {
  const kind = await relkindOf(exec, `public.${table}`);
  if (kind === "p") return 0;
  if (kind !== "r") {
    throw new Error(`explorer prune: public.${table} is ${kind === undefined ? "missing" : `relkind '${kind}'`}`);
  }
  const res = await exec.query(
    `DELETE FROM ONLY public.${table} WHERE ctid IN (SELECT ctid FROM ONLY public.${table} WHERE ts < $1 LIMIT $2)`,
    [cutoffTs, limit],
  );
  return res.rowCount ?? 0;
}

// ----------------------------- retention floors ------------------------------

/** One meta read of several keys; every floors read (writer, publisher, readers) is this statement. */
const META_KEYS_SQL = `SELECT key, value FROM meta WHERE key = ANY($1::text[])`;

async function readMetaKeys(exec: PgExecutor, keys: readonly string[]): Promise<Map<string, string>> {
  const { rows } = await exec.query<{ key: string; value: string }>(META_KEYS_SQL, [[...keys]]);
  return new Map(rows.map((r) => [r.key, r.value]));
}

/** What user-facing reads apply: the retention floors, and the legacy leaf bounds counts scale by. */
interface ReaderFloors {
  /** Per table: no row below this block is shown (the retention floor; 0 = everything). */
  readonly floors: TableNumbers;
  /** Per table: `lo` of `explorer:partitioning:legacy:<table>`, once the cutover swapped it. */
  readonly legacyLo: Partial<Record<ExplorerHistoryTable, number>>;
}

const OPEN_READER_FLOORS: ReaderFloors = { floors: ZERO_TABLE_NUMBERS, legacyLo: {} };
const READER_FLOOR_KEYS = [
  META_EXPLORER_RETENTION_FLOORS,
  ...EXPLORER_HISTORY_TABLES.map((t) => `${META_EXPLORER_LEGACY_PREFIX}${t}`),
];

/** Default staleness of the per-process reader floors (design §4.1). */
export const RETENTION_FLOOR_TTL_MS = 30_000;

/**
 * The retention floors user-facing reads apply, read at most once per TTL per
 * process and shared by every repository set built over one pool (so the
 * transaction-bound sets too). Floors move once per pruner pass; on a plain
 * table the pruner's deletes already hide what a floor would, so a stale floor
 * there changes nothing, and once partitioned a floor at most this old only
 * keeps rows today's pruner has just deleted visible a little longer. A
 * missing key reads as 0 and a failed read keeps the last value read (0
 * before the first), failing open to "everything stored is visible". A read
 * runs on the caller's own executor, so a reader inside a transaction never
 * waits for a second pool connection, and concurrent misses share one read.
 * The process's own floor writes invalidate it.
 */
class RetentionFloorCache {
  private value: ReaderFloors | undefined;
  private readAt = 0;
  private inflight: { promise: Promise<ReaderFloors> } | null = null;
  /** Bumped by every invalidation, so a read that started before one never repopulates the cache. */
  private generation = 0;

  constructor(
    private readonly ttlMs: number,
    private readonly now: () => number,
  ) {}

  public read(exec: PgExecutor): Promise<ReaderFloors> {
    if (this.value && this.now() - this.readAt < this.ttlMs) return Promise.resolve(this.value);
    if (this.inflight) return this.inflight.promise;
    const holder: { promise: Promise<ReaderFloors> } = { promise: this.fetch(exec, this.generation) };
    this.inflight = holder;
    void holder.promise.finally(() => {
      if (this.inflight === holder) this.inflight = null;
    });
    return holder.promise;
  }

  public invalidate(): void {
    this.value = undefined;
    this.inflight = null;
    this.generation++;
  }

  private async fetch(exec: PgExecutor, generation: number): Promise<ReaderFloors> {
    try {
      const values = await readMetaKeys(exec, READER_FLOOR_KEYS);
      const record = parseRetentionFloors(values.get(META_EXPLORER_RETENTION_FLOORS));
      const legacyLo: Partial<Record<ExplorerHistoryTable, number>> = {};
      for (const t of EXPLORER_HISTORY_TABLES) {
        const lo = parseLegacyLo(values.get(`${META_EXPLORER_LEGACY_PREFIX}${t}`));
        if (lo !== undefined) legacyLo[t] = lo;
      }
      const view: ReaderFloors = { floors: record?.floors ?? ZERO_TABLE_NUMBERS, legacyLo };
      if (generation === this.generation) {
        this.value = view;
        this.readAt = this.now();
      }
      return view;
    } catch {
      return this.value ?? OPEN_READER_FLOORS;
    }
  }
}

/**
 * How much of a partition's row estimate a floor-scaled count keeps (design
 * §4.4): a partition wholly at or above the floor counts in full, one wholly
 * below counts 0, and one the floor cuts counts the part of its range above
 * the floor, assuming uniform density. The legacy partition starts at
 * MINVALUE, so its range starts at the `lo` the cutover recorded; a MINVALUE
 * partition without one (a fresh store's base) and any bound that is not a
 * finite range count in full. Never used on a plain table.
 */
function floorWeight(view: ReaderFloors, t: ExplorerHistoryTable): (child: LiveChild) => number {
  const floor = view.floors[t];
  return (child) => {
    const b = child.bound;
    if (!b || b.kind !== "range" || b.hi === Infinity) return 1;
    if (b.hi <= floor) return 0;
    const lo = b.lo === -Infinity ? view.legacyLo[t] : b.lo;
    if (lo === undefined || lo >= floor) return 1;
    if (b.hi <= lo) return 0;
    return (b.hi - floor) / (b.hi - lo);
  };
}

/** Where every repository reads its floors from (one cache per pool). */
type FloorSource = (exec: PgExecutor) => Promise<ReaderFloors>;

class PgRetentionRepository implements IExplorerRetentionRepository {
  constructor(
    private readonly exec: PgExecutor,
    private readonly cache: RetentionFloorCache,
  ) {}

  public async readForWrite(): Promise<RetentionWriteView> {
    // The floors, the storage floors and the operator's prune switch, in one statement.
    return writeViewFromMeta(await readMetaKeys(this.exec, RETENTION_WRITE_VIEW_KEYS));
  }

  public async readState(): Promise<RetentionState> {
    const values = await readMetaKeys(this.exec, [META_EXPLORER_RETENTION_FLOORS, META_EXPLORER_STORAGE_FLOORS]);
    return {
      record: parseRetentionFloors(values.get(META_EXPLORER_RETENTION_FLOORS)),
      storage: parseStorageFloors(values.get(META_EXPLORER_STORAGE_FLOORS)),
    };
  }

  public async writeRecord(record: RetentionFloorsRecord): Promise<void> {
    await this.exec.query(
      `INSERT INTO meta (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      [META_EXPLORER_RETENTION_FLOORS, serializeRetentionFloors(record)],
    );
    this.cache.invalidate();
  }
}

// --------------------------------- mappers ----------------------------------

interface BlockRow {
  number: number;
  hash: string;
  parent_hash: string | null;
  ts: number;
  miner: string | null;
  gas_used: string;
  gas_limit: string;
  base_fee: string | null;
  tx_count: number;
  native_value: string;
  token_transfer_count: number;
  contract_deployments: number;
  failed_tx_count: number;
  indexed_at: number;
}
function toBlock(r: BlockRow): StoredBlock {
  return {
    number: r.number,
    hash: r.hash,
    parentHash: r.parent_hash,
    ts: r.ts,
    miner: r.miner,
    gasUsed: r.gas_used,
    gasLimit: r.gas_limit,
    baseFee: r.base_fee,
    txCount: r.tx_count,
    nativeValue: r.native_value,
    tokenTransferCount: r.token_transfer_count,
    contractDeployments: r.contract_deployments,
    failedTxCount: r.failed_tx_count,
    indexedAt: r.indexed_at,
  };
}

interface TxRow {
  hash: string;
  block_number: number;
  block_hash: string | null;
  ts: number;
  tx_index: number;
  from_addr: string;
  to_addr: string | null;
  created_contract: string | null;
  nonce: number | null;
  value: string;
  gas: string | null;
  gas_price: string | null;
  max_fee: string | null;
  max_priority_fee: string | null;
  tx_type: number | null;
  input: string;
  method_selector: string | null;
  method_name: string | null;
  status: number | null;
  gas_used: string | null;
  effective_gas_price: string | null;
  fee: string | null;
  log_count: number;
  token_transfer_count: number;
  category: string | null;
  error: string | null;
}
function toTx(r: TxRow): StoredTransaction {
  return {
    hash: r.hash,
    blockNumber: r.block_number,
    blockHash: r.block_hash,
    ts: r.ts,
    txIndex: r.tx_index,
    from: r.from_addr,
    to: r.to_addr,
    createdContract: r.created_contract,
    nonce: r.nonce,
    value: r.value,
    gas: r.gas,
    gasPrice: r.gas_price,
    maxFee: r.max_fee,
    maxPriorityFee: r.max_priority_fee,
    txType: r.tx_type,
    input: r.input,
    methodSelector: r.method_selector,
    methodName: r.method_name,
    status: r.status,
    gasUsed: r.gas_used,
    effectiveGasPrice: r.effective_gas_price,
    fee: r.fee,
    logCount: r.log_count,
    tokenTransferCount: r.token_transfer_count,
    category: r.category,
    error: r.error,
  };
}

interface LogRow {
  tx_hash: string;
  log_index: number;
  block_number: number;
  ts: number;
  address: string;
  topic0: string | null;
  topic1: string | null;
  topic2: string | null;
  topic3: string | null;
  data: string;
  event_name: string | null;
  decoded: string | null;
  decoder: string | null;
}
function toLog(r: LogRow): StoredLog {
  return {
    txHash: r.tx_hash,
    logIndex: r.log_index,
    blockNumber: r.block_number,
    ts: r.ts,
    address: r.address,
    topic0: r.topic0,
    topic1: r.topic1,
    topic2: r.topic2,
    topic3: r.topic3,
    data: r.data,
    eventName: r.event_name,
    decoded: r.decoded,
    decoder: r.decoder,
  };
}

interface TransferRow {
  chain_id: number;
  tx_hash: string;
  log_index: number;
  block_number: number;
  ts: number;
  token: string;
  from_addr: string;
  to_addr: string;
  amount: string;
  decimals: number | null;
  symbol: string | null;
  name: string | null;
  is_mint: number;
  is_burn: number;
}
function toTransfer(r: TransferRow): StoredTokenTransfer {
  return {
    chainId: r.chain_id,
    txHash: r.tx_hash,
    logIndex: r.log_index,
    blockNumber: r.block_number,
    ts: r.ts,
    token: r.token,
    from: r.from_addr,
    to: r.to_addr,
    amount: r.amount,
    decimals: r.decimals,
    symbol: r.symbol,
    name: r.name,
    isMint: r.is_mint,
    isBurn: r.is_burn,
  };
}

interface NtRow {
  tx_hash: string;
  block_number: number;
  ts: number;
  from_addr: string;
  to_addr: string;
  value: string;
  is_internal: number;
}
function toNt(r: NtRow): StoredNativeTransfer {
  return {
    txHash: r.tx_hash,
    blockNumber: r.block_number,
    ts: r.ts,
    from: r.from_addr,
    to: r.to_addr,
    value: r.value,
    isInternal: r.is_internal,
  };
}

interface CcRow {
  address: string;
  creator: string;
  tx_hash: string;
  block_number: number;
  ts: number;
  bytecode_hash: string | null;
  is_proxy: number;
  implementation: string | null;
}
function toCc(r: CcRow): StoredContractCreation {
  return {
    address: r.address,
    creator: r.creator,
    txHash: r.tx_hash,
    blockNumber: r.block_number,
    ts: r.ts,
    bytecodeHash: r.bytecode_hash,
    isProxy: r.is_proxy,
    implementation: r.implementation,
  };
}

interface RelRow {
  src: string;
  dst: string;
  first_ts: number;
  last_ts: number;
  tx_count: number;
  success_count: number;
  fail_count: number;
  native_value: string;
  token_transfer_count: number;
  contract_calls: number;
}
function toRel(r: RelRow): AddressRelationship {
  return {
    src: r.src,
    dst: r.dst,
    firstTs: r.first_ts,
    lastTs: r.last_ts,
    txCount: r.tx_count,
    successCount: r.success_count,
    failCount: r.fail_count,
    nativeValue: r.native_value,
    tokenTransferCount: r.token_transfer_count,
    contractCalls: r.contract_calls,
  };
}

// ------------------------------- repositories --------------------------------

const BLOCK_COLS = [
  "number", "hash", "parent_hash", "ts", "miner", "gas_used", "gas_limit", "base_fee",
  "tx_count", "native_value", "token_transfer_count", "contract_deployments",
  "failed_tx_count", "indexed_at",
];
function blockValues(b: StoredBlock): unknown[] {
  return [
    b.number, b.hash, b.parentHash, b.ts, b.miner, b.gasUsed, b.gasLimit, b.baseFee,
    b.txCount, b.nativeValue, b.tokenTransferCount, b.contractDeployments, b.failedTxCount,
    b.indexedAt,
  ];
}
const BLOCK_CONFLICT = `ON CONFLICT(number) DO UPDATE SET
  hash=excluded.hash, parent_hash=excluded.parent_hash, ts=excluded.ts, miner=excluded.miner,
  gas_used=excluded.gas_used, gas_limit=excluded.gas_limit, base_fee=excluded.base_fee,
  tx_count=excluded.tx_count, native_value=excluded.native_value,
  token_transfer_count=excluded.token_transfer_count,
  contract_deployments=excluded.contract_deployments,
  failed_tx_count=excluded.failed_tx_count, indexed_at=excluded.indexed_at`;

class PgBlockRepository {
  constructor(private readonly exec: PgExecutor, private readonly batch: Batch) {}
  public async upsert(b: StoredBlock): Promise<void> {
    await bulkInsert(this.exec, "blocks", BLOCK_COLS, [blockValues(b)], BLOCK_CONFLICT);
  }
  public async upsertMany(blocks: StoredBlock[]): Promise<number[]> {
    if (!blocks.length) return [];
    return this.batch(async (exec) => {
      // Novelty first: DO NOTHING + RETURNING reports exactly the rows that had
      // no prior blocks row (the token_transfers freshness idiom). A concurrent
      // inserter wins the speculative insert, so a raced duplicate reports as
      // NOT new here — never counted twice.
      const inserted = await bulkInsert(
        exec,
        "blocks",
        BLOCK_COLS,
        blocks.map(blockValues),
        `ON CONFLICT(number) DO NOTHING`,
        "number",
      );
      const novel = new Set(inserted.map((r) => Number(r.number)));
      // Re-ingested blocks still refresh their row (receipt-fidelity fields like
      // failed_tx_count only arrive on re-ingest) — update just the conflicted
      // subset, which is empty on the hot live path.
      const existing = blocks.filter((b) => !novel.has(b.number));
      if (existing.length) {
        await bulkInsert(exec, "blocks", BLOCK_COLS, existing.map(blockValues), BLOCK_CONFLICT);
      }
      return blocks.map((b) => b.number).filter((n) => novel.has(n));
    });
  }
  public async getByNumber(n: number): Promise<StoredBlock | undefined> {
    const { rows } = await this.exec.query<BlockRow>(`SELECT * FROM blocks WHERE number=$1`, [n]);
    return rows[0] ? toBlock(rows[0]) : undefined;
  }
  public async getByHash(hash: string): Promise<StoredBlock | undefined> {
    const { rows } = await this.exec.query<BlockRow>(`SELECT * FROM blocks WHERE hash=$1`, [
      hash.toLowerCase(),
    ]);
    return rows[0] ? toBlock(rows[0]) : undefined;
  }
  public async latest(limit: number, before?: number): Promise<StoredBlock[]> {
    const { rows } =
      before != null
        ? await this.exec.query<BlockRow>(
            `SELECT * FROM blocks WHERE number < $1 ORDER BY number DESC LIMIT $2`,
            [before, limit],
          )
        : await this.exec.query<BlockRow>(`SELECT * FROM blocks ORDER BY number DESC LIMIT $1`, [
            limit,
          ]);
    return rows.map(toBlock);
  }
  public async count(): Promise<number> {
    // Estimated: exact COUNT(*) here is a full heap scan — see approxPgCount.
    return approxPgCount(this.exec, "blocks", async () => {
      const { rows } = await this.exec.query<{ c: number }>(`SELECT COUNT(*) AS c FROM blocks`);
      return rows[0].c;
    });
  }
  public async maxNumber(): Promise<number | null> {
    const { rows } = await this.exec.query<{ n: number | null }>(`SELECT MAX(number) AS n FROM blocks`);
    return rows[0]?.n ?? null;
  }
  public async minNumber(): Promise<number | null> {
    const { rows } = await this.exec.query<{ n: number | null }>(`SELECT MIN(number) AS n FROM blocks`);
    return rows[0]?.n ?? null;
  }
  public async minNumberSince(since: number): Promise<number | null> {
    // Ordered LIMIT 1 seek on idx_blocks_ts, not MIN() over the match set —
    // block numbers are monotone in ts, so the first row at/after the cutoff
    // IS the minimum, without aggregating millions of retained rows.
    const { rows } = await this.exec.query<{ n: number }>(
      `SELECT number AS n FROM blocks WHERE ts >= $1 ORDER BY ts ASC LIMIT 1`,
      [since],
    );
    return rows[0] != null ? Number(rows[0].n) : null;
  }
  public async maxNumberBefore(before: number): Promise<number | null> {
    // idx_blocks_ts (ts DESC) read from the first entry below the cutoff; the
    // number tiebreak sorts only the one timestamp group it lands in (about
    // ten blocks share a second on this chain).
    const { rows } = await this.exec.query<{ n: number }>(
      `SELECT number AS n FROM blocks WHERE ts < $1 ORDER BY ts DESC, number DESC LIMIT 1`,
      [before],
    );
    return rows[0] != null ? Number(rows[0].n) : null;
  }
  public async tsAtOrBelow(number: number): Promise<number | null> {
    const { rows } = await this.exec.query<{ ts: number }>(
      `SELECT ts FROM blocks WHERE number <= $1 ORDER BY number DESC LIMIT 1`,
      [number],
    );
    return rows[0] != null ? Number(rows[0].ts) : null;
  }
  public async countInRange(from: number, to: number): Promise<number> {
    if (from > to) return 0;
    const { rows } = await this.exec.query<{ c: number }>(
      `SELECT COUNT(*) AS c FROM blocks WHERE number >= $1 AND number <= $2`,
      [from, to],
    );
    return rows[0]?.c ?? 0;
  }
  public async countsSince(since: number): Promise<BlockWindowCounts> {
    // One idx_blocks_ts range aggregate. ::bigint keeps pg's OID-20 parser in
    // play — SUM(bigint) is NUMERIC, which the driver returns as a string.
    const { rows } = await this.exec.query<{ blocks: number; tx: number; tt: number }>(
      `SELECT COUNT(*)::bigint AS blocks,
              COALESCE(SUM(tx_count), 0)::bigint AS tx,
              COALESCE(SUM(token_transfer_count), 0)::bigint AS tt
       FROM blocks WHERE ts >= $1`,
      [since],
    );
    const r = rows[0];
    return {
      blocks: Number(r?.blocks ?? 0),
      txCount: Number(r?.tx ?? 0),
      tokenTransferCount: Number(r?.tt ?? 0),
    };
  }
}

const TX_COLS = [
  "hash", "block_number", "block_hash", "ts", "tx_index", "from_addr", "to_addr",
  "created_contract", "nonce", "value", "gas", "gas_price", "max_fee", "max_priority_fee",
  "tx_type", "input", "method_selector", "method_name", "status", "gas_used",
  "effective_gas_price", "fee", "log_count", "token_transfer_count", "category", "error",
];
function txValues(t: StoredTransaction): unknown[] {
  return [
    t.hash, t.blockNumber, t.blockHash, t.ts, t.txIndex, t.from, t.to, t.createdContract, t.nonce,
    t.value, t.gas, t.gasPrice, t.maxFee, t.maxPriorityFee, t.txType, t.input, t.methodSelector,
    t.methodName, t.status, t.gasUsed, t.effectiveGasPrice, t.fee, t.logCount, t.tokenTransferCount,
    t.category, t.error,
  ];
}
/** The relation the transactions two-step checks the shape of, and updates while it is plain. */
const TX_RELATION = "public.transactions";

/**
 * Step 2 of the transactions upsert: the old `ON CONFLICT(hash) DO UPDATE`
 * SET list, as one UPDATE of one relation, restricted to rows it would
 * actually change. 16 parameters per row (hash, then the 15 updated columns).
 */
const TX_UPDATE_PARAMS_PER_ROW = 16;
const TX_UPDATE_CHUNK = Math.floor(PG_PARAM_LIMIT / TX_UPDATE_PARAMS_PER_ROW);
function txUpdateSql(relation: string, rowCount: number): string {
  const tuples: string[] = [];
  for (let r = 0; r < rowCount; r++) {
    const b = r * TX_UPDATE_PARAMS_PER_ROW;
    tuples.push(
      `($${b + 1}::text, $${b + 2}::bigint, $${b + 3}::text, $${b + 4}::bigint, $${b + 5}::int, ` +
        `$${b + 6}::text, $${b + 7}::text, $${b + 8}::int, $${b + 9}::text, $${b + 10}::text, ` +
        `$${b + 11}::text, $${b + 12}::bigint, $${b + 13}::bigint, $${b + 14}::text, $${b + 15}::text, $${b + 16}::text)`,
    );
  }
  return `UPDATE ${relation} AS t SET
  block_number = v.block_number, block_hash = v.block_hash, ts = v.ts, tx_index = v.tx_index,
  to_addr = v.to_addr, created_contract = v.created_contract,
  status = COALESCE(v.status, t.status), gas_used = COALESCE(v.gas_used, t.gas_used),
  effective_gas_price = COALESCE(v.egp, t.effective_gas_price), fee = COALESCE(v.fee, t.fee),
  log_count = v.log_count, token_transfer_count = v.ttc,
  category = v.category, error = v.error, method_name = v.method_name
FROM (VALUES ${tuples.join(", ")})
  AS v(hash, block_number, block_hash, ts, tx_index, to_addr, created_contract, status, gas_used,
       egp, fee, log_count, ttc, category, error, method_name)
WHERE t.hash = v.hash
  AND (t.block_number, t.block_hash, t.ts, t.tx_index, t.to_addr, t.created_contract, t.status,
       t.gas_used, t.effective_gas_price, t.fee, t.log_count, t.token_transfer_count,
       t.category, t.error, t.method_name)
      IS DISTINCT FROM
      (v.block_number, v.block_hash, v.ts, v.tx_index, v.to_addr, v.created_contract,
       COALESCE(v.status, t.status), COALESCE(v.gas_used, t.gas_used),
       COALESCE(v.egp, t.effective_gas_price), COALESCE(v.fee, t.fee),
       v.log_count, v.ttc, v.category, v.error, v.method_name)`;
}
function txUpdateValues(t: StoredTransaction): unknown[] {
  return [
    t.hash, t.blockNumber, t.blockHash, t.ts, t.txIndex, t.to, t.createdContract, t.status, t.gasUsed,
    t.effectiveGasPrice, t.fee, t.logCount, t.tokenTransferCount, t.category, t.error, t.methodName,
  ];
}

/**
 * The copies step 1 did NOT insert, in input order. DO NOTHING inserts, in
 * VALUES order, the first copy of a hash that reaches a partition without
 * it, and RETURNING reports exactly those (hash, block_number) pairs, so a
 * copy counts as inserted while its pair still has an unclaimed returned
 * row. Keyed on the pair rather than the hash alone so that, on a
 * partitioned table, two copies of one hash in different partitions are
 * told apart.
 */
function conflictedTxCopies(
  sent: readonly StoredTransaction[],
  inserted: readonly Record<string, unknown>[],
): StoredTransaction[] {
  const unclaimed = new Map<string, number>();
  for (const r of inserted) {
    const key = `${String(r.hash)}@${Number(r.block_number)}`;
    unclaimed.set(key, (unclaimed.get(key) ?? 0) + 1);
  }
  const conflicted: StoredTransaction[] = [];
  for (const t of sent) {
    const key = `${t.hash}@${t.blockNumber}`;
    const left = unclaimed.get(key) ?? 0;
    if (left > 0) unclaimed.set(key, left - 1);
    else conflicted.push(t);
  }
  return conflicted;
}

/**
 * Fold a later conflicted copy of a hash onto an earlier one bound for the
 * same relation, the way two upserts in a row with the old ON CONFLICT
 * clause would have stacked: the later copy wins every overwritten column,
 * and the four receipt columns keep the earlier value when the later one is
 * null (COALESCE). Applying the fold once equals applying the copies in
 * order, so step 2 needs one UPDATE row per hash.
 */
function foldTxCopies(earlier: StoredTransaction, later: StoredTransaction): StoredTransaction {
  return {
    ...later,
    status: later.status ?? earlier.status,
    gasUsed: later.gasUsed ?? earlier.gasUsed,
    effectiveGasPrice: later.effectiveGasPrice ?? earlier.effectiveGasPrice,
    fee: later.fee ?? earlier.fee,
  };
}

/**
 * The relations step 2 updates, resolved from the catalog inside the
 * caller's transaction every time it runs. Nothing is cached across windows:
 * a cached map goes stale when an operator swaps or un-swaps the table with
 * the explorer live, and every conflicted window would then fail against a
 * renamed relation until a restart (amendment A7). One catalog read per
 * conflicted window, none on the all-new live path.
 *
 * Plain table: everything goes to public.transactions. Partitioned parent: a
 * row goes to the attached partition its block_number routes to, which is
 * the only place its conflict can have happened (the hash key is
 * per-partition), so the update can never move a row out of its partition's
 * bounds. The parent itself is never an update target, and neither is a
 * child that is not a plain table; a row no attached partition covers (one
 * marked detach-pending since step 1, say) fails the window, which retries.
 * Each group is folded per hash and sorted by hash (the deadlock guard every
 * multi-row writer here shares). setReceiptData locks these rows in the same
 * order, relation by name and then hash, so keep the two in step.
 */
async function txUpdateTargets(
  exec: PgExecutor,
  conflicted: readonly StoredTransaction[],
): Promise<Array<[relation: string, rows: StoredTransaction[]]>> {
  const kind = await relkindOf(exec, TX_RELATION);
  let route: (t: StoredTransaction) => string;
  if (kind === "r") {
    route = () => TX_RELATION;
  } else if (kind === "p") {
    const children = await listLiveChildren(exec, TX_RELATION);
    route = (t) => {
      const child = childFor(children, t.blockNumber);
      if (!child) {
        throw new Error(
          `transactions upsert: no attached partition of ${TX_RELATION} holds block ${t.blockNumber} for conflicted ${t.hash}`,
        );
      }
      if (child.relkind !== "r") {
        throw new Error(`transactions upsert: refusing to update ${child.relation} (relkind '${child.relkind}')`);
      }
      return child.relation;
    };
  } else {
    throw new Error(
      `transactions upsert: ${TX_RELATION} is ${kind === undefined ? "missing" : `relkind '${kind}'`}`,
    );
  }
  const groups = new Map<string, Map<string, StoredTransaction>>();
  for (const t of conflicted) {
    const relation = route(t);
    let byHash = groups.get(relation);
    if (!byHash) {
      byHash = new Map();
      groups.set(relation, byHash);
    }
    const earlier = byHash.get(t.hash);
    byHash.set(t.hash, earlier ? foldTxCopies(earlier, t) : t);
  }
  return [...groups.keys()]
    .sort()
    .map((relation) => [relation, sortByConflictKey([...groups.get(relation)!.values()], (t) => t.hash)]);
}

class PgTransactionRepository {
  constructor(
    private readonly exec: PgExecutor,
    private readonly batch: Batch,
    private readonly floors: FloorSource,
  ) {}
  /** The transactions retention floor user-facing reads apply (Explorer Plan A PR-2). */
  private async floor(): Promise<number> {
    return (await this.floors(this.exec)).floors.transactions;
  }
  public async upsert(t: StoredTransaction): Promise<void> {
    await this.upsertMany([t]);
  }
  /**
   * Insert-if-absent, then a conditional update of the rows that conflicted,
   * in one transaction (Explorer Plan A). It replaces
   * `ON CONFLICT(hash) DO UPDATE`, whose target cannot be inferred on a
   * partitioned parent that has no key of its own (42P10), and ends in the
   * same rows on either shape:
   *
   *   1. `INSERT ... ON CONFLICT DO NOTHING RETURNING hash, block_number`.
   *      Targetless, so it arbitrates on the unique key of whatever relation
   *      the row lands in (the plain table's primary key, or a partition's).
   *      On the hot live path every row is new and this is the only statement.
   *   2. Only for the copies that did not come back: the old SET list as an
   *      UPDATE of the relation each one conflicted in (txUpdateTargets),
   *      skipping rows it would leave unchanged, so a re-ingest no longer
   *      rewrites every one of its transactions and all their index entries.
   *
   * A concurrent writer of the same hash makes step 1 wait and then skip the
   * row, and step 2 then updates the committed row, as DO UPDATE would have.
   */
  public async upsertMany(txs: StoredTransaction[]): Promise<void> {
    if (!txs.length) return;
    await this.batch(async (exec) => {
      const inserted = await bulkInsert(
        exec,
        "transactions",
        TX_COLS,
        txs.map(txValues),
        `ON CONFLICT DO NOTHING`,
        "hash, block_number",
      );
      const conflicted = conflictedTxCopies(txs, inserted);
      if (conflicted.length === 0) return;
      for (const [relation, rows] of await txUpdateTargets(exec, conflicted)) {
        for (let i = 0; i < rows.length; i += TX_UPDATE_CHUNK) {
          const chunk = rows.slice(i, i + TX_UPDATE_CHUNK);
          await exec.query(txUpdateSql(relation, chunk.length), chunk.flatMap(txUpdateValues));
        }
      }
    });
  }
  public async get(hash: string): Promise<StoredTransaction | undefined> {
    // Every user-facing read below adds `block_number >= floor`: the rows
    // below it are exactly the ones today's pruner deletes (retentionFloors.ts),
    // and on a partitioned table the predicate prunes the partitions below it
    // at plan time (node-postgres plans each unnamed statement with its values).
    const { rows } = await this.exec.query<TxRow>(`SELECT * FROM transactions WHERE hash=$1 AND block_number >= $2`, [
      hash.toLowerCase(),
      await this.floor(),
    ]);
    // A hash is unique in a plain table. Once partitioned it is unique per
    // partition, and a deep reorg that moves a transaction across a partition
    // boundary leaves a copy on each side (Plan A amendment A10); the newer
    // block is the one the old single-row upsert would have kept. Picked here
    // rather than by ORDER BY, which would read every partition's probe anyway.
    let newest: TxRow | undefined;
    for (const r of rows) if (!newest || Number(r.block_number) > Number(newest.block_number)) newest = r;
    return newest ? toTx(newest) : undefined;
  }
  public async latest(limit: number, before?: number, beforeTx = 0): Promise<StoredTransaction[]> {
    const floor = await this.floor();
    // Composite cursor via Pg row-value comparison; (before, 0) reproduces the
    // legacy bare-block `block_number < before` exactly. The cursor implies
    // block_number <= before, but a row comparison does not prune partitions
    // (PostgreSQL 16), so that bound is spelled out beside the floor, as in
    // PgTokenTransferRepository.byToken.
    const { rows } =
      before != null
        ? await this.exec.query<TxRow>(
            `SELECT * FROM transactions WHERE (block_number, tx_index) < ($1, $2) AND block_number >= $4 AND block_number <= $1 ORDER BY block_number DESC, tx_index DESC LIMIT $3`,
            [before, beforeTx, limit, floor],
          )
        : await this.exec.query<TxRow>(
            `SELECT * FROM transactions WHERE block_number >= $2 ORDER BY block_number DESC, tx_index DESC LIMIT $1`,
            [limit, floor],
          );
    return rows.map(toTx);
  }
  public async byBlock(blockNumber: number, limit = 1000): Promise<StoredTransaction[]> {
    // A block below the floor shows no transactions, as today once pruned.
    if (blockNumber < (await this.floor())) return [];
    const { rows } = await this.exec.query<TxRow>(
      `SELECT * FROM transactions WHERE block_number=$1 ORDER BY tx_index ASC LIMIT $2`,
      [blockNumber, limit],
    );
    return rows.map(toTx);
  }
  public async byAddress(
    address: string,
    direction: TxDirection,
    limit: number,
    before = MAX_HI,
    beforeTx = 0,
  ): Promise<StoredTransaction[]> {
    const a = address.toLowerCase();
    const floor = await this.floor();
    // The (block, txIndex) cursor and its spelled-out partition-pruning bound
    // block_number <= before, as in latest, in every probe below.
    if (direction === "from") {
      const { rows } = await this.exec.query<TxRow>(
        `SELECT * FROM transactions WHERE from_addr=$1 AND (block_number, tx_index) < ($2, $3) AND block_number >= $5 AND block_number <= $2 ORDER BY block_number DESC, tx_index DESC LIMIT $4`,
        [a, before, beforeTx, limit, floor],
      );
      return rows.map(toTx);
    }
    if (direction === "to") {
      const { rows } = await this.exec.query<TxRow>(
        `SELECT * FROM transactions WHERE to_addr=$1 AND (block_number, tx_index) < ($2, $3) AND block_number >= $5 AND block_number <= $2 ORDER BY block_number DESC, tx_index DESC LIMIT $4`,
        [a, before, beforeTx, limit, floor],
      );
      return rows.map(toTx);
    }
    // "all" as two ordered LIMIT probes (idx_tx_from_block / idx_tx_to_block)
    // instead of an OR predicate, whose BitmapOr materializes EVERY matching row
    // for a hot address before the top-N sort. UNION, not UNION ALL: a
    // self-transfer (from_addr = to_addr) matches both branches and must not
    // duplicate — same shape as PgSwapRepository.recentByWallet. The floor is
    // in both probes, so neither spends its LIMIT on rows the result drops.
    const { rows } = await this.exec.query<TxRow>(
      `SELECT * FROM (
         (SELECT * FROM transactions WHERE from_addr=$1 AND (block_number, tx_index) < ($2, $3) AND block_number >= $5 AND block_number <= $2 ORDER BY block_number DESC, tx_index DESC LIMIT $4)
         UNION
         (SELECT * FROM transactions WHERE to_addr=$1 AND (block_number, tx_index) < ($2, $3) AND block_number >= $5 AND block_number <= $2 ORDER BY block_number DESC, tx_index DESC LIMIT $4)
       ) u ORDER BY block_number DESC, tx_index DESC LIMIT $4`,
      [a, before, beforeTx, limit, floor],
    );
    return rows.map(toTx);
  }
  public async count(): Promise<number> {
    // Estimated: exact COUNT(*) here is a full heap scan — see approxPgCount.
    // Partitioned: each partition scaled to its part above the floor.
    const view = await this.floors(this.exec);
    return approxPgCount(
      this.exec,
      "transactions",
      async () => {
        const { rows } = await this.exec.query<{ c: number }>(`SELECT COUNT(*) AS c FROM transactions`);
        return rows[0].c;
      },
      floorWeight(view, "transactions"),
    );
  }
  public async countForAddress(address: string): Promise<number> {
    const a = address.toLowerCase();
    const { rows } = await this.exec.query<{ c: number }>(
      `SELECT COUNT(*) AS c FROM transactions WHERE (from_addr=$1 OR to_addr=$1) AND block_number >= $2`,
      [a, await this.floor()],
    );
    return rows[0].c;
  }
  /**
   * Pending-receipt backlog, ESTIMATED.
   *
   * The exact form is `COUNT(*) FROM transactions WHERE gas_used IS NULL`, an
   * index-only scan of idx_tx_unenriched — currently ~1 GiB — and MetricsService
   * calls this on the dashboard poll cadence, so it repeated forever for a
   * number nobody acts on to the row. That is the same failure approxPgCount
   * was written for (see pgCount.ts), which cannot be used here because it is
   * table-level and this needs a WHERE.
   *
   * idx_tx_unenriched is `ON transactions(block_number DESC) WHERE gas_used IS
   * NULL` — a PARTIAL index whose entries are exactly the pending rows, so its
   * reltuples IS this count. One catalog row instead of a gigabyte. Falls back
   * to the exact count when the index has never been analyzed (reltuples < 0),
   * which is cheap precisely when it is true.
   *
   * Partitioned (Explorer Plan A): idx_tx_unenriched then indexes only the
   * legacy partition, and the parent has no reltuples, so the estimate is the
   * sum over the attached partitions' partial indexes (their only partial
   * index is the unenriched one), read from the catalog without opening a
   * partition (pgCatalog.ts) and never exact.
   */
  public async countMissingReceipts(): Promise<number> {
    const { rows } = await this.exec.query<{ kind: string | null; c: string | number | null }>(
      `SELECT (SELECT relkind::text FROM pg_class WHERE oid = to_regclass('public.transactions')) AS kind,
              (SELECT reltuples::bigint FROM pg_class WHERE oid = to_regclass('public.idx_tx_unenriched')) AS c`,
    );
    if (rows[0]?.kind === "p") {
      const leaves = await this.exec.query<{ c: string | number | null }>(
        `SELECT COALESCE(SUM(GREATEST(ic.reltuples, 0)::bigint), 0)::bigint AS c
           FROM pg_inherits i
           JOIN pg_index x ON x.indrelid = i.inhrelid
           JOIN pg_class ic ON ic.oid = x.indexrelid
          WHERE i.inhparent = to_regclass('public.transactions') AND NOT i.inhdetachpending
            AND x.indpred IS NOT NULL`,
      );
      return Number(leaves.rows[0]?.c ?? 0);
    }
    const estimate = rows[0]?.c == null ? -1 : Number(rows[0].c);
    if (estimate >= 0) return estimate;
    const exact = await this.exec.query<{ c: number }>(
      `SELECT COUNT(*) AS c FROM transactions WHERE gas_used IS NULL`,
    );
    return exact.rows[0].c;
  }
  public async blocksMissingReceipts(limit: number): Promise<number[]> {
    const { rows } = await this.exec.query<{ block_number: number }>(
      `SELECT DISTINCT block_number FROM transactions WHERE gas_used IS NULL ORDER BY block_number DESC LIMIT $1`,
      [limit],
    );
    return rows.map((r) => r.block_number);
  }
  public async pruneOlderThanChunk(cutoffTs: number, limit: number): Promise<number> {
    // Bounded prune (the swaps ctid-loop pattern): the subquery seeks old rows
    // via idx_tx_ts and the outer DELETE hits at most `limit` of them, so a
    // huge backlog is drained across short transactions instead of one
    // unbounded full-scan DELETE holding locks for minutes. Plain tables only
    // (pruneChunkOnly).
    return pruneChunkOnly(this.exec, "transactions", cutoffTs, limit);
  }
  public async setReceiptData(rows: TxReceiptData[]): Promise<void> {
    if (!rows.length) return;
    // One batched UPDATE ... FROM (VALUES ...) per block, keyed on the block
    // as well as the hash. node-postgres sends unnamed statements, so each
    // execution is planned with $1 known: on a partitioned table the planner
    // prunes to the one partition holding that block and probes its hash key,
    // where a hash-only join would have to visit every partition.
    const byBlock = new Map<number, TxReceiptData[]>();
    for (const r of rows) {
      if (!Number.isSafeInteger(r.blockNumber)) {
        throw new Error(`setReceiptData: ${r.hash} has no block number`);
      }
      const group = byBlock.get(r.blockNumber);
      if (group) group.push(r);
      else byBlock.set(r.blockNumber, [r]);
    }
    await this.batch(async (exec) => {
      // Deadlock guard. Before any UPDATE, lock every row of the call with the
      // row lock the UPDATEs take anyway, in the order the upsert's step 2
      // locks re-ingested rows in: relation by name, then hash, each by plain
      // string compare (txUpdateTargets); on today's table, hash order. A
      // re-ingest and a receipt pass that share rows then queue instead of
      // deadlocking, and the UPDATEs find their rows already locked, so the
      // order their plan visits rows in stops mattering. Left to the plan, a
      // per-block UPDATE drives from the block index and, on today's table,
      // locks a block in tx_index DESC order, which deadlocked (40P01)
      // against step 2 on a single shared block. Postgres sorts before it
      // locks (LockRows sits above the Sort). tableoid::regclass names the
      // partition a row is in (the table itself while plain); it may print
      // without the schema step 2's names carry, which leaves the order of
      // one schema's partitions unchanged. COLLATE "C" compares bytes, as
      // plain string compare does on these ASCII names and hashes, whatever
      // the database collation.
      await exec.query(
        `SELECT 1 FROM transactions
          WHERE block_number = ANY($1::bigint[]) AND hash = ANY($2::text[])
          ORDER BY tableoid::regclass::text COLLATE "C", hash COLLATE "C"
            FOR NO KEY UPDATE`,
        [[...byBlock.keys()], rows.map((r) => r.hash.toLowerCase())],
      );
      const perRow = 5;
      const chunkSize = Math.max(1, Math.floor((PG_PARAM_LIMIT - 1) / perRow));
      for (const [blockNumber, group] of byBlock) {
        for (let i = 0; i < group.length; i += chunkSize) {
          const chunk = group.slice(i, i + chunkSize);
          const params: unknown[] = [blockNumber];
          const tuples = chunk.map((r) => {
            params.push(r.hash.toLowerCase(), r.status, r.gasUsed, r.effectiveGasPrice, r.fee);
            const b = params.length;
            return `($${b - 4}::text, $${b - 3}::int, $${b - 2}::text, $${b - 1}::text, $${b}::text)`;
          });
          await exec.query(
            `UPDATE transactions AS t SET
               status = v.status, gas_used = v.gas_used,
               effective_gas_price = v.egp, fee = v.fee
             FROM (VALUES ${tuples.join(", ")}) AS v(hash, status, gas_used, egp, fee)
             WHERE t.block_number = $1 AND t.hash = v.hash`,
            params,
          );
        }
      }
    });
  }
}

class PgLogRepository {
  constructor(
    private readonly exec: PgExecutor,
    private readonly batch: Batch,
    private readonly floors: FloorSource,
  ) {}
  public async insertMany(logs: StoredLog[]): Promise<void> {
    if (!logs.length) return;
    // Targetless DO NOTHING: it arbitrates on the unique key of the relation
    // each row lands in. On the plain table that is the primary key
    // (tx_hash, log_index), its only unique index, so nothing changes; on a
    // partitioned parent, which has no key of its own (a target would fail
    // with 42P10), it is the partition's key.
    await this.batch((exec) =>
      bulkInsert(
        exec,
        "logs",
        [
          "tx_hash", "log_index", "block_number", "ts", "address", "topic0", "topic1", "topic2",
          "topic3", "data", "event_name", "decoded", "decoder",
        ],
        logs.map((l) => [
          l.txHash, l.logIndex, l.blockNumber, l.ts, l.address, l.topic0, l.topic1, l.topic2,
          l.topic3, l.data, l.eventName, l.decoded, l.decoder,
        ]),
        `ON CONFLICT DO NOTHING`,
      ),
    );
  }
  public async byTx(hash: string, blockNumber: number): Promise<StoredLog[]> {
    // The transaction's own block: on a partitioned table this is a probe of
    // one partition's key instead of every partition's (byTx hints, Explorer
    // Plan A PR-2). Below the logs floor the answer is [], as once pruned.
    // Should a deep reorg have moved the transaction (amendment A10), the
    // rows its old block left behind are no longer shown with it.
    if (blockNumber < (await this.floors(this.exec)).floors.logs) return [];
    const { rows } = await this.exec.query<LogRow>(
      `SELECT * FROM logs WHERE block_number=$2 AND tx_hash=$1 ORDER BY log_index ASC`,
      [hash.toLowerCase(), blockNumber],
    );
    return rows.map(toLog);
  }
  public async pruneOlderThanChunk(cutoffTs: number, limit: number): Promise<number> {
    // Bounded ctid prune (see transactions) seeking via idx_logs_ts. Without
    // that index the final short chunk of every pass would be a full scan of
    // the largest table in the database.
    return pruneChunkOnly(this.exec, "logs", cutoffTs, limit);
  }
}

class PgTokenTransferRepository {
  constructor(
    private readonly exec: PgExecutor,
    private readonly batch: Batch,
    private readonly floors: FloorSource,
  ) {}
  /** The token_transfers retention floor user-facing reads apply (Explorer Plan A PR-2). */
  private async floor(): Promise<number> {
    return (await this.floors(this.exec)).floors.token_transfers;
  }
  public async insertMany(transfers: StoredTokenTransfer[]): Promise<void> {
    if (!transfers.length) return;
    // Rows only. Balance deltas used to ride this statement's RETURNING (PK
    // novelty, gated on balances:covered_from); they are now applied by
    // CoreIndexer from BLOCK novelty through applyBalanceDeltas, so this
    // stores exactly the rows it always stored and reads nothing back.
    // Targetless DO NOTHING for the reason PgLogRepository.insertMany gives:
    // the plain table's primary key (tx_hash, log_index) is its only unique
    // index, and a partition arbitrates on its own key.
    await this.batch((exec) =>
      bulkInsert(
        exec,
        "token_transfers",
        [
          "chain_id", "tx_hash", "log_index", "block_number", "ts", "token", "from_addr",
          "to_addr", "amount", "decimals", "symbol", "name", "is_mint", "is_burn",
        ],
        transfers.map((t) => [
          t.chainId, t.txHash, t.logIndex, t.blockNumber, t.ts, t.token, t.from, t.to, t.amount,
          t.decimals, t.symbol, t.name, t.isMint, t.isBurn,
        ]),
        `ON CONFLICT DO NOTHING`,
      ),
    );
  }
  public async applyBalanceDeltas(deltas: readonly BalanceDelta[]): Promise<void> {
    // Merged per (token, address) so the statement never reaches one row
    // twice, and sorted by that conflict key — see sortByConflictKey.
    const rows = mergeBalanceDeltas(deltas);
    if (!rows.length) return;
    // BigInt carried as a decimal STRING into the NUMERIC column: raw uint256
    // amounts overflow a double, so the arithmetic stays exact end to end.
    await this.batch((exec) =>
      bulkInsert(
        exec,
        "token_balances",
        ["token", "address", "balance"],
        rows.map((d) => [d.token, d.address, d.delta.toString()]),
        `ON CONFLICT(token, address) DO UPDATE SET balance = token_balances.balance + excluded.balance`,
      ),
    );
  }
  public async seedDeltaFloor(block: number): Promise<{ block: number; seeded: boolean }> {
    if (!Number.isSafeInteger(block) || block < 0) {
      throw new Error(`refusing to seed explorer:delta_floor_block with ${block}`);
    }
    // Insert-if-absent: a concurrent seeder's uncommitted row makes this wait,
    // then do nothing, so exactly one value is ever stored. The read is a
    // separate statement on purpose — its fresh snapshot sees that winner,
    // which a CTE sharing the INSERT's snapshot would not.
    const inserted = await this.exec.query<{ value: string }>(
      `INSERT INTO meta (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING RETURNING value`,
      [META_EXPLORER_DELTA_FLOOR_BLOCK, String(block)],
    );
    if (inserted.rows.length > 0) return { block, seeded: true };
    const { rows } = await this.exec.query<{ value: string }>(`SELECT value FROM meta WHERE key=$1`, [
      META_EXPLORER_DELTA_FLOOR_BLOCK,
    ]);
    const stored = parseDeltaFloor(rows[0]?.value);
    if (stored === undefined) throw new Error("explorer:delta_floor_block vanished while being seeded");
    return { block: stored, seeded: false };
  }
  public async backfillBalances(): Promise<number> {
    return this.batch(async (exec) => {
      // This one statement aggregates ~2x token_transfers (220M+ rows) into a
      // HashAggregate. The server-wide work_mem is deliberately small (24MB) so
      // that ordinary concurrent queries cannot exhaust memory — but at that
      // size this GROUP BY spills gigabytes to temp files and takes many
      // minutes, during which the explorer cannot index (see initExplorerStore).
      //
      // SET LOCAL scopes the increase to THIS transaction only: it reverts on
      // COMMIT/ROLLBACK, so no other query and no later use of this pooled
      // connection inherits it. One seed, one big allocation, then back to 24MB.
      await exec.query(`SET LOCAL work_mem = '1GB'`);
      await exec.query(`DELETE FROM token_balances`);
      // NUMERIC, not DOUBLE PRECISION: raw uint256 amounts overflow a double's
      // ~15 significant digits, and this seed is the authority the incremental
      // upsert builds on — seeding it lossily would re-create the drift the
      // NUMERIC column exists to prevent. amount is exact TEXT, so the cast is
      // lossless. Zero rows are dropped: a settled balance of exactly 0 is not
      // a holding, and keeping it would only be read back out by `balance > 0`.
      await exec.query(`
        INSERT INTO token_balances (token, address, balance)
        SELECT token, addr, SUM(delta) AS balance FROM (
          SELECT token, to_addr AS addr, CAST(amount AS NUMERIC) AS delta FROM token_transfers
          UNION ALL
          SELECT token, from_addr AS addr, -CAST(amount AS NUMERIC) AS delta FROM token_transfers
        ) s
        GROUP BY token, addr
        HAVING SUM(delta) <> 0
      `);
      const { rows } = await exec.query<{ c: number }>(`SELECT COUNT(*) AS c FROM token_balances`);
      return rows[0].c;
    });
  }
  public async byTx(hash: string, blockNumber: number): Promise<StoredTokenTransfer[]> {
    // As PgLogRepository.byTx: one partition, [] below the floor.
    if (blockNumber < (await this.floor())) return [];
    const { rows } = await this.exec.query<TransferRow>(
      `SELECT * FROM token_transfers WHERE block_number=$2 AND tx_hash=$1 ORDER BY log_index ASC`,
      [hash.toLowerCase(), blockNumber],
    );
    return rows.map(toTransfer);
  }
  public async byToken(
    token: string,
    limit: number,
    before = MAX_HI,
    beforeLog = 0,
  ): Promise<StoredTokenTransfer[]> {
    // Composite cursor via Pg row-value comparison; (before, 0) reproduces the
    // legacy bare-block `block_number < before` exactly. The cursor implies
    // block_number <= before, but a row comparison does not prune partitions
    // (PostgreSQL 16), so that bound is spelled out beside the floor.
    const { rows } = await this.exec.query<TransferRow>(
      `SELECT * FROM token_transfers WHERE token=$1 AND (block_number, log_index) < ($2, $3) AND block_number >= $5 AND block_number <= $2 ORDER BY block_number DESC, log_index DESC LIMIT $4`,
      [token.toLowerCase(), before, beforeLog, limit, await this.floor()],
    );
    return rows.map(toTransfer);
  }
  public async byAddress(address: string, limit: number, before = MAX_HI, beforeLog = 0): Promise<StoredTokenTransfer[]> {
    const a = address.toLowerCase();
    // Ordered LIMIT probes + UNION (not ALL — a from=to self-transfer matches
    // both branches) instead of a BitmapOr that materializes all matches. The
    // floor is in both probes (see PgTransactionRepository.byAddress).
    //
    // The (block, logIndex) cursor selects exactly byToken's rows, strictly
    // before (before, beforeLog), but is spelled as the plain bound
    // block_number <= before (the one partitions prune on) minus the boundary
    // block's rows at or after beforeLog; both columns are NOT NULL, so the
    // two spellings are equivalent, and beforeLog 0 is `block_number < before`.
    // Not as a row comparison: idx_tt_block holds block_number alone, so the
    // comparison is only a filter, and the planner multiplies its selectivity
    // into the floor..before range. For an address outside the column's MCV
    // list that underestimate made cursors 0.4M to 0.9M blocks above the floor
    // plan a parallel sequential scan of the whole table where the bare-block
    // cursor walks idx_tt_block (read-only EXPLAIN on production, 2026-10-07);
    // this spelling estimates and plans as the bare-block cursor does.
    const { rows } = await this.exec.query<TransferRow>(
      `SELECT * FROM (
         (SELECT * FROM token_transfers WHERE from_addr=$1 AND block_number <= $2 AND NOT (block_number = $2 AND log_index >= $3) AND block_number >= $5 ORDER BY block_number DESC, log_index DESC LIMIT $4)
         UNION
         (SELECT * FROM token_transfers WHERE to_addr=$1 AND block_number <= $2 AND NOT (block_number = $2 AND log_index >= $3) AND block_number >= $5 ORDER BY block_number DESC, log_index DESC LIMIT $4)
       ) u ORDER BY block_number DESC, log_index DESC LIMIT $4`,
      [a, before, beforeLog, limit, await this.floor()],
    );
    return rows.map(toTransfer);
  }
  public async byBlockRange(fromBlock: number, toBlock: number): Promise<StoredTokenTransfer[]> {
    // The alerts evaluator's stream tail: one bounded window per tick, oldest
    // first so event order is chain order (idx_tt_block).
    const { rows } = await this.exec.query<TransferRow>(
      `SELECT * FROM token_transfers WHERE block_number BETWEEN $1 AND $2 ORDER BY block_number ASC, log_index ASC`,
      [fromBlock, toBlock],
    );
    return rows.map(toTransfer);
  }
  public async firstBlockInRange(fromBlock: number, toBlock: number): Promise<number | null> {
    // One ordered idx_tt_block seek that stops at the first entry, so an
    // empty 1.2M-block owed range costs what a one-block window does.
    const { rows } = await this.exec.query<{ block_number: string | number }>(
      `SELECT block_number FROM token_transfers WHERE block_number BETWEEN $1 AND $2 ORDER BY block_number ASC LIMIT 1`,
      [fromBlock, toBlock],
    );
    return rows[0] ? Number(rows[0].block_number) : null;
  }
  public async countByToken(token: string): Promise<number> {
    const { rows } = await this.exec.query<{ c: number }>(
      `SELECT COUNT(*) AS c FROM token_transfers WHERE token=$1 AND block_number >= $2`,
      [token.toLowerCase(), await this.floor()],
    );
    return rows[0].c;
  }
  public async count(): Promise<number> {
    // Estimated: exact COUNT(*) here is a full heap scan — see approxPgCount.
    // Partitioned: each partition scaled to its part above the floor.
    const view = await this.floors(this.exec);
    return approxPgCount(
      this.exec,
      "token_transfers",
      async () => {
        const { rows } = await this.exec.query<{ c: number }>(`SELECT COUNT(*) AS c FROM token_transfers`);
        return rows[0].c;
      },
      floorWeight(view, "token_transfers"),
    );
  }
  public async firstInboundByToken(
    token: string,
    limit: number,
  ): Promise<Array<{ address: string; ts: number; blockNumber: number }>> {
    const { rows } = await this.exec.query<{ address: string; ts: number; block_number: number }>(
      `SELECT to_addr AS address, MIN(ts) AS ts, MIN(block_number) AS block_number
       FROM token_transfers
       WHERE token=$1 AND to_addr != from_addr AND block_number >= $3
       GROUP BY to_addr
       ORDER BY ts ASC
       LIMIT $2`,
      [token.toLowerCase(), limit, await this.floor()],
    );
    return rows.map((r) => ({ address: r.address, ts: Number(r.ts), blockNumber: Number(r.block_number) }));
  }

  public async topHolders(token: string, limit: number): Promise<HolderBalance[]> {
    // Same NUMERIC string passthrough as walletTokens below: node-pg hands
    // NUMERIC back as a STRING so raw-uint256 balances survive; Math.round on
    // a double both rounded real precision away and couldn't have recovered
    // it. Balance is a raw amount string; callers scale by token decimals.
    const { rows } = await this.exec.query<{ address: string; balance: string }>(
      `SELECT address, balance::text AS balance FROM token_balances
        WHERE token=$1 AND balance > 0 ORDER BY balance DESC LIMIT $2`,
      [token.toLowerCase(), limit],
    );
    return rows.map((r) => ({ address: r.address, balance: String(r.balance).split(".")[0] || "0" }));
  }
  public async holderCount(token: string): Promise<number> {
    const { rows } = await this.exec.query<{ c: number }>(
      `SELECT COUNT(*) AS c FROM token_balances WHERE token=$1 AND balance > 0`,
      [token.toLowerCase()],
    );
    return rows[0].c;
  }
  public async walletTokens(address: string, limit: number): Promise<HolderBalance[]> {
    // node-pg hands NUMERIC back as a STRING precisely so big values survive —
    // so this passes it through untouched. It used to Math.round() a double,
    // which both rounded away real precision and could not have recovered it
    // anyway (the stored value was already snapped). Balance is a raw uint256
    // string; callers scale it by the token's decimals.
    const { rows } = await this.exec.query<{ token: string; balance: string }>(
      `SELECT token, balance::text AS balance FROM token_balances
        WHERE address=$1 AND balance > 0 ORDER BY balance DESC LIMIT $2`,
      [address.toLowerCase(), limit],
    );
    return rows.map((r) => ({ address: r.token, balance: String(r.balance).split(".")[0] || "0" }));
  }
  public async pruneOlderThanChunk(cutoffTs: number, limit: number): Promise<number> {
    // Bounded ctid prune (see transactions) seeking via idx_tt_ts. Only the
    // transfer rows go — token_balances already absorbed their deltas at
    // insert time, so current holdings never move.
    return pruneChunkOnly(this.exec, "token_transfers", cutoffTs, limit);
  }
}

interface NftTransferRow {
  tx_hash: string;
  log_index: number;
  block_number: number;
  ts: number;
  contract: string;
  token_id: string;
  from_addr: string;
  to_addr: string;
}
function toNftTransfer(r: NftTransferRow): StoredNftTransfer {
  return {
    txHash: r.tx_hash,
    logIndex: r.log_index,
    blockNumber: Number(r.block_number),
    ts: Number(r.ts),
    contract: r.contract,
    tokenId: r.token_id,
    from: r.from_addr,
    to: r.to_addr,
  };
}

interface NftTokenRow {
  contract: string;
  token_id: string;
  owner: string;
  last_block: number;
  last_log_index: number;
  last_ts: number;
  token_uri: string | null;
  image_url: string | null;
  metadata_fetched_ts: number | null;
}
function toNftToken(r: NftTokenRow): StoredNftToken {
  return {
    contract: r.contract,
    tokenId: r.token_id,
    owner: r.owner,
    lastBlock: Number(r.last_block),
    lastLogIndex: Number(r.last_log_index),
    lastTs: Number(r.last_ts),
    tokenUri: r.token_uri,
    imageUrl: r.image_url,
    metadataFetchedTs: r.metadata_fetched_ts == null ? null : Number(r.metadata_fetched_ts),
  };
}

interface Balance1155Row {
  contract: string;
  token_id: string;
  owner: string;
  amount: string;
  last_block: number;
  last_log_index: number;
  last_ts: number;
  token_uri: string | null;
  image_url: string | null;
  metadata_fetched_ts: number | null;
}
function toBalance1155Pg(r: Balance1155Row): StoredNft1155Balance {
  return {
    contract: r.contract,
    tokenId: r.token_id,
    owner: r.owner,
    // Serve-side clamp: a negative raw sum must never leave the repository.
    amount: r.amount.startsWith("-") ? "0" : r.amount,
    lastBlock: Number(r.last_block),
    lastLogIndex: Number(r.last_log_index),
    lastTs: Number(r.last_ts),
    tokenUri: r.token_uri,
    imageUrl: r.image_url,
    metadataFetchedTs: r.metadata_fetched_ts == null ? null : Number(r.metadata_fetched_ts),
  };
}

class PgNftRepository {
  constructor(private readonly exec: PgExecutor, private readonly batch: Batch) {}
  public async upsertTransfers(rows: StoredNftTransfer[]): Promise<void> {
    if (!rows.length) return;
    await this.batch(async (exec) => {
      await bulkInsert(
        exec,
        "nft_transfers",
        ["tx_hash", "log_index", "block_number", "ts", "contract", "token_id", "from_addr", "to_addr"],
        rows.map((r) => [r.txHash, r.logIndex, r.blockNumber, r.ts, r.contract, r.tokenId, r.from, r.to]),
        `ON CONFLICT(tx_hash, log_index) DO NOTHING`,
      );
      // One ownership tuple per (contract, token_id) — a single INSERT ... ON
      // CONFLICT must not hit the same conflict target twice — with a latest-wins
      // guard so a stale (older block/log_index) write can never regress an owner.
      await bulkInsert(
        exec,
        "nft_tokens",
        ["contract", "token_id", "owner", "last_block", "last_log_index", "last_ts"],
        // Sorted by the conflict key — see sortByConflictKey.
        sortByConflictKey(coalesceNftOwnership(rows), (r) => `${r.contract}|${r.tokenId}`).map(
          (r) => [r.contract, r.tokenId, r.to, r.blockNumber, r.logIndex, r.ts],
        ),
        `ON CONFLICT(contract, token_id) DO UPDATE SET
          owner = excluded.owner,
          last_block = excluded.last_block,
          last_log_index = excluded.last_log_index,
          last_ts = excluded.last_ts
        WHERE excluded.last_block > nft_tokens.last_block
           OR (excluded.last_block = nft_tokens.last_block
               AND excluded.last_log_index >= nft_tokens.last_log_index)`,
      );
    });
  }
  public async transfersByContract(
    contract: string,
    limit: number,
    before = MAX_HI,
    beforeLog = 0,
  ): Promise<StoredNftTransfer[]> {
    // Composite cursor via Pg row-value comparison; (before, 0) reproduces the
    // legacy bare-block `block_number < before` exactly.
    const { rows } = await this.exec.query<NftTransferRow>(
      `SELECT * FROM nft_transfers WHERE contract=$1 AND (block_number, log_index) < ($2, $3) ORDER BY block_number DESC, log_index DESC LIMIT $4`,
      [contract.toLowerCase(), before, beforeLog, limit],
    );
    return rows.map(toNftTransfer);
  }
  public async tokensByOwner(owner: string, limit: number, offset = 0): Promise<StoredNftToken[]> {
    const { rows } = await this.exec.query<NftTokenRow>(
      `SELECT * FROM nft_tokens WHERE owner=$1 ORDER BY last_block DESC, last_log_index DESC LIMIT $2 OFFSET $3`,
      [owner.toLowerCase(), limit, offset],
    );
    return rows.map(toNftToken);
  }
  public async holdingsSummaryByOwner(
    owner: string,
    limit: number,
  ): Promise<Array<{ contract: string; heldCount: number; lastTs: number }>> {
    // Both legs ride their owner indexes; dual-standard contracts merge here
    // (summed — matching nftCollection's accepted display skew).
    const { rows } = await this.exec.query<{
      contract: string;
      held: number;
      last_ts: number;
    }>(
      `SELECT contract, SUM(cnt)::float8 AS held, MAX(last_ts)::float8 AS last_ts FROM (
         SELECT contract, COUNT(*)::numeric AS cnt, MAX(last_ts) AS last_ts
           FROM nft_tokens WHERE owner = $1 GROUP BY contract
         UNION ALL
         SELECT contract, SUM(amount::numeric) AS cnt, MAX(last_ts) AS last_ts
           FROM nft_1155_balances WHERE owner = $1 AND amount::numeric > 0 GROUP BY contract
       ) u
       GROUP BY contract
       ORDER BY held DESC
       LIMIT $2`,
      [owner.toLowerCase(), Math.max(1, Math.min(200, limit))],
    );
    return rows.map((r) => ({
      contract: r.contract,
      heldCount: Number(r.held),
      lastTs: Number(r.last_ts),
    }));
  }
  public async countByOwner(owner: string): Promise<number> {
    const { rows } = await this.exec.query<{ c: number }>(
      `SELECT COUNT(*) AS c FROM nft_tokens WHERE owner=$1`,
      [owner.toLowerCase()],
    );
    return Number(rows[0]?.c ?? 0);
  }
  public async getToken(contract: string, tokenId: string): Promise<StoredNftToken | undefined> {
    const { rows } = await this.exec.query<NftTokenRow>(
      `SELECT * FROM nft_tokens WHERE contract=$1 AND token_id=$2`,
      [contract.toLowerCase(), tokenId],
    );
    return rows[0] ? toNftToken(rows[0]) : undefined;
  }
  public async setMetadata(
    contract: string,
    tokenId: string,
    tokenUri: string | null,
    imageUrl: string | null,
    fetchedTs: number,
  ): Promise<void> {
    await this.exec.query(
      `UPDATE nft_tokens SET token_uri=$3, image_url=$4, metadata_fetched_ts=$5 WHERE contract=$1 AND token_id=$2`,
      [contract.toLowerCase(), tokenId, tokenUri, imageUrl, fetchedTs],
    );
  }

  /** NftImageJob work queue: uri'd, imageless, attempt stale (or never tried). */
  public async listImagePending(nowSec: number, retrySec: number, limit: number): Promise<StoredNftToken[]> {
    const { rows } = await this.exec.query<NftTokenRow>(
      `SELECT * FROM nft_tokens
        WHERE token_uri IS NOT NULL AND image_url IS NULL
          AND (image_checked_ts IS NULL OR image_checked_ts < $1)
        ORDER BY image_checked_ts ASC NULLS FIRST, last_ts DESC
        LIMIT $2`,
      [nowSec - retrySec, Math.max(1, Math.min(200, limit))],
    );
    return rows.map(toNftToken);
  }

  /** NftImageJob upstream: no tokenURI yet, recently-active tokens first. */
  public async listUriPending(nowSec: number, retrySec: number, limit: number): Promise<StoredNftToken[]> {
    const { rows } = await this.exec.query<NftTokenRow>(
      `SELECT * FROM nft_tokens
        WHERE token_uri IS NULL
          AND (metadata_fetched_ts IS NULL OR metadata_fetched_ts < $1)
        ORDER BY last_ts DESC
        LIMIT $2`,
      [nowSec - retrySec, Math.max(1, Math.min(200, limit))],
    );
    return rows.map(toNftToken);
  }

  /** listUriPending scoped to one collection (volume-priority path). */
  public async listUriPendingForContract(
    contract: string,
    nowSec: number,
    retrySec: number,
    limit: number,
  ): Promise<StoredNftToken[]> {
    const { rows } = await this.exec.query<NftTokenRow>(
      `SELECT * FROM nft_tokens
        WHERE contract = $1 AND token_uri IS NULL
          AND (metadata_fetched_ts IS NULL OR metadata_fetched_ts < $2)
        ORDER BY last_ts DESC
        LIMIT $3`,
      [contract, nowSec - retrySec, Math.max(1, Math.min(200, limit))],
    );
    return rows.map(toNftToken);
  }

  /** Store a fetched image (or stamp a failed attempt with imageUrl null). */
  public async setImage(contract: string, tokenId: string, imageUrl: string | null, checkedTs: number): Promise<void> {
    await this.exec.query(
      `UPDATE nft_tokens SET image_url = COALESCE($3, image_url), image_checked_ts = $4
        WHERE contract=$1 AND token_id=$2`,
      [contract.toLowerCase(), tokenId, imageUrl, checkedTs],
    );
  }

  public async collectionStats(contract: string): Promise<NftCollectionStats> {
    const c = contract.toLowerCase();
    // Burn addresses never count as holders; burned tokens still count as tokens.
    const [holders, tokens, transfers] = await Promise.all([
      this.exec.query<{ c: number }>(
        `SELECT COUNT(DISTINCT owner) AS c FROM nft_tokens WHERE contract=$1 AND owner <> ALL($2)`,
        [c, [...NFT_BURN_ADDRESSES]],
      ),
      this.exec.query<{ c: number }>(`SELECT COUNT(*) AS c FROM nft_tokens WHERE contract=$1`, [c]),
      this.exec.query<{ c: number }>(`SELECT COUNT(*) AS c FROM nft_transfers WHERE contract=$1`, [c]),
    ]);
    return {
      holderCount: Number(holders.rows[0]?.c ?? 0),
      tokenCount: Number(tokens.rows[0]?.c ?? 0),
      transferCount: Number(transfers.rows[0]?.c ?? 0),
    };
  }
  public async hasActivity(contract: string): Promise<boolean> {
    const { rows } = await this.exec.query<{ one: number }>(
      `SELECT 1 AS one FROM nft_tokens WHERE contract=$1 LIMIT 1`,
      [contract.toLowerCase()],
    );
    return rows.length > 0;
  }
  public async count(): Promise<number> {
    // Estimated: exact COUNT(*) here is a full heap scan — see approxPgCount.
    return approxPgCount(this.exec, "nft_transfers", async () => {
      const { rows } = await this.exec.query<{ c: number }>(`SELECT COUNT(*) AS c FROM nft_transfers`);
      return rows[0].c;
    });
  }
  public async transferLogsInRange(
    topic0: string,
    fromBlock: number,
    toBlock: number,
  ): Promise<NftTransferLogRow[]> {
    const { rows } = await this.exec.query<{
      tx_hash: string;
      log_index: number;
      block_number: number;
      ts: number;
      address: string;
      topic1: string | null;
      topic2: string | null;
      topic3: string | null;
    }>(
      `SELECT tx_hash, log_index, block_number, ts, address, topic1, topic2, topic3
       FROM logs
       WHERE topic0=$1 AND topic3 IS NOT NULL AND block_number BETWEEN $2 AND $3`,
      [topic0, fromBlock, toBlock],
    );
    return rows.map((r) => ({
      txHash: r.tx_hash,
      logIndex: r.log_index,
      blockNumber: Number(r.block_number),
      ts: Number(r.ts),
      address: r.address,
      topic1: r.topic1,
      topic2: r.topic2,
      topic3: r.topic3,
    }));
  }

  /* ------------------------------ ERC-1155 ------------------------------ */

  public async upsert1155Transfers(rows: StoredNft1155Transfer[]): Promise<Nft1155ApplyResult> {
    if (!rows.length) return { inserted: 0, negativeBalances: 0 };
    // Dedupe within the input batch by the composite key: fresh legs are
    // recovered by filtering the INPUT against the RETURNING key set, so two
    // copies of one key inside a single call would both pass that filter and
    // double-apply the delta. No current caller sends duplicates; this keeps
    // the guarantee independent of callers (and byte-identical to SQLite's).
    const byKey = new Map<string, StoredNft1155Transfer>();
    for (const r of rows) byKey.set(`${r.txHash}|${r.logIndex}|${r.transferIndex}`, r);
    rows = [...byKey.values()];
    return this.batch(async (exec) => {
      // The SwapIndexer.flush pattern: RETURNING yields only the genuinely-new
      // legs (ON CONFLICT DO NOTHING skips dups), and ONLY those feed the
      // additive balance deltas — replaying one would double-count forever.
      const inserted = await bulkInsert(
        exec,
        "nft_1155_transfers",
        [
          "tx_hash", "log_index", "transfer_index", "block_number", "ts", "contract", "token_id",
          "from_addr", "to_addr", "amount",
        ],
        rows.map((r) => [
          r.txHash, r.logIndex, r.transferIndex, r.blockNumber, r.ts, r.contract, r.tokenId,
          r.from, r.to, r.amount,
        ]),
        `ON CONFLICT(tx_hash, log_index, transfer_index) DO NOTHING`,
        "tx_hash, log_index, transfer_index",
      );
      if (!inserted.length) return { inserted: 0, negativeBalances: 0 };
      const freshKeys = new Set(
        inserted.map((r) => `${String(r.tx_hash)}|${String(r.log_index)}|${String(r.transfer_index)}`),
      );
      const fresh = rows.filter((r) => freshKeys.has(`${r.txHash}|${r.logIndex}|${r.transferIndex}`));
      const deltas = aggregate1155Deltas(fresh);
      if (!deltas.length) return { inserted: inserted.length, negativeBalances: 0 };
      // ADDITIVE in SQL (numeric is exact arbitrary-precision decimal — never
      // float) so concurrent writers of disjoint delta sets compose instead of
      // losing updates. No write-time clamp: the raw sum must stay commutative
      // (the backward backfill applies spends before mints); reads clamp.
      await bulkInsert(
        exec,
        "nft_1155_balances",
        ["contract", "token_id", "owner", "amount", "last_block", "last_log_index", "last_ts"],
        sortByConflictKey(deltas, (d) => `${d.contract}|${d.tokenId}|${d.owner}`).map((d) => [
          d.contract, d.tokenId, d.owner, d.delta.toString(), d.lastBlock, d.lastLogIndex, d.lastTs,
        ]),
        `ON CONFLICT(contract, token_id, owner) DO UPDATE SET
          amount = (nft_1155_balances.amount::numeric + excluded.amount::numeric)::text,
          last_block = GREATEST(nft_1155_balances.last_block, excluded.last_block),
          last_log_index = CASE
            WHEN excluded.last_block > nft_1155_balances.last_block
              OR (excluded.last_block = nft_1155_balances.last_block
                  AND excluded.last_log_index > nft_1155_balances.last_log_index)
            THEN excluded.last_log_index ELSE nft_1155_balances.last_log_index END,
          last_ts = GREATEST(nft_1155_balances.last_ts, excluded.last_ts)`,
      );
      // Negative-balance diagnostic over the touched keys (chunked tuple IN).
      let negativeBalances = 0;
      const perTuple = 3;
      const chunkSize = Math.max(1, Math.floor(PG_PARAM_LIMIT / perTuple));
      for (let i = 0; i < deltas.length; i += chunkSize) {
        const chunk = deltas.slice(i, i + chunkSize);
        const params: unknown[] = [];
        const tuples = chunk.map((d) => {
          params.push(d.contract, d.tokenId, d.owner);
          const b = params.length;
          return `($${b - 2}, $${b - 1}, $${b})`;
        });
        const { rows: neg } = await exec.query<{ c: number }>(
          `SELECT COUNT(*) AS c FROM nft_1155_balances
           WHERE (contract, token_id, owner) IN (${tuples.join(", ")}) AND amount::numeric < 0`,
          params,
        );
        negativeBalances += Number(neg[0]?.c ?? 0);
      }
      return { inserted: inserted.length, negativeBalances };
    });
  }

  public async holdings1155ByOwner(
    owner: string,
    limit: number,
    offset = 0,
  ): Promise<StoredNft1155Balance[]> {
    const { rows } = await this.exec.query<Balance1155Row>(
      `SELECT b.*, t.token_uri, t.image_url, t.metadata_fetched_ts
       FROM nft_1155_balances b
       LEFT JOIN nft_1155_tokens t ON t.contract = b.contract AND t.token_id = b.token_id
       WHERE b.owner=$1 AND b.amount::numeric > 0
       ORDER BY b.last_block DESC, b.last_log_index DESC
       LIMIT $2 OFFSET $3`,
      [owner.toLowerCase(), limit, offset],
    );
    return rows.map(toBalance1155Pg);
  }

  public async count1155ByOwner(owner: string): Promise<number> {
    const { rows } = await this.exec.query<{ c: number }>(
      `SELECT COUNT(*) AS c FROM nft_1155_balances WHERE owner=$1 AND amount::numeric > 0`,
      [owner.toLowerCase()],
    );
    return Number(rows[0]?.c ?? 0);
  }

  public async get1155Balance(
    contract: string,
    tokenId: string,
    owner: string,
  ): Promise<StoredNft1155Balance | undefined> {
    const { rows } = await this.exec.query<Balance1155Row>(
      `SELECT b.*, t.token_uri, t.image_url, t.metadata_fetched_ts
       FROM nft_1155_balances b
       LEFT JOIN nft_1155_tokens t ON t.contract = b.contract AND t.token_id = b.token_id
       WHERE b.contract=$1 AND b.token_id=$2 AND b.owner=$3`,
      [contract.toLowerCase(), tokenId, owner.toLowerCase()],
    );
    return rows[0] ? toBalance1155Pg(rows[0]) : undefined;
  }

  public async set1155Metadata(
    contract: string,
    tokenId: string,
    tokenUri: string | null,
    imageUrl: string | null,
    fetchedTs: number,
  ): Promise<void> {
    await this.exec.query(
      `INSERT INTO nft_1155_tokens (contract, token_id, token_uri, image_url, metadata_fetched_ts)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT(contract, token_id) DO UPDATE SET
         token_uri=excluded.token_uri, image_url=excluded.image_url,
         metadata_fetched_ts=excluded.metadata_fetched_ts`,
      [contract.toLowerCase(), tokenId, tokenUri, imageUrl, fetchedTs],
    );
  }

  public async collection1155Stats(contract: string): Promise<NftCollectionStats> {
    const c = contract.toLowerCase();
    const [holders, tokens, transfers] = await Promise.all([
      this.exec.query<{ c: number }>(
        `SELECT COUNT(DISTINCT owner) AS c FROM nft_1155_balances WHERE contract=$1 AND amount::numeric > 0`,
        [c],
      ),
      this.exec.query<{ c: number }>(
        `SELECT COUNT(DISTINCT token_id) AS c FROM nft_1155_balances WHERE contract=$1`,
        [c],
      ),
      this.exec.query<{ c: number }>(
        `SELECT COUNT(*) AS c FROM nft_1155_transfers WHERE contract=$1`,
        [c],
      ),
    ]);
    return {
      holderCount: Number(holders.rows[0]?.c ?? 0),
      tokenCount: Number(tokens.rows[0]?.c ?? 0),
      transferCount: Number(transfers.rows[0]?.c ?? 0),
    };
  }

  public async has1155Activity(contract: string): Promise<boolean> {
    const { rows } = await this.exec.query<{ one: number }>(
      `SELECT 1 AS one FROM nft_1155_balances WHERE contract=$1 LIMIT 1`,
      [contract.toLowerCase()],
    );
    return rows.length > 0;
  }

  public async count1155(): Promise<number> {
    // Estimated: exact COUNT(*) here is a full heap scan — see approxPgCount.
    return approxPgCount(this.exec, "nft_1155_transfers", async () => {
      const { rows } = await this.exec.query<{ c: number }>(
        `SELECT COUNT(*) AS c FROM nft_1155_transfers`,
      );
      return rows[0].c;
    });
  }

  public async count1155Negative(): Promise<number> {
    const { rows } = await this.exec.query<{ c: number }>(
      `SELECT COUNT(*) AS c FROM nft_1155_balances WHERE amount::numeric < 0`,
    );
    return Number(rows[0]?.c ?? 0);
  }

  public async transfer1155LogsInRange(
    singleTopic: string,
    batchTopic: string,
    fromBlock: number,
    toBlock: number,
  ): Promise<Nft1155LogRow[]> {
    const { rows } = await this.exec.query<{
      tx_hash: string;
      log_index: number;
      block_number: number;
      ts: number;
      address: string;
      topic0: string | null;
      topic1: string | null;
      topic2: string | null;
      topic3: string | null;
      data: string;
    }>(
      `SELECT tx_hash, log_index, block_number, ts, address, topic0, topic1, topic2, topic3, data
       FROM logs
       WHERE topic0 IN ($1, $2) AND block_number BETWEEN $3 AND $4`,
      [singleTopic, batchTopic, fromBlock, toBlock],
    );
    return rows.map((r) => ({
      txHash: r.tx_hash,
      logIndex: r.log_index,
      blockNumber: Number(r.block_number),
      ts: Number(r.ts),
      address: r.address,
      topic0: r.topic0,
      topic1: r.topic1,
      topic2: r.topic2,
      topic3: r.topic3,
      data: r.data,
    }));
  }
}

class PgNativeTransferRepository {
  constructor(
    private readonly exec: PgExecutor,
    private readonly batch: Batch,
    private readonly floors: FloorSource,
  ) {}
  public async insertMany(rows: StoredNativeTransfer[]): Promise<void> {
    if (!rows.length) return;
    // Targetless DO NOTHING for the reason PgLogRepository.insertMany gives:
    // the plain table's primary key (tx_hash) is its only unique index, and a
    // partition arbitrates on its own key.
    await this.batch((exec) =>
      bulkInsert(
        exec,
        "native_transfers",
        ["tx_hash", "block_number", "ts", "from_addr", "to_addr", "value", "is_internal"],
        rows.map((r) => [r.txHash, r.blockNumber, r.ts, r.from, r.to, r.value, r.isInternal]),
        `ON CONFLICT DO NOTHING`,
      ),
    );
  }
  public async count(): Promise<number> {
    // Estimated: exact COUNT(*) here is a full heap scan — see approxPgCount.
    // Partitioned: each partition scaled to its part above the floor.
    const view = await this.floors(this.exec);
    return approxPgCount(
      this.exec,
      "native_transfers",
      async () => {
        const { rows } = await this.exec.query<{ c: number }>(`SELECT COUNT(*) AS c FROM native_transfers`);
        return rows[0].c;
      },
      floorWeight(view, "native_transfers"),
    );
  }
  public async byTx(hash: string, blockNumber: number): Promise<StoredNativeTransfer | undefined> {
    // As PgLogRepository.byTx: one partition, nothing below the floor.
    if (blockNumber < (await this.floors(this.exec)).floors.native_transfers) return undefined;
    const { rows } = await this.exec.query<NtRow>(
      `SELECT * FROM native_transfers WHERE block_number=$2 AND tx_hash=$1`,
      [hash.toLowerCase(), blockNumber],
    );
    return rows[0] ? toNt(rows[0]) : undefined;
  }
  public async byBlockRange(fromBlock: number, toBlock: number): Promise<StoredNativeTransfer[]> {
    // The alerts evaluator's stream tail: one bounded window per tick, oldest
    // first so event order is chain order (idx_nt_block).
    const { rows } = await this.exec.query<NtRow>(
      `SELECT * FROM native_transfers WHERE block_number BETWEEN $1 AND $2 ORDER BY block_number ASC`,
      [fromBlock, toBlock],
    );
    return rows.map(toNt);
  }
  public async pruneOlderThanChunk(cutoffTs: number, limit: number): Promise<number> {
    // Bounded ctid prune (see transactions) seeking via idx_nt_ts.
    return pruneChunkOnly(this.exec, "native_transfers", cutoffTs, limit);
  }
}

/**
 * One row per address, in first-seen order, folded exactly the way the
 * ON CONFLICT(address) clause folds a later upsert onto an existing row: the
 * identity fields (creator, tx_hash, block_number, ts) stay with the FIRST
 * creation, bytecode_hash and implementation take a later non-null value,
 * is_proxy takes the later value. Shared by the PG and SQLite conflict
 * clauses, so the fold and two sequential upserts give the same row.
 *
 * WHY (2026-10-05): a 64-block live window held two creations at the same
 * address (two transactions whose receipts named it — a CREATE2 redeploy after
 * a selfdestruct), and the multi-row INSERT ... ON CONFLICT DO UPDATE failed
 * with "cannot affect row a second time". The explorer retried that window
 * every few seconds for an hour until its fast-forward valve skipped it, and
 * the gap healer would have failed the same way on replay.
 */
export function mergeCreationsByAddress(
  rows: readonly StoredContractCreation[],
): StoredContractCreation[] {
  const byAddress = new Map<string, StoredContractCreation>();
  for (const r of rows) {
    // Keyed on the exact text, as the conflict target is: callers lowercase
    // addresses before they reach the repository, and the fold must never
    // merge two rows the statement itself would treat as distinct.
    const key = r.address;
    const prev = byAddress.get(key);
    if (!prev) {
      byAddress.set(key, r);
      continue;
    }
    byAddress.set(key, {
      ...prev,
      bytecodeHash: r.bytecodeHash ?? prev.bytecodeHash,
      isProxy: r.isProxy,
      implementation: r.implementation ?? prev.implementation,
    });
  }
  return [...byAddress.values()];
}

class PgContractCreationRepository {
  constructor(private readonly exec: PgExecutor, private readonly batch: Batch) {}
  private static readonly COLS = [
    "address", "creator", "tx_hash", "block_number", "ts", "bytecode_hash", "is_proxy",
    "implementation",
  ];
  private static readonly CONFLICT = `ON CONFLICT(address) DO UPDATE SET
    bytecode_hash=COALESCE(excluded.bytecode_hash, contract_creations.bytecode_hash),
    is_proxy=excluded.is_proxy,
    implementation=COALESCE(excluded.implementation, contract_creations.implementation)`;
  private static values(cc: StoredContractCreation): unknown[] {
    return [cc.address, cc.creator, cc.txHash, cc.blockNumber, cc.ts, cc.bytecodeHash, cc.isProxy, cc.implementation];
  }
  public async count(): Promise<number> {
    // Estimated: exact COUNT(*) here is a full heap scan — see approxPgCount.
    return approxPgCount(this.exec, "contract_creations", async () => {
      const { rows } = await this.exec.query<{ c: number }>(
        `SELECT COUNT(*) AS c FROM contract_creations`,
      );
      return rows[0].c;
    });
  }
  public async unresolved(limit: number): Promise<StoredContractCreation[]> {
    const { rows } = await this.exec.query<CcRow>(
      `SELECT * FROM contract_creations WHERE bytecode_hash IS NULL ORDER BY block_number DESC LIMIT $1`,
      [limit],
    );
    return rows.map(toCc);
  }
  public async setResolved(
    address: string,
    bytecodeHash: string,
    isProxy: number,
    implementation: string | null,
  ): Promise<void> {
    await this.exec.query(
      `UPDATE contract_creations SET bytecode_hash=$2, is_proxy=$3, implementation=$4 WHERE address=$1`,
      [address.toLowerCase(), bytecodeHash, isProxy, implementation],
    );
  }
  public async upsert(cc: StoredContractCreation): Promise<void> {
    await bulkInsert(
      this.exec,
      "contract_creations",
      PgContractCreationRepository.COLS,
      [PgContractCreationRepository.values(cc)],
      PgContractCreationRepository.CONFLICT,
    );
  }
  public async upsertMany(rows: StoredContractCreation[]): Promise<void> {
    if (!rows.length) return;
    // One statement may name an address only once (see mergeCreationsByAddress).
    const merged = mergeCreationsByAddress(rows);
    await this.batch((exec) =>
      bulkInsert(
        exec,
        "contract_creations",
        PgContractCreationRepository.COLS,
        merged.map((r) => PgContractCreationRepository.values(r)),
        PgContractCreationRepository.CONFLICT,
      ),
    );
  }
  public async get(address: string): Promise<StoredContractCreation | undefined> {
    const { rows } = await this.exec.query<CcRow>(`SELECT * FROM contract_creations WHERE address=$1`, [
      address.toLowerCase(),
    ]);
    return rows[0] ? toCc(rows[0]) : undefined;
  }
  public async byCreator(creator: string, limit: number): Promise<StoredContractCreation[]> {
    const { rows } = await this.exec.query<CcRow>(
      `SELECT * FROM contract_creations WHERE creator=$1 ORDER BY block_number DESC LIMIT $2`,
      [creator.toLowerCase(), limit],
    );
    return rows.map(toCc);
  }
}

class PgRelationshipRepository {
  constructor(private readonly exec: PgExecutor, private readonly batch: Batch) {}
  public async applyDeltas(deltas: AddressRelationship[]): Promise<void> {
    if (!deltas.length) return;
    await this.batch((exec) =>
      bulkInsert(
        exec,
        "address_relationships",
        [
          "src", "dst", "first_ts", "last_ts", "tx_count", "success_count", "fail_count",
          "native_value", "token_transfer_count", "contract_calls",
        ],
        sortByConflictKey(deltas, (d) => `${d.src}|${d.dst}`).map((d) => [
          d.src, d.dst, d.firstTs, d.lastTs, d.txCount, d.successCount, d.failCount, d.nativeValue,
          d.tokenTransferCount, d.contractCalls,
        ]),
        `ON CONFLICT(src, dst) DO UPDATE SET
          first_ts=LEAST(NULLIF(address_relationships.first_ts, 0), excluded.first_ts),
          last_ts=GREATEST(address_relationships.last_ts, excluded.last_ts),
          tx_count=address_relationships.tx_count + excluded.tx_count,
          success_count=address_relationships.success_count + excluded.success_count,
          fail_count=address_relationships.fail_count + excluded.fail_count,
          native_value=(address_relationships.native_value::numeric + excluded.native_value::numeric)::text,
          token_transfer_count=address_relationships.token_transfer_count + excluded.token_transfer_count,
          contract_calls=address_relationships.contract_calls + excluded.contract_calls`,
      ),
    );
  }
  public async outbound(address: string, limit: number): Promise<AddressRelationship[]> {
    const { rows } = await this.exec.query<RelRow>(
      `SELECT * FROM address_relationships WHERE src=$1 ORDER BY tx_count DESC LIMIT $2`,
      [address.toLowerCase(), limit],
    );
    return rows.map(toRel);
  }
  public async inbound(address: string, limit: number): Promise<AddressRelationship[]> {
    const { rows } = await this.exec.query<RelRow>(
      `SELECT * FROM address_relationships WHERE dst=$1 ORDER BY tx_count DESC LIMIT $2`,
      [address.toLowerCase(), limit],
    );
    return rows.map(toRel);
  }
  public async countCounterparties(address: string): Promise<number> {
    const { rows } = await this.exec.query<{ c: number }>(
      `SELECT COUNT(*) AS c FROM (
         SELECT dst AS peer FROM address_relationships WHERE src=$1
         UNION
         SELECT src AS peer FROM address_relationships WHERE dst=$1
       ) s`,
      [address.toLowerCase()],
    );
    return rows[0].c;
  }
  public async count(): Promise<number> {
    // Estimated: exact COUNT(*) here is a full heap scan — see approxPgCount.
    // THE table that proved the rule: 46M rows, and on 2026-08-26 three roles'
    // abandoned scans stacked on top of an autovacuum and helped hold the
    // explorer 25k blocks behind the chain.
    return approxPgCount(this.exec, "address_relationships", async () => {
      const { rows } = await this.exec.query<{ c: number }>(
        `SELECT COUNT(*) AS c FROM address_relationships`,
      );
      return rows[0].c;
    });
  }
  public async nextDataBlock(from: number): Promise<number | null> {
    const { rows } = await this.exec.query<{ lo: number | null }>(
      `SELECT MIN(block_number) AS lo FROM transactions WHERE block_number >= $1`,
      [from],
    );
    return rows[0]?.lo ?? null;
  }
  public async aggregateTxRange(from: number, to: number): Promise<RelTxAgg[]> {
    const { rows } = await this.exec.query<RelTxAgg>(
      `SELECT from_addr AS src, to_addr AS dst,
              COUNT(*) AS tx,
              SUM(CASE WHEN status = 1 THEN 1 ELSE 0 END) AS success,
              SUM(CASE WHEN status = 0 THEN 1 ELSE 0 END) AS fail,
              SUM(CAST(value AS DOUBLE PRECISION)) AS "nativeVal",
              SUM(CASE WHEN input != '0x' THEN 1 ELSE 0 END) AS calls,
              MIN(ts) AS "firstTs", MAX(ts) AS "lastTs"
       FROM transactions
       WHERE block_number BETWEEN $1 AND $2 AND to_addr IS NOT NULL
       GROUP BY from_addr, to_addr`,
      [from, to],
    );
    return rows.map((r) => ({
      src: r.src,
      dst: r.dst,
      tx: Number(r.tx),
      success: Number(r.success),
      fail: Number(r.fail),
      nativeVal: r.nativeVal == null ? null : Number(r.nativeVal),
      calls: Number(r.calls),
      firstTs: Number(r.firstTs),
      lastTs: Number(r.lastTs),
    }));
  }
  public async aggregateTransferRange(from: number, to: number): Promise<RelTransferAgg[]> {
    const { rows } = await this.exec.query<RelTransferAgg>(
      `SELECT from_addr AS src, to_addr AS dst,
              COUNT(*) AS tt, MIN(ts) AS "firstTs", MAX(ts) AS "lastTs"
       FROM token_transfers
       WHERE block_number BETWEEN $1 AND $2 AND from_addr != to_addr
       GROUP BY from_addr, to_addr`,
      [from, to],
    );
    return rows.map((r) => ({
      src: r.src,
      dst: r.dst,
      tt: Number(r.tt),
      firstTs: Number(r.firstTs),
      lastTs: Number(r.lastTs),
    }));
  }
}

interface StatRow {
  address: string;
  first_seen_ts: number;
  last_seen_ts: number;
  first_seen_block: number;
  last_seen_block: number;
  sent_count: number;
  recv_count: number;
  is_contract: number;
  created_contracts: number;
}
interface EntityRow {
  address: string;
  chain_id: number;
  entity_type: string;
  entity_subtype: string | null;
  display_name: string | null;
  confidence: number;
  source: string;
  created_at: number;
  updated_at: number;
}

class PgAddressRepository {
  constructor(private readonly exec: PgExecutor, private readonly batch: Batch) {}
  public async touchMany(touches: AddressTouch[]): Promise<void> {
    if (!touches.length) return;
    await this.batch((exec) =>
      bulkInsert(
        exec,
        "address_stats",
        [
          "address", "first_seen_ts", "last_seen_ts", "first_seen_block", "last_seen_block",
          "sent_count", "recv_count", "is_contract", "created_contracts",
        ],
        sortByConflictKey(touches, (t) => t.address.toLowerCase()).map((t) => [
          t.address.toLowerCase(), t.ts, t.lastTs ?? t.ts, t.block, t.lastBlock ?? t.block,
          t.sent ?? 0, t.recv ?? 0, t.isContract ? 1 : 0, t.createdContracts ?? 0,
        ]),
        `ON CONFLICT(address) DO UPDATE SET
          first_seen_ts=LEAST(address_stats.first_seen_ts, excluded.first_seen_ts),
          last_seen_ts=GREATEST(address_stats.last_seen_ts, excluded.last_seen_ts),
          first_seen_block=LEAST(address_stats.first_seen_block, excluded.first_seen_block),
          last_seen_block=GREATEST(address_stats.last_seen_block, excluded.last_seen_block),
          sent_count=address_stats.sent_count + excluded.sent_count,
          recv_count=address_stats.recv_count + excluded.recv_count,
          is_contract=GREATEST(address_stats.is_contract, excluded.is_contract),
          created_contracts=address_stats.created_contracts + excluded.created_contracts`,
      ),
    );
  }
  public async get(address: string): Promise<AddressStat | undefined> {
    const { rows } = await this.exec.query<StatRow>(`SELECT * FROM address_stats WHERE address=$1`, [
      address.toLowerCase(),
    ]);
    const r = rows[0];
    if (!r) return undefined;
    return {
      address: r.address,
      firstSeenTs: r.first_seen_ts,
      lastSeenTs: r.last_seen_ts,
      firstSeenBlock: r.first_seen_block,
      lastSeenBlock: r.last_seen_block,
      sentCount: r.sent_count,
      recvCount: r.recv_count,
      isContract: r.is_contract,
      createdContracts: r.created_contracts,
    };
  }
  public async upsertEntity(entity: AddressEntity): Promise<void> {
    await bulkInsert(
      this.exec,
      "address_entities",
      [
        "address", "chain_id", "entity_type", "entity_subtype", "display_name", "confidence",
        "source", "created_at", "updated_at",
      ],
      [[
        entity.address.toLowerCase(), entity.chainId, entity.entityType, entity.entitySubtype,
        entity.displayName, entity.confidence, entity.source, entity.createdAt, entity.updatedAt,
      ]],
      `ON CONFLICT(address) DO UPDATE SET
        entity_type=excluded.entity_type, entity_subtype=excluded.entity_subtype,
        display_name=COALESCE(excluded.display_name, address_entities.display_name),
        confidence=excluded.confidence, source=excluded.source, updated_at=excluded.updated_at`,
    );
  }
  public async getEntity(address: string): Promise<AddressEntity | undefined> {
    const { rows } = await this.exec.query<EntityRow>(`SELECT * FROM address_entities WHERE address=$1`, [
      address.toLowerCase(),
    ]);
    const r = rows[0];
    if (!r) return undefined;
    return {
      address: r.address,
      chainId: r.chain_id,
      entityType: r.entity_type as EntityType,
      entitySubtype: r.entity_subtype,
      displayName: r.display_name,
      confidence: r.confidence,
      source: r.source,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }
}

interface LabelRow {
  id: number;
  chain_id: number;
  address: string;
  name: string;
  category: string;
  source: string;
  confidence: number;
  is_public: number;
  origin: string;
  evidence: string | null;
  created_at: number;
  updated_at: number;
}
function toLabel(r: LabelRow): EntityLabel {
  return {
    id: r.id,
    chainId: r.chain_id,
    address: r.address,
    name: r.name,
    category: r.category,
    source: r.source,
    confidence: r.confidence,
    isPublic: r.is_public,
    origin: r.origin as "manual" | "automatic",
    evidence: r.evidence,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

class PgLabelRepository {
  constructor(private readonly exec: PgExecutor) {}
  public async upsert(label: EntityLabel): Promise<void> {
    await this.exec.query(
      `INSERT INTO entity_labels
         (chain_id, address, name, category, source, confidence, is_public, origin, evidence, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT(address, name, source) DO UPDATE SET
         category=excluded.category, confidence=excluded.confidence, is_public=excluded.is_public,
         origin=excluded.origin, evidence=excluded.evidence, updated_at=excluded.updated_at`,
      [
        label.chainId, label.address.toLowerCase(), label.name, label.category, label.source,
        label.confidence, label.isPublic, label.origin, label.evidence, label.createdAt,
        label.updatedAt,
      ],
    );
  }
  public async forAddress(address: string): Promise<EntityLabel[]> {
    const { rows } = await this.exec.query<LabelRow>(
      `SELECT * FROM entity_labels WHERE address=$1 AND is_public=1 ORDER BY confidence DESC`,
      [address.toLowerCase()],
    );
    return rows.map(toLabel);
  }
  public async forAddresses(addresses: string[]): Promise<Map<string, EntityLabel[]>> {
    const out = new Map<string, EntityLabel[]>();
    if (!addresses.length) return out;
    // One ANY($1) round trip instead of a query per address — this sits behind
    // graph/counterparty enrichment, which asks for dozens of addresses at once.
    // Global confidence DESC + JS grouping preserves forAddress's per-address order.
    const unique = [...new Set(addresses.map((a) => a.toLowerCase()))];
    const { rows } = await this.exec.query<LabelRow>(
      `SELECT * FROM entity_labels WHERE address = ANY($1) AND is_public=1 ORDER BY confidence DESC`,
      [unique],
    );
    for (const r of rows) {
      const list = out.get(r.address);
      if (list) list.push(toLabel(r));
      else out.set(r.address, [toLabel(r)]);
    }
    return out;
  }
}

interface NftSaleRow {
  tx_hash: string;
  log_index: number;
  fill_index: number;
  block_number: number;
  ts: number;
  contract: string;
  token_id: string;
  standard: string;
  amount: string;
  buyer: string;
  seller: string;
  venue: string;
  kind: string;
  currency: string | null;
  price_raw: string;
  price_native: number | null;
}
function toNftSale(r: NftSaleRow): StoredNftSale {
  return {
    txHash: r.tx_hash,
    logIndex: r.log_index,
    fillIndex: r.fill_index,
    blockNumber: Number(r.block_number),
    ts: Number(r.ts),
    contract: r.contract,
    tokenId: r.token_id,
    standard: r.standard as StoredNftSale["standard"],
    amount: r.amount,
    buyer: r.buyer,
    seller: r.seller,
    venue: r.venue,
    kind: r.kind as StoredNftSale["kind"],
    currency: r.currency,
    priceRaw: r.price_raw,
    priceNative: r.price_native == null ? null : Number(r.price_native),
  };
}

interface NftStatsPgRow {
  contract: string;
  window_sec: number;
  sale_count: number;
  volume_native: number;
  amm_count: number;
  amm_volume_native: number;
  unique_buyers: number;
  unique_sellers: number;
  median_native: number | null;
  floor_native: number | null;
  floor_source: string | null;
  holders: number;
  top10_share: number | null;
  wash_score: number;
  wash_reasons: string;
  computed_ts: number;
}
function toNftStats(r: NftStatsPgRow): NftCollectionWindowStats {
  return {
    contract: r.contract,
    windowSec: Number(r.window_sec),
    saleCount: Number(r.sale_count),
    volumeNative: Number(r.volume_native),
    ammCount: Number(r.amm_count),
    ammVolumeNative: Number(r.amm_volume_native),
    uniqueBuyers: Number(r.unique_buyers),
    uniqueSellers: Number(r.unique_sellers),
    medianNative: r.median_native == null ? null : Number(r.median_native),
    floorNative: r.floor_native == null ? null : Number(r.floor_native),
    floorSource: r.floor_source as NftCollectionWindowStats["floorSource"],
    holders: Number(r.holders),
    top10Share: r.top10_share == null ? null : Number(r.top10_share),
    washScore: Number(r.wash_score),
    washReasons: r.wash_reasons,
    computedTs: Number(r.computed_ts),
  };
}

interface NftCollectionPgRow {
  contract: string;
  name: string | null;
  symbol: string | null;
  standard: string | null;
  holder_count: number;
  lifetime_sales: number;
  first_sale_ts: number | null;
  last_activity_ts: number | null;
  updated_ts: number;
  cover_image?: string | null;
}
function toNftCollection(r: NftCollectionPgRow): StoredNftCollection {
  return {
    contract: r.contract,
    name: r.name,
    symbol: r.symbol,
    standard: r.standard as StoredNftCollection["standard"],
    holderCount: Number(r.holder_count),
    lifetimeSales: Number(r.lifetime_sales),
    firstSaleTs: r.first_sale_ts == null ? null : Number(r.first_sale_ts),
    lastActivityTs: r.last_activity_ts == null ? null : Number(r.last_activity_ts),
    updatedTs: Number(r.updated_ts),
    coverImage: r.cover_image ?? null,
  };
}

/** Whitelisted sort-key → column map (mirror of the SQLite repo's — never raw client input). */
const NFT_SORT_COLUMNS: Record<NftLeaderboardSort, string> = {
  sale_count: "s.sale_count",
  unique_buyers: "s.unique_buyers",
  volume_native: "s.volume_native",
  median_native: "s.median_native",
  floor_native: "s.floor_native",
  wash_score: "s.wash_score",
};

class PgNftMarketRepository {
  constructor(private readonly exec: PgExecutor, private readonly batch: Batch) {}

  public async insertSales(rows: StoredNftSale[]): Promise<number> {
    if (!rows.length) return 0;
    const inserted = await this.batch((exec) =>
      bulkInsert(
        exec,
        "nft_sales",
        [
          "tx_hash", "log_index", "fill_index", "block_number", "ts", "contract", "token_id",
          "standard", "amount", "buyer", "seller", "venue", "kind", "currency", "price_raw",
          "price_native",
        ],
        rows.map((r) => [
          r.txHash, r.logIndex, r.fillIndex, r.blockNumber, r.ts, r.contract, r.tokenId,
          r.standard, r.amount, r.buyer, r.seller, r.venue, r.kind, r.currency, r.priceRaw,
          r.priceNative,
        ]),
        `ON CONFLICT(tx_hash, log_index, fill_index) DO NOTHING`,
        "tx_hash",
      ),
    );
    return inserted.length;
  }

  public async logsByTopicsInRange(
    topics: string[],
    fromBlock: number,
    toBlock: number,
  ): Promise<StoredLog[]> {
    if (!topics.length) return [];
    const { rows } = await this.exec.query<LogRow>(
      `SELECT * FROM logs WHERE topic0 = ANY($1) AND block_number BETWEEN $2 AND $3
       ORDER BY block_number ASC, log_index ASC`,
      [topics, fromBlock, toBlock],
    );
    return rows.map(toLog);
  }

  public async nftTransfersInRange(fromBlock: number, toBlock: number): Promise<StoredNftTransfer[]> {
    const { rows } = await this.exec.query<NftTransferRow>(
      `SELECT * FROM nft_transfers WHERE block_number BETWEEN $1 AND $2
       ORDER BY block_number ASC, log_index ASC`,
      [fromBlock, toBlock],
    );
    return rows.map(toNftTransfer);
  }

  public async nft1155TransfersInRange(
    fromBlock: number,
    toBlock: number,
  ): Promise<StoredNft1155Transfer[]> {
    const { rows } = await this.exec.query<{
      tx_hash: string;
      log_index: number;
      transfer_index: number;
      block_number: number;
      ts: number;
      contract: string;
      token_id: string;
      from_addr: string;
      to_addr: string;
      amount: string;
    }>(
      `SELECT * FROM nft_1155_transfers WHERE block_number BETWEEN $1 AND $2
       ORDER BY block_number ASC, log_index ASC, transfer_index ASC`,
      [fromBlock, toBlock],
    );
    return rows.map((r) => ({
      txHash: r.tx_hash,
      logIndex: r.log_index,
      transferIndex: r.transfer_index,
      blockNumber: Number(r.block_number),
      ts: Number(r.ts),
      contract: r.contract,
      tokenId: r.token_id,
      from: r.from_addr,
      to: r.to_addr,
      amount: r.amount,
    }));
  }

  public async transactionsByHashes(hashes: string[], fromBlock: number, toBlock: number): Promise<StoredTransaction[]> {
    if (!hashes.length) return [];
    // The block range lets a partitioned table prune to the chunk's
    // partitions; without it a hash list probes every partition's key.
    // Internal (the NFT normalizer): not retention-floored.
    const { rows } = await this.exec.query<TxRow>(
      `SELECT * FROM transactions WHERE block_number BETWEEN $2 AND $3 AND hash = ANY($1)`,
      [hashes, fromBlock, toBlock],
    );
    return rows.map(toTx);
  }

  public async tokenTransfersByTxHashes(
    hashes: string[],
    token: string,
    fromBlock: number,
    toBlock: number,
  ): Promise<StoredTokenTransfer[]> {
    if (!hashes.length) return [];
    const { rows } = await this.exec.query<TransferRow>(
      `SELECT * FROM token_transfers WHERE block_number BETWEEN $3 AND $4 AND token = $1 AND tx_hash = ANY($2)`,
      [token.toLowerCase(), hashes, fromBlock, toBlock],
    );
    return rows.map(toTransfer);
  }

  public async knownContracts(addrs: string[]): Promise<Set<string>> {
    const out = new Set<string>();
    if (!addrs.length) return out;
    const unique = [...new Set(addrs.map((a) => a.toLowerCase()))];
    const { rows } = await this.exec.query<{ address: string }>(
      `SELECT address FROM address_stats WHERE is_contract = 1 AND address = ANY($1)
       UNION
       SELECT address FROM contract_creations WHERE address = ANY($1)`,
      [unique],
    );
    for (const r of rows) out.add(r.address);
    return out;
  }

  public async contractsWithSalesSince(since: number): Promise<string[]> {
    const { rows } = await this.exec.query<{ contract: string }>(
      `SELECT DISTINCT contract FROM nft_sales WHERE ts >= $1`,
      [since],
    );
    return rows.map((r) => r.contract);
  }

  public async saleContractsByStaleness(): Promise<string[]> {
    // Missing registry rows first (NULLS FIRST), then oldest recompute; the
    // contract tiebreak keeps the order deterministic across refreshes.
    const { rows } = await this.exec.query<{ contract: string }>(
      `SELECT s.contract
         FROM (SELECT DISTINCT contract FROM nft_sales) s
         LEFT JOIN nft_collections c ON c.contract = s.contract
        ORDER BY c.updated_ts ASC NULLS FIRST, s.contract ASC`,
    );
    return rows.map((r) => r.contract);
  }

  public async collectionsByStaleness(): Promise<string[]> {
    const { rows } = await this.exec.query<{ contract: string }>(
      `SELECT contract FROM nft_collections ORDER BY updated_ts ASC, contract ASC`,
    );
    return rows.map((r) => r.contract);
  }

  public async maxSaleBlock(): Promise<number | null> {
    const { rows } = await this.exec.query<{ b: string | number | null }>(
      `SELECT MAX(block_number) AS b FROM nft_sales`,
    );
    return rows[0]?.b == null ? null : Number(rows[0].b);
  }

  public async contractsWithSalesAboveBlock(
    block: number,
  ): Promise<{ trade: string[]; mintOnly: string[]; maxBlock: number | null }> {
    const { rows } = await this.exec.query<{
      contract: string;
      trade: boolean;
      b: string | number;
    }>(
      `SELECT contract, bool_or(kind <> 'mint') AS trade, MAX(block_number) AS b
         FROM nft_sales WHERE block_number > $1 GROUP BY contract`,
      [block],
    );
    const trade: string[] = [];
    const mintOnly: string[] = [];
    let maxBlock: number | null = null;
    for (const r of rows) {
      (r.trade ? trade : mintOnly).push(r.contract);
      const b = Number(r.b);
      if (maxBlock === null || b > maxBlock) maxBlock = b;
    }
    return { trade, mintOnly, maxBlock };
  }

  public async contractsWithTradesInTsRange(fromTs: number, toTs: number): Promise<string[]> {
    const { rows } = await this.exec.query<{ contract: string }>(
      `SELECT DISTINCT contract FROM nft_sales
        WHERE ts >= $1 AND ts < $2 AND kind <> 'mint'`,
      [fromTs, toTs],
    );
    return rows.map((r) => r.contract);
  }

  public async saleAggregates(contract: string, since: number): Promise<NftSaleAggregates> {
    const c = contract.toLowerCase();
    // kind='sale' ONLY; amm_swap aggregated separately — never blended.
    // Median via percentile_cont (the SQLite twin computes it manually in JS).
    const { rows } = await this.exec.query<{
      c: number;
      vol: number | null;
      buyers: number;
      sellers: number;
      median: number | null;
    }>(
      `SELECT COUNT(*) AS c,
              COALESCE(SUM(price_native), 0) AS vol,
              COUNT(DISTINCT buyer) AS buyers,
              COUNT(DISTINCT seller) AS sellers,
              percentile_cont(0.5) WITHIN GROUP (ORDER BY price_native)
                FILTER (WHERE price_native IS NOT NULL) AS median
       FROM nft_sales WHERE contract = $1 AND ts >= $2 AND kind = 'sale'`,
      [c, since],
    );
    const { rows: amm } = await this.exec.query<{ c: number; vol: number | null }>(
      `SELECT COUNT(*) AS c, COALESCE(SUM(price_native), 0) AS vol
       FROM nft_sales WHERE contract = $1 AND ts >= $2 AND kind = 'amm_swap'`,
      [c, since],
    );
    const r = rows[0];
    return {
      saleCount: Number(r.c),
      volumeNative: Number(r.vol ?? 0),
      uniqueBuyers: Number(r.buyers),
      uniqueSellers: Number(r.sellers),
      medianNative: r.median == null ? null : Number(r.median),
      ammCount: Number(amm[0].c),
      ammVolumeNative: Number(amm[0].vol ?? 0),
    };
  }

  public async salesByContractSince(
    contract: string,
    since: number,
    limit: number,
  ): Promise<StoredNftSale[]> {
    // ts LEADS the order so idx_nft_sales_contract_ts serves the range and an
    // incremental sort breaks same-second ties. Ordered by block alone, the
    // planner walked idx_nft_sales_block across the whole 22M-row tape
    // filtering on contract (2026-10-02: 2.7s mean, ~23k pages per call).
    // Block timestamps never decrease, so the row order is unchanged.
    const { rows } = await this.exec.query<NftSaleRow>(
      `SELECT * FROM nft_sales WHERE contract = $1 AND ts >= $2 AND kind = 'sale'
       ORDER BY ts ASC, block_number ASC, log_index ASC, fill_index ASC LIMIT $3`,
      [contract.toLowerCase(), since, limit],
    );
    return rows.map(toNftSale);
  }

  public async salesByContract(
    contract: string,
    limit: number,
    cursor?: NftSaleCursor,
  ): Promise<StoredNftSale[]> {
    const c = contract.toLowerCase();
    // Same index rationale as salesByContractSince (the block-ordered form was
    // a full backward walk of idx_nft_sales_block: 10.4s mean). The cursor
    // carries no ts, so it is bounded by the ts of the first sale AT OR ABOVE
    // the cursor block (any contract): every row before the cursor has
    // ts <= that, since ts never decreases with block. No such row means
    // nothing above the cursor, so there is no bound to apply.
    const { rows } = cursor
      ? await this.exec.query<NftSaleRow>(
          `SELECT * FROM nft_sales WHERE contract = $1
             AND ts <= COALESCE(
               (SELECT ts FROM nft_sales WHERE block_number >= $2
                 ORDER BY block_number ASC LIMIT 1),
               9223372036854775807)
             AND (block_number, log_index, fill_index) < ($2, $3, $4)
           ORDER BY ts DESC, block_number DESC, log_index DESC, fill_index DESC LIMIT $5`,
          [c, cursor.block, cursor.logIndex, cursor.fillIndex, limit],
        )
      : await this.exec.query<NftSaleRow>(
          `SELECT * FROM nft_sales WHERE contract = $1
           ORDER BY ts DESC, block_number DESC, log_index DESC, fill_index DESC LIMIT $2`,
          [c, limit],
        );
    return rows.map(toNftSale);
  }

  public async lifetimeSaleCount(contract: string): Promise<number> {
    const { rows } = await this.exec.query<{ c: number }>(
      `SELECT COUNT(*) AS c FROM nft_sales WHERE contract = $1 AND kind = 'sale'`,
      [contract.toLowerCase()],
    );
    return Number(rows[0].c);
  }

  public async lowestListingNative(contract: string): Promise<number | null> {
    const now = Math.floor(Date.now() / 1000);
    const { rows } = await this.exec.query<{ p: number | null }>(
      `SELECT MIN(price_native) AS p FROM nft_listings
       WHERE contract = $1 AND price_native IS NOT NULL
         AND (expiry_ts IS NULL OR expiry_ts > $2)`,
      [contract.toLowerCase(), now],
    );
    return rows[0].p == null ? null : Number(rows[0].p);
  }

  public async lowestSaleNativeSince(contract: string, since: number): Promise<number | null> {
    const { rows } = await this.exec.query<{ p: number | null }>(
      `SELECT MIN(price_native) AS p FROM nft_sales
       WHERE contract = $1 AND ts >= $2 AND kind = 'sale' AND price_native IS NOT NULL`,
      [contract.toLowerCase(), since],
    );
    return rows[0].p == null ? null : Number(rows[0].p);
  }

  public async holderDistribution(contract: string): Promise<NftHolderDistribution> {
    const c = contract.toLowerCase();
    const burn = NFT_BURN_ADDRESSES.map((a) => `'${a}'`).join(", ");
    // ERC-721 wins for the rare dual-standard contract (getContract precedence).
    let { rows } = await this.exec.query<{ owner: string; n: number }>(
      `SELECT owner, COUNT(*) AS n FROM nft_tokens
       WHERE contract = $1 AND owner NOT IN (${burn})
       GROUP BY owner ORDER BY n DESC`,
      [c],
    );
    if (rows.length === 0) {
      ({ rows } = await this.exec.query<{ owner: string; n: number }>(
        `SELECT owner, SUM(amount::numeric)::double precision AS n FROM nft_1155_balances
         WHERE contract = $1 AND amount::numeric > 0
         GROUP BY owner ORDER BY n DESC`,
        [c],
      ));
    }
    if (rows.length === 0) return { holders: 0, top10Share: null };
    const total = rows.reduce((s, r) => s + Number(r.n), 0);
    const top10 = rows.slice(0, 10).reduce((s, r) => s + Number(r.n), 0);
    return { holders: rows.length, top10Share: total > 0 ? top10 / total : null };
  }

  public async upsertCollectionStats(rows: NftCollectionWindowStats[]): Promise<void> {
    if (!rows.length) return;
    await this.batch((exec) =>
      bulkInsert(
        exec,
        "nft_collection_stats",
        [
          "contract", "window_sec", "sale_count", "volume_native", "amm_count",
          "amm_volume_native", "unique_buyers", "unique_sellers", "median_native",
          "floor_native", "floor_source", "holders", "top10_share", "wash_score",
          "wash_reasons", "computed_ts",
        ],
        rows.map((r) => [
          r.contract.toLowerCase(), r.windowSec, r.saleCount, r.volumeNative, r.ammCount,
          r.ammVolumeNative, r.uniqueBuyers, r.uniqueSellers, r.medianNative, r.floorNative,
          r.floorSource, r.holders, r.top10Share, r.washScore, r.washReasons, r.computedTs,
        ]),
        `ON CONFLICT(contract, window_sec) DO UPDATE SET
          sale_count = excluded.sale_count,
          volume_native = excluded.volume_native,
          amm_count = excluded.amm_count,
          amm_volume_native = excluded.amm_volume_native,
          unique_buyers = excluded.unique_buyers,
          unique_sellers = excluded.unique_sellers,
          median_native = excluded.median_native,
          floor_native = excluded.floor_native,
          floor_source = excluded.floor_source,
          holders = excluded.holders,
          top10_share = excluded.top10_share,
          wash_score = excluded.wash_score,
          wash_reasons = excluded.wash_reasons,
          computed_ts = excluded.computed_ts`,
      ),
    );
  }

  public async upsertCollection(row: StoredNftCollection): Promise<void> {
    // name/symbol/standard COALESCE so a null recompute never clobbers a
    // previously-resolved value (meta resolution is best-effort and cached).
    await this.exec.query(
      `INSERT INTO nft_collections
         (contract, name, symbol, standard, holder_count, lifetime_sales,
          first_sale_ts, last_activity_ts, updated_ts)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT(contract) DO UPDATE SET
         name = COALESCE(excluded.name, nft_collections.name),
         symbol = COALESCE(excluded.symbol, nft_collections.symbol),
         standard = COALESCE(excluded.standard, nft_collections.standard),
         holder_count = excluded.holder_count,
         lifetime_sales = excluded.lifetime_sales,
         first_sale_ts = COALESCE(excluded.first_sale_ts, nft_collections.first_sale_ts),
         last_activity_ts = excluded.last_activity_ts,
         updated_ts = excluded.updated_ts`,
      [
        row.contract.toLowerCase(), row.name, row.symbol, row.standard, row.holderCount,
        row.lifetimeSales, row.firstSaleTs, row.lastActivityTs, row.updatedTs,
      ],
    );
  }

  public async getCollection(contract: string): Promise<StoredNftCollection | undefined> {
    const { rows } = await this.exec.query<NftCollectionPgRow>(
      `SELECT * FROM nft_collections WHERE contract = $1`,
      [contract.toLowerCase()],
    );
    return rows[0] ? toNftCollection(rows[0]) : undefined;
  }

  public async collectionsMissingMeta(limit: number): Promise<string[]> {
    const { rows } = await this.exec.query<{ contract: string }>(
      `SELECT contract FROM nft_collections WHERE name IS NULL LIMIT $1`,
      [limit],
    );
    return rows.map((r) => r.contract);
  }

  /** Chain-wide sale coverage (cached by the stats job — never per view). */
  public async globalSaleCoverage(): Promise<{ total: number; attributed: number }> {
    const { rows } = await this.exec.query<{ total: string; attributed: string }>(
      `SELECT COUNT(*)::text AS total,
              COUNT(*) FILTER (WHERE venue NOT IN ('', 'unknown', 'unattributed'))::text AS attributed
         FROM nft_sales WHERE kind = 'sale'`,
    );
    return { total: Number(rows[0]?.total ?? 0), attributed: Number(rows[0]?.attributed ?? 0) };
  }

  /** First sane token image becomes the cover; never overwrites one. */
  public async setCollectionCoverIfEmpty(contract: string, url: string): Promise<void> {
    await this.exec.query(
      `UPDATE nft_collections SET cover_image = $2
        WHERE contract = $1 AND cover_image IS NULL`,
      [contract.toLowerCase(), url],
    );
  }

  /** Display images for a page of tokens in one read, keyed by tokenId. */
  public async salesInBlockRange(
    fromBlock: number,
    toBlock: number,
  ): Promise<
    Array<{
      contract: string;
      tokenId: string;
      priceNative: number | null;
      buyer: string;
      seller: string;
      txHash: string;
      logIndex: number;
      blockNumber: number;
      ts: number;
    }>
  > {
    const { rows } = await this.exec.query<{
      contract: string;
      token_id: string;
      price_native: number | null;
      buyer: string;
      seller: string;
      tx_hash: string;
      log_index: number;
      block_number: string;
      ts: string;
    }>(
      `SELECT contract, token_id, price_native, buyer, seller, tx_hash, log_index, block_number, ts
         FROM nft_sales
        WHERE kind = 'sale' AND block_number >= $1 AND block_number <= $2
        ORDER BY block_number, log_index, fill_index`,
      [fromBlock, toBlock],
    );
    return rows.map((r) => ({
      contract: r.contract,
      tokenId: r.token_id,
      priceNative: r.price_native,
      buyer: r.buyer,
      seller: r.seller,
      txHash: r.tx_hash,
      logIndex: Number(r.log_index),
      blockNumber: Number(r.block_number),
      ts: Number(r.ts),
    }));
  }

  public async tokenDetail(
    contract: string,
    tokenId: string,
    salesLimit: number,
  ): Promise<{
    tokenId: string;
    imageUrl: string | null;
    owner: string;
    sales: Array<{
      txHash: string;
      ts: number;
      priceNative: number | null;
      buyer: string;
      seller: string;
      venue: string;
    }>;
  } | null> {
    const a = contract.toLowerCase();
    const { rows } = await this.exec.query<{
      token_id: string;
      image_url: string | null;
      owner: string;
    }>(
      `SELECT token_id, image_url, owner FROM nft_tokens WHERE contract = $1 AND token_id = $2`,
      [a, tokenId],
    );
    const token = rows[0];
    const { rows: sales } = await this.exec.query<{
      tx_hash: string;
      ts: string;
      price_native: number | null;
      buyer: string;
      seller: string;
      venue: string;
    }>(
      `SELECT tx_hash, ts, price_native, buyer, seller, venue FROM nft_sales
        WHERE contract = $1 AND token_id = $2 AND kind = 'sale'
        ORDER BY ts DESC LIMIT $3`,
      [a, tokenId, salesLimit],
    );
    // nft_tokens covers only tokens transferred since the ownership backfill
    // floor — a token can hold SALES history without an ownership row (CASHCAT
    // #6661, found at ship time). History without ownership beats a 404: the
    // owner is served as null (the last sale's buyer would be a GUESS — later
    // transfers may have moved it), never invented.
    if (!token && sales.length === 0) return null;
    return {
      tokenId: token?.token_id ?? tokenId,
      imageUrl: token?.image_url ?? null,
      owner: token?.owner ?? null,
      sales: sales.map((s) => ({
        txHash: s.tx_hash,
        ts: Number(s.ts),
        priceNative: s.price_native,
        buyer: s.buyer,
        seller: s.seller,
        venue: s.venue,
      })),
    };
  }

  public async floorsFor(contracts: string[]): Promise<Map<string, number | null>> {
    if (contracts.length === 0) return new Map();
    const { rows } = await this.exec.query<{ contract: string; floor_native: number | null }>(
      `SELECT contract, floor_native FROM nft_collection_stats
        WHERE window_sec = 86400 AND contract = ANY($1::text[])`,
      [contracts.map((c) => c.toLowerCase())],
    );
    return new Map(rows.map((r) => [r.contract, r.floor_native]));
  }

  public async floorDetailsFor(
    contracts: string[],
  ): Promise<Map<string, { floorNative: number | null; floorSource: "listing" | "last_sale" | null }>> {
    if (contracts.length === 0) return new Map();
    const { rows } = await this.exec.query<{
      contract: string;
      floor_native: number | null;
      floor_source: "listing" | "last_sale" | null;
    }>(
      `SELECT contract, floor_native, floor_source FROM nft_collection_stats
        WHERE window_sec = 86400 AND contract = ANY($1::text[])`,
      [contracts.map((c) => c.toLowerCase())],
    );
    return new Map(
      rows.map((r) => [r.contract, { floorNative: r.floor_native, floorSource: r.floor_source }]),
    );
  }

  public async recentSalesAcrossCollections(limit: number): Promise<
    Array<{
      txHash: string;
      ts: number;
      contract: string;
      collectionName: string | null;
      tokenId: string;
      priceNative: number | null;
      buyer: string;
      image: string | null;
    }>
  > {
    // idx_nft_sales_ts drives the scan; the two LEFT JOINs are PK lookups.
    const { rows } = await this.exec.query<{
      tx_hash: string;
      ts: string;
      contract: string;
      name: string | null;
      token_id: string;
      price_native: number | null;
      buyer: string;
      image_url: string | null;
    }>(
      `SELECT s.tx_hash, s.ts, s.contract, c.name, s.token_id,
              s.price_native, s.buyer, t.image_url
         FROM nft_sales s
         LEFT JOIN nft_collections c ON c.contract = s.contract
         LEFT JOIN nft_tokens t ON t.contract = s.contract AND t.token_id = s.token_id
        WHERE s.kind = 'sale'
        ORDER BY s.ts DESC, s.log_index DESC
        LIMIT $1`,
      [limit],
    );
    return rows.map((r) => ({
      txHash: r.tx_hash,
      ts: Number(r.ts),
      contract: r.contract,
      collectionName: r.name || null,
      tokenId: r.token_id,
      priceNative: r.price_native,
      buyer: r.buyer,
      image: r.image_url,
    }));
  }

  public async tokensPage(
    contract: string,
    limit: number,
    offset: number,
  ): Promise<{
    items: Array<{ tokenId: string; imageUrl: string | null; owner: string; lastPriceNative: number | null }>;
    total: number;
  }> {
    const a = contract.toLowerCase();
    const [{ rows }, { rows: countRows }] = await Promise.all([
      this.exec.query<{
        token_id: string;
        image_url: string | null;
        owner: string;
        last_price: number | null;
      }>(
        // length-then-value ordering sorts TEXT uint256 ids numerically
        // (1,2,…,10) without a cast that could throw on a hex-shaped id.
        `SELECT t.token_id, t.image_url, t.owner,
                (SELECT s.price_native FROM nft_sales s
                  WHERE s.contract = t.contract AND s.token_id = t.token_id
                    AND s.kind = 'sale' AND s.price_native IS NOT NULL
                  ORDER BY s.ts DESC LIMIT 1) AS last_price
           FROM nft_tokens t
          WHERE t.contract = $1
          ORDER BY length(t.token_id), t.token_id
          LIMIT $2 OFFSET $3`,
        [a, limit, offset],
      ),
      this.exec.query<{ n: string }>(
        `SELECT COUNT(*) AS n FROM nft_tokens WHERE contract = $1`,
        [a],
      ),
    ]);
    return {
      items: rows.map((r) => ({
        tokenId: r.token_id,
        imageUrl: r.image_url,
        owner: r.owner,
        lastPriceNative: r.last_price,
      })),
      total: Number(countRows[0]?.n ?? 0),
    };
  }

  public async topSaleTokens(
    contract: string,
    limit: number,
  ): Promise<Array<{ tokenId: string; topPriceNative: number; saleCount: number; lastTs: number }>> {
    const { rows } = await this.exec.query<{
      token_id: string;
      top_price: number;
      sale_count: string;
      last_ts: string;
    }>(
      `SELECT token_id, MAX(price_native) AS top_price,
              COUNT(*) AS sale_count, MAX(ts) AS last_ts
         FROM nft_sales
        WHERE contract = $1 AND kind = 'sale' AND price_native IS NOT NULL
        GROUP BY token_id
        ORDER BY top_price DESC
        LIMIT $2`,
      [contract.toLowerCase(), limit],
    );
    return rows.map((r) => ({
      tokenId: r.token_id,
      topPriceNative: Number(r.top_price),
      saleCount: Number(r.sale_count),
      lastTs: Number(r.last_ts),
    }));
  }

  public async imagesFor(contract: string, tokenIds: string[]): Promise<Map<string, string>> {
    if (tokenIds.length === 0) return new Map();
    const { rows } = await this.exec.query<{ token_id: string; image_url: string }>(
      `SELECT token_id, image_url FROM nft_tokens
        WHERE contract = $1 AND token_id = ANY($2::text[]) AND image_url IS NOT NULL`,
      [contract.toLowerCase(), tokenIds],
    );
    return new Map(rows.map((r) => [r.token_id, r.image_url]));
  }

  public async venuesSeen(contract: string): Promise<NftVenueCount[]> {
    const { rows } = await this.exec.query<{ venue: string; c: number }>(
      `SELECT venue, COUNT(*) AS c FROM nft_sales
       WHERE contract = $1 AND kind = 'sale' GROUP BY venue ORDER BY c DESC`,
      [contract.toLowerCase()],
    );
    return rows.map((r) => ({ venue: r.venue, count: Number(r.c) }));
  }

  public async statsForContract(contract: string): Promise<NftCollectionWindowStats[]> {
    const { rows } = await this.exec.query<NftStatsPgRow>(
      `SELECT * FROM nft_collection_stats WHERE contract = $1 ORDER BY window_sec ASC`,
      [contract.toLowerCase()],
    );
    return rows.map(toNftStats);
  }

  public async leaderboard(
    windowSec: number,
    sort: NftLeaderboardSort,
    limit: number,
    minLifetimeSales: number,
  ): Promise<NftLeaderboardRow[]> {
    const col = NFT_SORT_COLUMNS[sort];
    const { rows } = await this.exec.query<Record<string, unknown>>(
      `SELECT s.contract AS s_contract, s.window_sec, s.sale_count, s.volume_native,
              s.amm_count, s.amm_volume_native, s.unique_buyers, s.unique_sellers,
              s.median_native, s.floor_native, s.floor_source, s.holders, s.top10_share,
              s.wash_score, s.wash_reasons, s.computed_ts,
              c.contract AS c_contract, c.name, c.symbol, c.standard, c.holder_count,
              c.lifetime_sales, c.first_sale_ts, c.last_activity_ts, c.updated_ts, c.cover_image
       FROM nft_collection_stats s
       JOIN nft_collections c ON c.contract = s.contract
       WHERE s.window_sec = $1 AND c.lifetime_sales >= $2
       ORDER BY ${col} DESC NULLS LAST
       LIMIT $3`,
      [windowSec, minLifetimeSales, limit],
    );
    return rows.map((r) => ({
      stats: toNftStats({
        contract: r.s_contract as string,
        window_sec: r.window_sec as number,
        sale_count: r.sale_count as number,
        volume_native: r.volume_native as number,
        amm_count: r.amm_count as number,
        amm_volume_native: r.amm_volume_native as number,
        unique_buyers: r.unique_buyers as number,
        unique_sellers: r.unique_sellers as number,
        median_native: r.median_native as number | null,
        floor_native: r.floor_native as number | null,
        floor_source: r.floor_source as string | null,
        holders: r.holders as number,
        top10_share: r.top10_share as number | null,
        wash_score: r.wash_score as number,
        wash_reasons: r.wash_reasons as string,
        computed_ts: r.computed_ts as number,
      }),
      collection: toNftCollection({
        contract: r.c_contract as string,
        name: r.name as string | null,
        symbol: r.symbol as string | null,
        standard: r.standard as string | null,
        holder_count: r.holder_count as number,
        lifetime_sales: r.lifetime_sales as number,
        first_sale_ts: r.first_sale_ts as number | null,
        last_activity_ts: r.last_activity_ts as number | null,
        updated_ts: r.updated_ts as number,
        cover_image: (r.cover_image as string | null) ?? null,
      }),
    }));
  }

  public async saleCount(): Promise<number> {
    // Estimated: exact COUNT(*) here is a full heap scan — see approxPgCount.
    return approxPgCount(this.exec, "nft_sales", async () => {
      const { rows } = await this.exec.query<{ c: number }>(`SELECT COUNT(*) AS c FROM nft_sales`);
      return Number(rows[0].c);
    });
  }
}

class PgExplorerMeta implements IExplorerMeta {
  constructor(private readonly exec: PgExecutor) {}
  public async get(key: string): Promise<string | undefined> {
    const { rows } = await this.exec.query<{ value: string }>(`SELECT value FROM meta WHERE key=$1`, [
      key,
    ]);
    return rows[0]?.value;
  }
  public async set(key: string, value: string): Promise<void> {
    await this.exec.query(
      `INSERT INTO meta (key, value) VALUES ($1, $2) ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
      [key, value],
    );
  }
  public async getNumber(key: string): Promise<number | undefined> {
    const v = await this.get(key);
    if (v === undefined) return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  }
  public async setNumber(key: string, value: number): Promise<void> {
    await this.set(key, String(value));
  }
}

/**
 * Ranges the explorer's fast-forward skipped and still owes (see
 * IExplorerGapRepository). Mirrors the DEX ingest_gaps contract: recording is
 * idempotent on the (from,to) key so a crash between recording and the
 * watermark rewrite re-records rather than loses the range, and chunked
 * healing re-keys the row by raising from_block.
 */
class PgExplorerGapRepository implements IExplorerGapRepository {
  constructor(private readonly exec: PgExecutor) {}

  public async record(fromBlock: number, toBlock: number, createdTs: number): Promise<void> {
    await this.exec.query(
      `INSERT INTO explorer_gaps (from_block, to_block, created_ts)
       VALUES ($1, $2, $3) ON CONFLICT (from_block, to_block) DO NOTHING`,
      [fromBlock, toBlock, createdTs],
    );
  }

  public async list(): Promise<Array<{ fromBlock: number; toBlock: number; createdTs: number }>> {
    const { rows } = await this.exec.query<{
      from_block: string | number;
      to_block: string | number;
      created_ts: string | number;
    }>(`SELECT from_block, to_block, created_ts FROM explorer_gaps ORDER BY from_block ASC`);
    return rows.map((r) => ({
      fromBlock: Number(r.from_block),
      toBlock: Number(r.to_block),
      createdTs: Number(r.created_ts),
    }));
  }

  public async advance(fromBlock: number, toBlock: number, newFromBlock: number): Promise<void> {
    await this.exec.query(
      `UPDATE explorer_gaps SET from_block = $3 WHERE from_block = $1 AND to_block = $2`,
      [fromBlock, toBlock, newFromBlock],
    );
  }

  public async remove(fromBlock: number, toBlock: number): Promise<void> {
    await this.exec.query(`DELETE FROM explorer_gaps WHERE from_block = $1 AND to_block = $2`, [
      fromBlock,
      toBlock,
    ]);
  }

  public async recordBlocked(blockNumber: number, reason: string, failedTs: number): Promise<void> {
    await this.exec.query(
      `INSERT INTO explorer_blocked_blocks (block_number, reason, attempts, first_failed_ts, last_failed_ts)
       VALUES ($1, $2, 1, $3, $3)
       ON CONFLICT (block_number) DO UPDATE
         SET reason = EXCLUDED.reason,
             attempts = explorer_blocked_blocks.attempts + 1,
             last_failed_ts = EXCLUDED.last_failed_ts,
             healed_ts = NULL,
             healed_via = NULL`,
      [blockNumber, reason, failedTs],
    );
  }

  public async listBlocked(limit: number): Promise<BlockedBlock[]> {
    const { rows } = await this.exec.query<{
      block_number: string | number;
      reason: string;
      attempts: string | number;
      first_failed_ts: string | number;
      last_failed_ts: string | number;
    }>(
      `SELECT block_number, reason, attempts, first_failed_ts, last_failed_ts
         FROM explorer_blocked_blocks
        WHERE healed_ts IS NULL
        ORDER BY last_failed_ts ASC, block_number ASC
        LIMIT $1`,
      [limit],
    );
    return rows.map((r) => ({
      blockNumber: Number(r.block_number),
      reason: r.reason,
      attempts: Number(r.attempts),
      firstFailedTs: Number(r.first_failed_ts),
      lastFailedTs: Number(r.last_failed_ts),
    }));
  }

  public async markHealed(blockNumber: number, via: "node" | "fallback", reason: string, healedTs: number): Promise<void> {
    await this.exec.query(
      `INSERT INTO explorer_blocked_blocks
              (block_number, reason, attempts, first_failed_ts, last_failed_ts, healed_ts, healed_via)
       VALUES ($1, $2, 1, $3, $3, $3, $4)
       ON CONFLICT (block_number) DO UPDATE
         SET healed_ts = EXCLUDED.healed_ts,
             healed_via = EXCLUDED.healed_via`,
      [blockNumber, reason, healedTs, via],
    );
  }

  public async blockedSummary(): Promise<BlockedBlockSummary> {
    const { rows } = await this.exec.query<{
      blocks: string | number;
      oldest: string | number | null;
      newest: string | number | null;
      fallback_healed: string | number;
      last_fallback_ts: string | number | null;
    }>(
      `SELECT COUNT(*) FILTER (WHERE healed_ts IS NULL) AS blocks,
              MIN(block_number) FILTER (WHERE healed_ts IS NULL) AS oldest,
              MAX(block_number) FILTER (WHERE healed_ts IS NULL) AS newest,
              COUNT(*) FILTER (WHERE healed_via = 'fallback') AS fallback_healed,
              MAX(healed_ts) FILTER (WHERE healed_via = 'fallback') AS last_fallback_ts
         FROM explorer_blocked_blocks`,
    );
    const r = rows[0];
    const num = (v: string | number | null | undefined) => (v === null || v === undefined ? null : Number(v));
    return {
      blocks: Number(r?.blocks ?? 0),
      oldest: num(r?.oldest),
      newest: num(r?.newest),
      fallbackHealed: Number(r?.fallback_healed ?? 0),
      lastFallbackHealTs: num(r?.last_fallback_ts),
    };
  }

  public async summary(): Promise<ExplorerGapSummary> {
    const { rows } = await this.exec.query<{
      ranges: string | number;
      blocks: string | number | null;
      oldest_from: string | number | null;
      newest_to: string | number | null;
    }>(
      `SELECT COUNT(*) AS ranges, COALESCE(SUM(to_block - from_block + 1), 0) AS blocks,
              MIN(from_block) AS oldest_from, MAX(to_block) AS newest_to
         FROM explorer_gaps`,
    );
    const r = rows[0];
    return {
      ranges: Number(r?.ranges ?? 0),
      blocks: Number(r?.blocks ?? 0),
      oldestFrom: r?.oldest_from == null ? null : Number(r.oldest_from),
      newestTo: r?.newest_to == null ? null : Number(r.newest_to),
    };
  }
}

/** Build the full explorer repository set bound to one executor (pool or tx client). */
function buildSet(
  exec: PgExecutor,
  batch: Batch,
  floors: RetentionFloorCache,
): Omit<IExplorerRepositories, "transaction"> {
  const floorSource: FloorSource = (e) => floors.read(e);
  return {
    blocks: new PgBlockRepository(exec, batch),
    transactions: new PgTransactionRepository(exec, batch, floorSource),
    logs: new PgLogRepository(exec, batch, floorSource),
    tokenTransfers: new PgTokenTransferRepository(exec, batch, floorSource),
    nft: new PgNftRepository(exec, batch),
    nftMarket: new PgNftMarketRepository(exec, batch),
    nativeTransfers: new PgNativeTransferRepository(exec, batch, floorSource),
    contractCreations: new PgContractCreationRepository(exec, batch),
    relationships: new PgRelationshipRepository(exec, batch),
    addresses: new PgAddressRepository(exec, batch),
    labels: new PgLabelRepository(exec),
    gaps: new PgExplorerGapRepository(exec),
    retention: new PgRetentionRepository(exec, floors),
    meta: new PgExplorerMeta(exec),
  };
}

export interface PgExplorerRepositoryOptions {
  /**
   * How long user-facing reads may keep using retention floors they read
   * (default {@link RETENTION_FLOOR_TTL_MS}). 0 re-reads on every call.
   */
  readonly retentionFloorTtlMs?: number;
  /** The partition manager's DDL timeouts (default {@link DEFAULT_PARTITION_TIMEOUTS}); rehearsals shorten them. */
  readonly partitionTimeouts?: PartitionAdminTimeouts;
}

/**
 * Every statement's failure goes through the Explorer Plan A classification
 * (amendment A8, partitionErrors.ts): a row above the newest partition
 * surfaces as MissingPartitionError and a row past a still-plain table's
 * cutover CHECK as LegacyRangeViolation, whichever writer issued it; any
 * other error passes through untouched. Inside a transaction the typed error
 * leaves `fn`, so the batch rolls back exactly as for any other error.
 */
function classifying(exec: PgExecutor): PgExecutor {
  return {
    async query<T = Record<string, unknown>>(text: string, params?: readonly unknown[]) {
      try {
        return await exec.query<T>(text, params);
      } catch (err) {
        throw classifyPartitionWriteError(err) ?? err;
      }
    },
  };
}

/** Postgres-backed implementation of {@link IExplorerRepositories}. */
export function createPgExplorerRepositories(
  pg: PgDatabase,
  options: PgExplorerRepositoryOptions = {},
): IExplorerRepositories {
  const floors = new RetentionFloorCache(options.retentionFloorTtlMs ?? RETENTION_FLOOR_TTL_MS, () => Date.now());
  // The partition manager's seam (Plan A PR-3). Its sessions are its own
  // connections, never a serving or a transaction client. Absent when the
  // handle cannot open one (test doubles of the pool).
  const partitions =
    typeof (pg as Partial<PgDatabase>).withDedicatedSession === "function"
      ? new PgPartitionAdmin(
          (fn) => pg.withDedicatedSession(PARTITION_MAINTENANCE_APP, fn),
          options.partitionTimeouts ?? DEFAULT_PARTITION_TIMEOUTS,
        )
      : undefined;
  const make = (exec: PgExecutor, batch: Batch): IExplorerRepositories => ({
    ...buildSet(exec, batch, floors),
    ...(partitions ? { partitions } : {}),
    transaction: async <T>(fn: (tx: IExplorerRepositories) => Promise<T>): Promise<T> =>
      batch(async (client) => {
        // Inside the tx, every repo write must land on the same client, and any
        // nested transaction() reuses it (no new BEGIN).
        const txRepos = make(client, (f) => f(client));
        return fn(txRepos);
      }),
  });

  const poolBatch: Batch = (fn) => pg.withTransaction((client) => fn(classifying(client)));
  return make(classifying(pg.exec), poolBatch);
}
