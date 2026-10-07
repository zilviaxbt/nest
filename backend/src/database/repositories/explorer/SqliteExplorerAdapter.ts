import { AsyncLocalStorage } from "node:async_hooks";

import type { Database } from "../../Database";
import type { IMetaRepository } from "../../../interfaces";
import { createExplorerRepositories } from "./index";
import type { IExplorerMeta, IExplorerRepositories } from "./IExplorerRepositories";
import { OPEN_WRITE_VIEW } from "./retentionFloors";

/**
 * One explorer transaction at a time per SQLite connection, across async
 * flows. transaction() holds BEGIN open across the awaits inside `fn`, and two
 * flows woken in one microtask drain (the live loop and the history walk both
 * await HttpChainClient's coalesced getBlockNumber promise) used to interleave
 * inside ONE transaction: the second saw db.inTransaction and joined it. The
 * owner's ROLLBACK then undid the joiner's blocks rows while the joiner went
 * on in autocommit and kept its ERC-20 deltas, which the block's next (novel)
 * ingest applied again; and a joiner's own failure never rolled back, so the
 * owner committed its blocks rows without their deltas. Since deltas key on
 * block novelty (Plan A PR-0) the novelty marker and the deltas are separate
 * statements, so only their own flow may commit or roll them back.
 */
interface TxGate {
  /** Settles when the transaction now holding the gate commits or rolls back. */
  tail: Promise<void>;
  /** The holder's async context, so a nested call from inside `fn` runs in its transaction. */
  readonly holder: AsyncLocalStorage<{ open: boolean }>;
}

const txGates = new WeakMap<object, TxGate>();

/** The connection's gate, shared by every adapter built over it. */
function txGateFor(db: object): TxGate {
  let gate = txGates.get(db);
  if (!gate) {
    gate = { tail: Promise.resolve(), holder: new AsyncLocalStorage<{ open: boolean }>() };
    txGates.set(db, gate);
  }
  return gate;
}

/**
 * Adapts the synchronous better-sqlite3 explorer repositories to the async
 * {@link IExplorerRepositories} contract. Every method just forwards to the sync
 * repo and resolves — the actual DB work is still synchronous, so this adds no
 * real latency; it only lets the same consumers run against either SQLite or
 * Postgres. This is the rollback-safe default (`EXPLORER_DB_BACKEND=sqlite`).
 *
 * Explorer watermarks stay in the shared SQLite `meta` table (the caller passes
 * an {@link IMetaRepository} over it — a dedicated SQLite-backed one, NOT the
 * DEX repo set's meta, which is Postgres-backed on DEX_DB_BACKEND=postgres), so
 * switching to this adapter preserves existing indexer progress.
 */
class SqliteExplorerMeta implements IExplorerMeta {
  constructor(private readonly meta: IMetaRepository) {}
  public async get(key: string): Promise<string | undefined> {
    return this.meta.get(key);
  }
  public async set(key: string, value: string): Promise<void> {
    await this.meta.set(key, value);
  }
  public async getNumber(key: string): Promise<number | undefined> {
    return this.meta.getNumber(key);
  }
  public async setNumber(key: string, value: number): Promise<void> {
    await this.meta.setNumber(key, value);
  }
}

export function createSqliteExplorerAdapter(
  database: Database,
  meta: IMetaRepository,
): IExplorerRepositories {
  const sync = createExplorerRepositories(database);
  const db = database.db;
  const gate = txGateFor(db);

  // Relationship-aggregation reads that previously lived inline in the
  // RelationshipAggregator (which held its own prepared statements on `db`).
  // Prepared once here so the aggregator can stay backend-agnostic.
  const nextDataStmt = db.prepare(
    `SELECT MIN(block_number) AS lo FROM transactions WHERE block_number >= @from`,
  );
  const txAggStmt = db.prepare(`
    SELECT from_addr AS src, to_addr AS dst,
           COUNT(*) AS tx,
           SUM(CASE WHEN status = 1 THEN 1 ELSE 0 END) AS success,
           SUM(CASE WHEN status = 0 THEN 1 ELSE 0 END) AS fail,
           SUM(CAST(value AS REAL)) AS nativeVal,
           SUM(CASE WHEN input != '0x' THEN 1 ELSE 0 END) AS calls,
           MIN(ts) AS firstTs, MAX(ts) AS lastTs
    FROM transactions
    WHERE block_number BETWEEN @from AND @to AND to_addr IS NOT NULL
    GROUP BY from_addr, to_addr
  `);
  const ttAggStmt = db.prepare(`
    SELECT from_addr AS src, to_addr AS dst,
           COUNT(*) AS tt, MIN(ts) AS firstTs, MAX(ts) AS lastTs
    FROM token_transfers
    WHERE block_number BETWEEN @from AND @to AND from_addr != to_addr
    GROUP BY from_addr, to_addr
  `);
  // Overview "24h" rollup — one idx_blocks_ts range aggregate mirroring the Pg
  // implementation, prepared here so the sync BlockRepository stays untouched.
  const blockCountsSinceStmt = db.prepare(`
    SELECT COUNT(*) AS blocks,
           COALESCE(SUM(tx_count), 0) AS tx,
           COALESCE(SUM(token_transfer_count), 0) AS tt
    FROM blocks WHERE ts >= @since
  `);
  // ts→block conversion for the pruner's coverage watermark (idx_blocks_ts
  // seek), mirroring the Pg implementation — prepared here for the same reason.
  const blockMinNumberSinceStmt = db.prepare(
    `SELECT number FROM blocks WHERE ts >= @since ORDER BY ts ASC LIMIT 1`,
  );
  // The pruner's retention-floor and chain-time reads, mirroring Pg. SQLite
  // keeps no floors (retention below), so the pruner never asks for them here;
  // they exist to keep the seam whole.
  const blockMaxNumberBeforeStmt = db.prepare(
    `SELECT number FROM blocks WHERE ts < @before ORDER BY ts DESC, number DESC LIMIT 1`,
  );
  const blockTsAtOrBelowStmt = db.prepare(
    `SELECT ts FROM blocks WHERE number <= @number ORDER BY number DESC LIMIT 1`,
  );

  const adapter: IExplorerRepositories = {
    blocks: {
      upsert: async (b) => {
        sync.blocks.upsert(b);
      },
      upsertMany: async (bs) => sync.blocks.upsertMany(bs),
      getByNumber: async (n) => sync.blocks.getByNumber(n),
      getByHash: async (h) => sync.blocks.getByHash(h),
      latest: async (limit, before) => sync.blocks.latest(limit, before),
      count: async () => sync.blocks.count(),
      maxNumber: async () => sync.blocks.maxNumber(),
      minNumber: async () => sync.blocks.minNumber(),
      minNumberSince: async (since) => {
        const row = blockMinNumberSinceStmt.get({ since }) as { number: number } | undefined;
        return row?.number ?? null;
      },
      maxNumberBefore: async (before) => {
        const row = blockMaxNumberBeforeStmt.get({ before }) as { number: number } | undefined;
        return row?.number ?? null;
      },
      tsAtOrBelow: async (number) => {
        const row = blockTsAtOrBelowStmt.get({ number }) as { ts: number } | undefined;
        return row?.ts ?? null;
      },
      countInRange: async (from, to) => sync.blocks.countInRange(from, to),
      countsSince: async (since) => {
        const r = blockCountsSinceStmt.get({ since }) as { blocks: number; tx: number; tt: number };
        return { blocks: r.blocks, txCount: r.tx, tokenTransferCount: r.tt };
      },
    },
    transactions: {
      upsert: async (tx) => {
        sync.transactions.upsert(tx);
      },
      upsertMany: async (txs) => {
        sync.transactions.upsertMany(txs);
      },
      get: async (h) => sync.transactions.get(h),
      latest: async (limit, before, beforeTx) => sync.transactions.latest(limit, before, beforeTx),
      byBlock: async (n, limit) => sync.transactions.byBlock(n, limit),
      byAddress: async (a, dir, limit, before, beforeTx) => sync.transactions.byAddress(a, dir, limit, before, beforeTx),
      count: async () => sync.transactions.count(),
      countForAddress: async (a) => sync.transactions.countForAddress(a),
      countMissingReceipts: async () => sync.transactions.countMissingReceipts(),
      blocksMissingReceipts: async (limit) => sync.transactions.blocksMissingReceipts(limit),
      setReceiptData: async (rows) => {
        sync.transactions.setReceiptData(rows);
      },
      pruneOlderThanChunk: async (ts, limit) => sync.transactions.pruneOlderThanChunk(ts, limit),
    },
    logs: {
      // The sync stores' upsertMany is INSERT OR IGNORE on the primary key:
      // the insert-if-absent contract insertMany names.
      insertMany: async (rows) => {
        sync.logs.upsertMany(rows);
      },
      // The block hint narrows a partitioned Postgres table; the SQLite table
      // is keyed on the hash already, so the hint is accepted and ignored.
      byTx: async (h, _blockNumber) => sync.logs.byTx(h),
      pruneOlderThanChunk: async (ts, limit) => sync.logs.pruneOlderThanChunk(ts, limit),
    },
    tokenTransfers: {
      insertMany: async (rows) => {
        sync.tokenTransfers.insertMany(rows);
      },
      applyBalanceDeltas: async (deltas) => {
        sync.tokenTransfers.applyBalanceDeltas(deltas);
      },
      seedDeltaFloor: async (block) => sync.tokenTransfers.seedDeltaFloor(block),
      backfillBalances: async () => sync.tokenTransfers.backfillBalances(),
      byTx: async (h, _blockNumber) => sync.tokenTransfers.byTx(h),
      byToken: async (t, limit, before, beforeLog) =>
        sync.tokenTransfers.byToken(t, limit, before, beforeLog),
      byAddress: async (a, limit, before, beforeLog) => sync.tokenTransfers.byAddress(a, limit, before, beforeLog),
      byBlockRange: async (from, to) => sync.tokenTransfers.byBlockRange(from, to),
      firstBlockInRange: async (from, to) => sync.tokenTransfers.firstBlockInRange(from, to),
      countByToken: async (t) => sync.tokenTransfers.countByToken(t),
      count: async () => sync.tokenTransfers.count(),
      topHolders: async (t, limit) => sync.tokenTransfers.topHolders(t, limit),
      holderCount: async (t) => sync.tokenTransfers.holderCount(t),
      walletTokens: async (a, limit) => sync.tokenTransfers.walletTokens(a, limit),
      firstInboundByToken: async (t, limit) => sync.tokenTransfers.firstInboundByToken(t, limit),
      pruneOlderThanChunk: async (ts, limit) => sync.tokenTransfers.pruneOlderThanChunk(ts, limit),
    },
    nft: {
      upsertTransfers: async (rows) => {
        sync.nft.upsertTransfers(rows);
      },
      transfersByContract: async (c, limit, before, beforeLog) =>
        sync.nft.transfersByContract(c, limit, before, beforeLog),
      tokensByOwner: async (o, limit, offset) => sync.nft.tokensByOwner(o, limit, offset),
      countByOwner: async (o) => sync.nft.countByOwner(o),
      holdingsSummaryByOwner: async (o, limit) => sync.nft.holdingsSummaryByOwner(o, limit),
      getToken: async (c, id) => sync.nft.getToken(c, id),
      setMetadata: async (c, id, uri, img, ts) => {
        sync.nft.setMetadata(c, id, uri, img, ts);
      },
      listImagePending: async (now, retry, limit) => sync.nft.listImagePending(now, retry, limit),
      listUriPending: async (now, retry, limit) => sync.nft.listUriPending(now, retry, limit),
      listUriPendingForContract: async (contract, now, retry, limit) =>
        sync.nft.listUriPendingForContract(contract, now, retry, limit),
      setImage: async (c, id, img, ts) => {
        sync.nft.setImage(c, id, img, ts);
      },
      collectionStats: async (c) => sync.nft.collectionStats(c),
      hasActivity: async (c) => sync.nft.hasActivity(c),
      count: async () => sync.nft.count(),
      transferLogsInRange: async (topic0, from, to) => sync.nft.transferLogsInRange(topic0, from, to),
      upsert1155Transfers: async (rows) => sync.nft.upsert1155Transfers(rows),
      holdings1155ByOwner: async (o, limit, offset) => sync.nft.holdings1155ByOwner(o, limit, offset),
      count1155ByOwner: async (o) => sync.nft.count1155ByOwner(o),
      get1155Balance: async (c, id, o) => sync.nft.get1155Balance(c, id, o),
      set1155Metadata: async (c, id, uri, img, ts) => {
        sync.nft.set1155Metadata(c, id, uri, img, ts);
      },
      collection1155Stats: async (c) => sync.nft.collection1155Stats(c),
      has1155Activity: async (c) => sync.nft.has1155Activity(c),
      count1155: async () => sync.nft.count1155(),
      count1155Negative: async () => sync.nft.count1155Negative(),
      transfer1155LogsInRange: async (single, batch, from, to) =>
        sync.nft.transfer1155LogsInRange(single, batch, from, to),
    },
    nftMarket: {
      insertSales: async (rows) => sync.nftMarket.insertSales(rows),
      logsByTopicsInRange: async (topics, from, to) =>
        sync.nftMarket.logsByTopicsInRange(topics, from, to),
      nftTransfersInRange: async (from, to) => sync.nftMarket.nftTransfersInRange(from, to),
      nft1155TransfersInRange: async (from, to) => sync.nftMarket.nft1155TransfersInRange(from, to),
      // Block ranges only narrow a partitioned Postgres table: ignored here.
      transactionsByHashes: async (hashes, _fromBlock, _toBlock) => sync.nftMarket.transactionsByHashes(hashes),
      tokenTransfersByTxHashes: async (hashes, token, _fromBlock, _toBlock) =>
        sync.nftMarket.tokenTransfersByTxHashes(hashes, token),
      knownContracts: async (addrs) => sync.nftMarket.knownContracts(addrs),
      contractsWithSalesSince: async (since) => sync.nftMarket.contractsWithSalesSince(since),
      saleContractsByStaleness: async () => sync.nftMarket.saleContractsByStaleness(),
      collectionsByStaleness: async () => sync.nftMarket.collectionsByStaleness(),
      maxSaleBlock: async () => sync.nftMarket.maxSaleBlock(),
      contractsWithSalesAboveBlock: async (block) =>
        sync.nftMarket.contractsWithSalesAboveBlock(block),
      contractsWithTradesInTsRange: async (fromTs, toTs) =>
        sync.nftMarket.contractsWithTradesInTsRange(fromTs, toTs),
      saleAggregates: async (c, since) => sync.nftMarket.saleAggregates(c, since),
      salesByContractSince: async (c, since, limit) =>
        sync.nftMarket.salesByContractSince(c, since, limit),
      salesByContract: async (c, limit, cursor) => sync.nftMarket.salesByContract(c, limit, cursor),
      lifetimeSaleCount: async (c) => sync.nftMarket.lifetimeSaleCount(c),
      lowestListingNative: async (c) => sync.nftMarket.lowestListingNative(c),
      lowestSaleNativeSince: async (c, since) => sync.nftMarket.lowestSaleNativeSince(c, since),
      holderDistribution: async (c) => sync.nftMarket.holderDistribution(c),
      upsertCollectionStats: async (rows) => {
        sync.nftMarket.upsertCollectionStats(rows);
      },
      upsertCollection: async (row) => {
        sync.nftMarket.upsertCollection(row);
      },
      getCollection: async (c) => sync.nftMarket.getCollection(c),
      collectionsMissingMeta: async (limit) => sync.nftMarket.collectionsMissingMeta(limit),
      venuesSeen: async (c) => sync.nftMarket.venuesSeen(c),
      setCollectionCoverIfEmpty: async (c, url) => {
        sync.nftMarket.setCollectionCoverIfEmpty(c, url);
      },
      globalSaleCoverage: async () => sync.nftMarket.globalSaleCoverage(),
      imagesFor: async (c, ids) => sync.nftMarket.imagesFor(c, ids),
      tokensPage: async (c, limit, offset) => sync.nftMarket.tokensPage(c, limit, offset),
      recentSalesAcrossCollections: async (limit) =>
        sync.nftMarket.recentSalesAcrossCollections(limit),
      salesInBlockRange: async (from, to) => sync.nftMarket.salesInBlockRange(from, to),
      floorsFor: async (contracts) => sync.nftMarket.floorsFor(contracts),
      floorDetailsFor: async (contracts) => sync.nftMarket.floorDetailsFor(contracts),
      tokenDetail: async (c, id, limit) => sync.nftMarket.tokenDetail(c, id, limit),
      topSaleTokens: async (c, limit) => sync.nftMarket.topSaleTokens(c, limit),
      statsForContract: async (c) => sync.nftMarket.statsForContract(c),
      leaderboard: async (windowSec, sort, limit, minSales) =>
        sync.nftMarket.leaderboard(windowSec, sort, limit, minSales),
      saleCount: async () => sync.nftMarket.saleCount(),
    },
    nativeTransfers: {
      insertMany: async (rows) => {
        sync.nativeTransfers.upsertMany(rows);
      },
      count: async () => sync.nativeTransfers.count(),
      byTx: async (h, _blockNumber) => sync.nativeTransfers.byTx(h),
      byBlockRange: async (from, to) => sync.nativeTransfers.byBlockRange(from, to),
      pruneOlderThanChunk: async (ts, limit) => sync.nativeTransfers.pruneOlderThanChunk(ts, limit),
    },
    contractCreations: {
      count: async () => sync.contractCreations.count(),
      unresolved: async (limit) => sync.contractCreations.unresolved(limit),
      setResolved: async (addr, hash, isProxy, impl) => {
        sync.contractCreations.setResolved(addr, hash, isProxy, impl);
      },
      upsert: async (cc) => {
        sync.contractCreations.upsert(cc);
      },
      upsertMany: async (rows) => {
        sync.contractCreations.upsertMany(rows);
      },
      get: async (addr) => sync.contractCreations.get(addr),
      byCreator: async (creator, limit) => sync.contractCreations.byCreator(creator, limit),
    },
    relationships: {
      applyDeltas: async (deltas) => {
        sync.relationships.applyDeltas(deltas);
      },
      outbound: async (a, limit) => sync.relationships.outbound(a, limit),
      inbound: async (a, limit) => sync.relationships.inbound(a, limit),
      countCounterparties: async (a) => sync.relationships.countCounterparties(a),
      count: async () => sync.relationships.count(),
      nextDataBlock: async (from) => {
        const row = nextDataStmt.get({ from }) as { lo: number | null };
        return row.lo ?? null;
      },
      aggregateTxRange: async (from, to) =>
        txAggStmt.all({ from, to }) as import("./IExplorerRepositories").RelTxAgg[],
      aggregateTransferRange: async (from, to) =>
        ttAggStmt.all({ from, to }) as import("./IExplorerRepositories").RelTransferAgg[],
    },
    addresses: {
      touchMany: async (touches) => {
        sync.addresses.touchMany(touches);
      },
      get: async (a) => sync.addresses.get(a),
      upsertEntity: async (e) => {
        sync.addresses.upsertEntity(e);
      },
      getEntity: async (a) => sync.addresses.getEntity(a),
    },
    labels: {
      upsert: async (label) => {
        sync.labels.upsert(label);
      },
      forAddress: async (a) => sync.labels.forAddress(a),
      forAddresses: async (addrs) => sync.labels.forAddresses(addrs),
    },
    // Gap healing is a Postgres-path feature (the rollback SQLite store never
    // fast-forwards far enough to owe ranges) — a no-op that reports nothing owed.
    gaps: {
      record: async () => {},
      list: async () => [],
      advance: async () => {},
      remove: async () => {},
      summary: async () => ({ ranges: 0, blocks: 0, oldestFrom: null, newestTo: null }),
      recordBlocked: async () => {},
      listBlocked: async () => [],
      markHealed: async () => {},
      blockedSummary: async () => ({ blocks: 0, oldest: null, newest: null, fallbackHealed: 0, lastFallbackHealTs: null }),
    },
    // Retention floors are a Postgres-path feature (Explorer Plan A PR-2). On
    // the rollback store retention stays exactly the pruner's row deletes:
    // writers skip nothing, readers hide nothing, and the pruner publishes
    // only balances:covered_from.
    retention: {
      readForWrite: async () => OPEN_WRITE_VIEW,
      readState: async () => null,
      writeRecord: async () => {},
    },
    meta: new SqliteExplorerMeta(meta),
    transaction: async <T>(fn: (tx: IExplorerRepositories) => Promise<T>): Promise<T> => {
      // Manual BEGIN/COMMIT (not db.transaction, which requires a sync fn). The
      // adapter's writes run synchronously during fn's microtask chain, so no
      // other macrotask (e.g. the poller) interleaves before COMMIT. Nested
      // per-repo db.transaction() calls detect the open transaction and use a
      // SAVEPOINT, so batching still collapses a window into one write lock.
      //
      // A call made from inside fn runs in the open transaction, which the
      // outer call commits or rolls back. Any other flow waits at the gate for
      // that COMMIT or ROLLBACK instead of joining (see TxGate).
      if (gate.holder.getStore()?.open) return fn(adapter);
      const previous = gate.tail;
      let release!: () => void;
      gate.tail = new Promise<void>((resolve) => {
        release = resolve;
      });
      await previous;
      const hold = { open: true };
      try {
        if (db.inTransaction) {
          // Opened outside the gate (another adapter on the shared nest.db
          // connection). Joining it is the hazard the gate closes, so refuse;
          // every caller retries its window or job.
          throw new Error("explorer transaction refused: another transaction is open on the shared SQLite connection");
        }
        db.exec("BEGIN");
        try {
          const out = await gate.holder.run(hold, () => fn(adapter));
          db.exec("COMMIT");
          return out;
        } catch (err) {
          if (db.inTransaction) db.exec("ROLLBACK");
          throw err;
        }
      } finally {
        hold.open = false;
        release();
      }
    },
  };

  return adapter;
}
