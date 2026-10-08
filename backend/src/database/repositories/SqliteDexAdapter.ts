import type { Database } from "../Database";
import type { IRepositories } from "../../interfaces";
import { createSyncDexRepositories, type SyncDexRepositories } from "./index";

/**
 * Adapts the synchronous better-sqlite3 DEX repositories to the async
 * {@link IRepositories} contract. Every product method forwards to the sync repo
 * and resolves — the DB work is still synchronous, so this adds no real latency;
 * it only lets the same consumers run against either SQLite or Postgres.
 *
 * This is the rollback-safe default (`DEX_DB_BACKEND=sqlite`). `meta` maps onto
 * the shared SQLite `meta` table (async-shaped, sync underneath). `transaction`
 * batches the adapter's writes under one BEGIN/COMMIT — same mechanics as the
 * explorer's SQLite adapter.
 */
export function createSqliteDexAdapter(database: Database): IRepositories {
  const sync: SyncDexRepositories = createSyncDexRepositories(database);
  const db = database.db;
  const adapter: IRepositories = {
    tokens: {
      upsert: async (t) => {
        sync.tokens.upsert(t);
      },
      get: async (a) => sync.tokens.get(a),
      getMany: async (addrs) => sync.tokens.getMany(addrs),
      list: async (limit) => sync.tokens.list(limit),
      listAfter: async (after, limit) => sync.tokens.listAfter(after, limit),
      count: async () => sync.tokens.count(),
      search: async (q, limit) => sync.tokens.search(q, limit),
      listUncheckedLogos: async (limit) => sync.tokens.listUncheckedLogos(limit),
      listEmptyLogos: async (limit, checkedBefore) =>
        sync.tokens.listEmptyLogos(limit, checkedBefore),
      listEmptyLogosByVolume: async (limit, checkedBefore) =>
        sync.tokens.listEmptyLogosByVolume(limit, checkedBefore),
      filterLogoEligible: async (addrs, checkedBefore) =>
        sync.tokens.filterLogoEligible(addrs, checkedBefore),
      listWithoutLogo: async (limit) => sync.tokens.listWithoutLogo(limit),
      updateLogo: async (a, url) => {
        sync.tokens.updateLogo(a, url);
      },
      markLogoChecked: async (addrs, at) => {
        sync.tokens.markLogoChecked(addrs, at);
      },
    },
    pairs: {
      upsert: async (p) => {
        sync.pairs.upsert(p);
      },
      fillMissingFactory: async (a, t0, t1, f) => sync.pairs.fillMissingFactory(a, t0, t1, f),
      get: async (a) => sync.pairs.get(a),
      getMany: async (addrs) => sync.pairs.getMany(addrs),
      updateReserves: async (a, r0, r1, b, ts) => {
        sync.pairs.updateReserves(a, r0, r1, b, ts);
      },
      updateV3State: async (a, sp, r0, r1, b, ts) => {
        sync.pairs.updateV3State(a, sp, r0, r1, b, ts);
      },
      updateSqrtPrice: async (a, sp, b, ts) => {
        sync.pairs.updateSqrtPrice(a, sp, b, ts);
      },
      list: async (limit) => sync.pairs.list(limit),
      listRecentlyActive: async (version, limit) => sync.pairs.listRecentlyActive(version, limit),
      listDeepestByQuote: async (version, quote, limit) => sync.pairs.listDeepestByQuote(version, quote, limit),
      listByToken: async (t) => sync.pairs.listByToken(t),
      listByQuote: async (t, limit) => sync.pairs.listByQuote(t, limit),
      listStableCounterparties: async (t, ss, sa) => sync.pairs.listStableCounterparties(t, ss, sa),
      count: async () => sync.pairs.count(),
    },
    swaps: {
      insert: async (s) => {
        sync.swaps.insert(s);
      },
      insertMany: async (ss) => sync.swaps.insertMany(ss),
      recentByPair: async (p, limit) => sync.swaps.recentByPair(p, limit),
      recent: async (limit, sinceTs, minUsd) => sync.swaps.recent(limit, sinceTs, minUsd),
      recentByWallet: async (w, limit) => sync.swaps.recentByWallet(w, limit),
      listByBlockRange: async (from, to) => sync.swaps.listByBlockRange(from, to),
      priceTrail: async (pair, span, opts) => sync.swaps.priceTrail(pair, span, opts),
      candles: async (p, i, from, to) => sync.swaps.candles(p, i, from, to),
      windowStats: async (since) => sync.swaps.windowStats(since),
      count: async () => sync.swaps.count(),
      pruneOlderThan: async (ts) => sync.swaps.pruneOlderThan(ts),
      pruneOlderThanChunk: async (ts, limit) => sync.swaps.pruneOlderThanChunk(ts, limit),
      distinctPairs: async () => sync.swaps.distinctPairs(),
      activityRows: async (p, since) => sync.swaps.activityRows(p, since),
      pairWindowStats: async (p, cutoffs, base0) => sync.swaps.pairWindowStats(p, cutoffs, base0),
      pairActivityStats: async (p, since, base0) => sync.swaps.pairActivityStats(p, since, base0),
      swapTimeBounds: async () => sync.swaps.swapTimeBounds(),
      hourlyBuckets: async (from, to) => sync.swaps.hourlyBuckets(from, to),
    },
    candles: {
      touchMany: async (deltas) => {
        sync.candles.touchMany(deltas);
      },
      list: async (p, i, from, to) => sync.candles.list(p, i, from, to),
      listRecent: async (p, i, limit) => sync.candles.listRecent(p, i, limit),
      upsertMany: async (rows) => {
        sync.candles.upsertMany(rows);
      },
      pruneOlderThan: async (cutoff, intervals) => sync.candles.pruneOlderThan(cutoff, intervals),
      pruneOlderThanChunk: async (cutoff, limit, intervals) =>
        sync.candles.pruneOlderThanChunk(cutoff, limit, intervals),
      count: async () => sync.candles.count(),
    },
    pairHourly: {
      touchMany: async (deltas) => {
        sync.pairHourly.touchMany(deltas);
      },
      rolling24h: async (since) => sync.pairHourly.rolling24h(since),
      rolling24hForPairs: async (since, pairs) => sync.pairHourly.rolling24hForPairs(since, pairs),
      replaceMaterialized24h: async (stats) => {
        sync.pairHourly.replaceMaterialized24h(stats);
      },
      materialized24h: async () => sync.pairHourly.materialized24h(),
      upsertMany: async (rows) => {
        sync.pairHourly.upsertMany(rows);
      },
      pruneOlderThan: async (cutoffHour) => sync.pairHourly.pruneOlderThan(cutoffHour),
      count: async () => sync.pairHourly.count(),
    },
    tokenListings: {
      replaceAll: async (rows, ethUsd) => {
        sync.tokenListings.replaceAll(rows, ethUsd ?? null);
      },
      computeRows: async (p) => sync.tokenListings.computeRows(p),
      rebuild: async (p) => sync.tokenListings.rebuild(p),
      list: async (limit, sort) => sync.tokenListings.list(limit, sort),
      getMany: async (addrs) => sync.tokenListings.getMany(addrs),
      count: async () => sync.tokenListings.count(),
    },
    traderStats: {
      applyMany: async (deltas) => {
        sync.traderStats.applyMany(deltas);
      },
      topByPair: async (p, limit, sort) => sync.traderStats.topByPair(p, limit, sort),
      count: async () => sync.traderStats.count(),
    },
    traderPnl: {
      getMany: async (keys) => sync.traderPnl.getMany(keys),
      upsertMany: async (rows) => {
        sync.traderPnl.upsertMany(rows);
      },
      byTrader: async (t, limit) => sync.traderPnl.byTrader(t, limit),
      openPositionsByTrader: async (t, limit) => sync.traderPnl.openPositionsByTrader(t, limit),
      totalsByTrader: async (t) => sync.traderPnl.totalsByTrader(t),
      refreshLeaderboard: async (opts) => sync.traderPnl.refreshLeaderboard(opts),
      leaderboard: async (limit, includeAutomated) =>
        sync.traderPnl.leaderboard(limit, includeAutomated),
      countAutomated: async () => sync.traderPnl.countAutomated(),
      clearLeaderboard: async () => {
        sync.traderPnl.clearLeaderboard();
      },
      leaderboardComputedTs: async () => sync.traderPnl.leaderboardComputedTs(),
      count: async () => sync.traderPnl.count(),
    },
    swapArchive: {
      insertMany: async (rows) => sync.swapArchive.insertMany(rows),
      byTrader: async (t, limit, before) => sync.swapArchive.byTrader(t, limit, before),
      byTraderOnPairs: async (t, pairs, limit) => sync.swapArchive.byTraderOnPairs(t, pairs, limit),
      byPair: async (p, limit, before) => sync.swapArchive.byPair(p, limit, before),
      keysInBlockRange: async (from, to, filter) => sync.swapArchive.keysInBlockRange(from, to, filter),
      count: async () => sync.swapArchive.count(),
      minBlock: async () => sync.swapArchive.minBlock(),
    },
    ingestGaps: {
      record: async (gap) => {
        sync.ingestGaps.record(gap);
      },
      list: async () => sync.ingestGaps.list(),
      listAll: async () => sync.ingestGaps.listAll(),
      advance: async (from, to, newFrom) => {
        sync.ingestGaps.advance(from, to, newFrom);
      },
      delete: async (from, to) => {
        sync.ingestGaps.delete(from, to);
      },
      park: async (from, to) => {
        sync.ingestGaps.park(from, to);
      },
      count: async () => sync.ingestGaps.count(),
      summary: async (aboveBlock) => sync.ingestGaps.summary(aboveBlock),
    },
    launches: {
      upsert: async (l) => {
        sync.launches.upsert(l);
      },
      insertIfAbsent: async (l) => {
        sync.launches.insertIfAbsent(l);
      },
      get: async (t) => sync.launches.get(t),
      list: async (limit) => sync.launches.list(limit),
      count: async () => sync.launches.count(),
      countByFactorySince: async (factories, sinceTs) =>
        sync.launches.countByFactorySince(factories, sinceTs),
      listSince: async (sinceTs, limit) => sync.launches.listSince(sinceTs, limit),
      listImageScanQueue: async (limit) => sync.launches.listImageScanQueue(limit),
      markImageScanned: async (token, ts) => {
        sync.launches.markImageScanned(token, ts);
      },
      listByDeployer: async (d, limit) => sync.launches.listByDeployer(d, limit),
      listByBlockRange: async (fromBlock, toBlock) =>
        sync.launches.listByBlockRange(fromBlock, toBlock),
    },
    launchOutcomes: {
      upsertMany: async (rows) => {
        sync.launchOutcomes.upsertMany(rows);
      },
      getMany: async (tokens) => sync.launchOutcomes.getMany(tokens),
      listMissing: async (limit) => sync.launchOutcomes.listMissing(limit),
      listRefreshDue: async (now, limit) => sync.launchOutcomes.listRefreshDue(now, limit),
      summaryByDeployers: async (d) => sync.launchOutcomes.summaryByDeployers(d),
      historyPopulationByDeployers: async (d, now) =>
        sync.launchOutcomes.historyPopulationByDeployers(d, now),
      count: async () => sync.launchOutcomes.count(),
    },
    // Shared SQLite `meta` table (also the explorer-on-SQLite watermark store).
    meta: sync.meta,
    transaction: async <T>(fn: (tx: IRepositories) => Promise<T>): Promise<T> => {
      // Manual BEGIN/COMMIT (not db.transaction, which requires a sync fn). The
      // adapter's writes run synchronously during fn's microtask chain, so no
      // other macrotask (e.g. the poller) interleaves before COMMIT. Nested
      // per-repo db.transaction() calls (insertManyTx, touchManyTx, …) detect
      // the open transaction and use a SAVEPOINT, so batching still collapses a
      // flush into one write lock. The same adapter is handed back as `tx`: on
      // one SQLite connection everything already shares the open transaction.
      const alreadyOpen = db.inTransaction;
      if (!alreadyOpen) db.exec("BEGIN");
      try {
        const out = await fn(adapter);
        if (!alreadyOpen) db.exec("COMMIT");
        return out;
      } catch (err) {
        if (!alreadyOpen && db.inTransaction) db.exec("ROLLBACK");
        throw err;
      }
    },
  };
  return adapter;
}
