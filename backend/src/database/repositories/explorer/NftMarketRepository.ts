import type { Database as SqliteDatabase, Statement } from "better-sqlite3";

import type {
  NftCollectionWindowStats,
  NftSaleKind,
  NftStandard,
  StoredLog,
  StoredNft1155Transfer,
  StoredNftCollection,
  StoredNftSale,
  StoredNftTransfer,
  StoredTokenTransfer,
  StoredTransaction,
} from "../../../types";
import type {
  NftHolderDistribution,
  NftLeaderboardRow,
  NftLeaderboardSort,
  NftSaleAggregates,
  NftSaleCursor,
  NftVenueCount,
} from "./IExplorerRepositories";
import { NFT_BURN_ADDRESSES } from "./NftRepository";

/** Whitelisted sort-key → column map. NEVER interpolate a raw client string. */
const SORT_COLUMNS: Record<NftLeaderboardSort, string> = {
  sale_count: "s.sale_count",
  unique_buyers: "s.unique_buyers",
  volume_native: "s.volume_native",
  median_native: "s.median_native",
  floor_native: "s.floor_native",
  wash_score: "s.wash_score",
};

/** IN-clause chunk size (SQLite's default max variable count is 999). */
const IN_CHUNK = 500;

interface SaleRow {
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

function toSale(r: SaleRow): StoredNftSale {
  return {
    txHash: r.tx_hash,
    logIndex: r.log_index,
    fillIndex: r.fill_index,
    blockNumber: r.block_number,
    ts: r.ts,
    contract: r.contract,
    tokenId: r.token_id,
    standard: r.standard as NftStandard,
    amount: r.amount,
    buyer: r.buyer,
    seller: r.seller,
    venue: r.venue,
    kind: r.kind as NftSaleKind,
    currency: r.currency,
    priceRaw: r.price_raw,
    priceNative: r.price_native,
  };
}

interface StatsRow {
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

function toStats(r: StatsRow): NftCollectionWindowStats {
  return {
    contract: r.contract,
    windowSec: r.window_sec,
    saleCount: r.sale_count,
    volumeNative: r.volume_native,
    ammCount: r.amm_count,
    ammVolumeNative: r.amm_volume_native,
    uniqueBuyers: r.unique_buyers,
    uniqueSellers: r.unique_sellers,
    medianNative: r.median_native,
    floorNative: r.floor_native,
    floorSource: r.floor_source as NftCollectionWindowStats["floorSource"],
    holders: r.holders,
    top10Share: r.top10_share,
    washScore: r.wash_score,
    washReasons: r.wash_reasons,
    computedTs: r.computed_ts,
  };
}

interface CollectionRow {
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

function toCollection(r: CollectionRow): StoredNftCollection {
  return {
    contract: r.contract,
    name: r.name,
    symbol: r.symbol,
    standard: r.standard as NftStandard | null,
    holderCount: r.holder_count,
    lifetimeSales: r.lifetime_sales,
    firstSaleTs: r.first_sale_ts,
    lastActivityTs: r.last_activity_ts,
    updatedTs: r.updated_ts,
    coverImage: r.cover_image ?? null,
  };
}

/** Exact median of a sorted-ascending number array (null when empty). */
export function medianOfSorted(sorted: number[]): number | null {
  const n = sorted.length;
  if (n === 0) return null;
  const mid = n >> 1;
  return n % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * SQLite-backed NFT market store (Stage A). All writes are idempotent — the
 * sales PK gates inserts, the derived tables are full-row upserts — so the
 * normalizer's chunk replays and stats recomputes are always safe. The manual
 * (JS) median here mirrors Postgres's percentile_cont exactly for the linear
 * interpolation midpoint of an even-sized set.
 */
export class NftMarketRepository {
  private readonly insertSaleStmt: Statement;
  private readonly insertSalesTx: (rows: StoredNftSale[]) => number;
  private readonly saleAggStmt: Statement;
  private readonly ammAggStmt: Statement;
  private readonly salePricesStmt: Statement;
  private readonly salesSinceStmt: Statement;
  private readonly tapeStmt: Statement;
  private readonly tapeFirstStmt: Statement;
  private readonly lifetimeCountStmt: Statement;
  private readonly lowestListingStmt: Statement;
  private readonly lowestSaleStmt: Statement;
  private readonly holders721Stmt: Statement;
  private readonly holders1155Stmt: Statement;
  private readonly contractsSinceStmt: Statement;
  private readonly saleContractsStmt: Statement;
  private readonly maxSaleBlockStmt: Statement;
  private readonly contractsAboveBlockStmt: Statement;
  private readonly tradesInTsRangeStmt: Statement;
  private readonly upsertStatsStmt: Statement;
  private readonly upsertCollectionStmt: Statement;
  private readonly getCollectionStmt: Statement;
  private readonly missingMetaStmt: Statement;
  private readonly venuesSeenStmt: Statement;
  private readonly statsForContractStmt: Statement;
  private readonly saleCountStmt: Statement;
  private readonly leaderboardStmts = new Map<NftLeaderboardSort, Statement>();

  constructor(private readonly db: SqliteDatabase) {
    this.insertSaleStmt = db.prepare(`
      INSERT OR IGNORE INTO nft_sales
        (tx_hash, log_index, fill_index, block_number, ts, contract, token_id, standard,
         amount, buyer, seller, venue, kind, currency, price_raw, price_native)
      VALUES
        (@txHash, @logIndex, @fillIndex, @blockNumber, @ts, @contract, @tokenId, @standard,
         @amount, @buyer, @seller, @venue, @kind, @currency, @priceRaw, @priceNative)
    `);
    this.insertSalesTx = db.transaction((rows: StoredNftSale[]): number => {
      let inserted = 0;
      for (const r of rows) inserted += this.insertSaleStmt.run(r).changes;
      return inserted;
    });

    // kind='sale' ONLY — amm_swap and mint are separate populations by design.
    this.saleAggStmt = db.prepare(`
      SELECT COUNT(*) AS c,
             COALESCE(SUM(price_native), 0) AS vol,
             COUNT(DISTINCT buyer) AS buyers,
             COUNT(DISTINCT seller) AS sellers
      FROM nft_sales
      WHERE contract = @contract AND ts >= @since AND kind = 'sale'
    `);
    this.ammAggStmt = db.prepare(`
      SELECT COUNT(*) AS c, COALESCE(SUM(price_native), 0) AS vol
      FROM nft_sales
      WHERE contract = @contract AND ts >= @since AND kind = 'amm_swap'
    `);
    // Manual median input (sorted ascending; PG uses percentile_cont instead).
    this.salePricesStmt = db.prepare(`
      SELECT price_native AS p FROM nft_sales
      WHERE contract = @contract AND ts >= @since AND kind = 'sale' AND price_native IS NOT NULL
      ORDER BY price_native ASC
    `);
    // ts leads the order (same rows as block order — block timestamps never
    // decrease) so (contract, ts) serves the scan; see the PG twin.
    this.salesSinceStmt = db.prepare(`
      SELECT * FROM nft_sales
      WHERE contract = @contract AND ts >= @since AND kind = 'sale'
      ORDER BY ts ASC, block_number ASC, log_index ASC, fill_index ASC
      LIMIT @limit
    `);
    // Tape: tuple cursor via OR expansion (SQLite has no row-value comparison),
    // bounded by the ts of the first sale at or above the cursor block.
    this.tapeStmt = db.prepare(`
      SELECT * FROM nft_sales
      WHERE contract = @contract
        AND ts <= COALESCE(
          (SELECT ts FROM nft_sales WHERE block_number >= @block
            ORDER BY block_number ASC LIMIT 1),
          9223372036854775807)
        AND (block_number < @block
             OR (block_number = @block AND (log_index < @log
                 OR (log_index = @log AND fill_index < @fill))))
      ORDER BY ts DESC, block_number DESC, log_index DESC, fill_index DESC
      LIMIT @limit
    `);
    this.tapeFirstStmt = db.prepare(`
      SELECT * FROM nft_sales WHERE contract = @contract
      ORDER BY ts DESC, block_number DESC, log_index DESC, fill_index DESC
      LIMIT @limit
    `);
    this.lifetimeCountStmt = db.prepare(
      `SELECT COUNT(*) AS c FROM nft_sales WHERE contract = @contract AND kind = 'sale'`,
    );
    this.lowestListingStmt = db.prepare(`
      SELECT MIN(price_native) AS p FROM nft_listings
      WHERE contract = @contract AND price_native IS NOT NULL
        AND (expiry_ts IS NULL OR expiry_ts > @now)
    `);
    this.lowestSaleStmt = db.prepare(`
      SELECT MIN(price_native) AS p FROM nft_sales
      WHERE contract = @contract AND ts >= @since AND kind = 'sale' AND price_native IS NOT NULL
    `);
    const burnList = NFT_BURN_ADDRESSES.map((a) => `'${a}'`).join(", ");
    this.holders721Stmt = db.prepare(`
      SELECT owner, COUNT(*) AS n FROM nft_tokens
      WHERE contract = @contract AND owner NOT IN (${burnList})
      GROUP BY owner ORDER BY n DESC
    `);
    this.holders1155Stmt = db.prepare(`
      SELECT owner, SUM(CAST(amount AS REAL)) AS n FROM nft_1155_balances
      WHERE contract = @contract AND CAST(amount AS REAL) > 0
      GROUP BY owner ORDER BY n DESC
    `);
    this.contractsSinceStmt = db.prepare(
      `SELECT DISTINCT contract FROM nft_sales WHERE ts >= @since`,
    );
    // Stalest first: no registry row (NULL sorts first ascending in SQLite),
    // then oldest updated_ts; contract breaks ties deterministically.
    this.saleContractsStmt = db.prepare(`
      SELECT s.contract AS contract
        FROM (SELECT DISTINCT contract FROM nft_sales) s
        LEFT JOIN nft_collections c ON c.contract = s.contract
       ORDER BY c.updated_ts ASC, s.contract ASC
    `);
    this.maxSaleBlockStmt = db.prepare(`SELECT MAX(block_number) AS b FROM nft_sales`);
    this.contractsAboveBlockStmt = db.prepare(`
      SELECT contract, MAX(CASE WHEN kind <> 'mint' THEN 1 ELSE 0 END) AS trade,
             MAX(block_number) AS b
        FROM nft_sales WHERE block_number > @block GROUP BY contract
    `);
    this.tradesInTsRangeStmt = db.prepare(`
      SELECT DISTINCT contract FROM nft_sales
       WHERE ts >= @fromTs AND ts < @toTs AND kind <> 'mint'
    `);
    this.upsertStatsStmt = db.prepare(`
      INSERT INTO nft_collection_stats
        (contract, window_sec, sale_count, volume_native, amm_count, amm_volume_native,
         unique_buyers, unique_sellers, median_native, floor_native, floor_source,
         holders, top10_share, wash_score, wash_reasons, computed_ts)
      VALUES
        (@contract, @windowSec, @saleCount, @volumeNative, @ammCount, @ammVolumeNative,
         @uniqueBuyers, @uniqueSellers, @medianNative, @floorNative, @floorSource,
         @holders, @top10Share, @washScore, @washReasons, @computedTs)
      ON CONFLICT(contract, window_sec) DO UPDATE SET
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
        computed_ts = excluded.computed_ts
    `);
    // name/symbol/standard COALESCE so a null recompute never clobbers a
    // previously-resolved value (meta resolution is best-effort and cached).
    this.upsertCollectionStmt = db.prepare(`
      INSERT INTO nft_collections
        (contract, name, symbol, standard, holder_count, lifetime_sales,
         first_sale_ts, last_activity_ts, updated_ts)
      VALUES
        (@contract, @name, @symbol, @standard, @holderCount, @lifetimeSales,
         @firstSaleTs, @lastActivityTs, @updatedTs)
      ON CONFLICT(contract) DO UPDATE SET
        name = COALESCE(excluded.name, nft_collections.name),
        symbol = COALESCE(excluded.symbol, nft_collections.symbol),
        standard = COALESCE(excluded.standard, nft_collections.standard),
        holder_count = excluded.holder_count,
        lifetime_sales = excluded.lifetime_sales,
        first_sale_ts = COALESCE(excluded.first_sale_ts, nft_collections.first_sale_ts),
        last_activity_ts = excluded.last_activity_ts,
        updated_ts = excluded.updated_ts
    `);
    this.getCollectionStmt = db.prepare(`SELECT * FROM nft_collections WHERE contract = @contract`);
    this.missingMetaStmt = db.prepare(
      `SELECT contract FROM nft_collections WHERE name IS NULL LIMIT @limit`,
    );
    this.venuesSeenStmt = db.prepare(`
      SELECT venue, COUNT(*) AS c FROM nft_sales
      WHERE contract = @contract AND kind = 'sale'
      GROUP BY venue ORDER BY c DESC
    `);
    this.statsForContractStmt = db.prepare(
      `SELECT * FROM nft_collection_stats WHERE contract = @contract ORDER BY window_sec ASC`,
    );
    this.saleCountStmt = db.prepare(`SELECT COUNT(*) AS c FROM nft_sales`);
  }

  public insertSales(rows: StoredNftSale[]): number {
    if (!rows.length) return 0;
    return this.insertSalesTx(rows);
  }

  public logsByTopicsInRange(topics: string[], fromBlock: number, toBlock: number): StoredLog[] {
    if (!topics.length) return [];
    const marks = topics.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT * FROM logs WHERE topic0 IN (${marks}) AND block_number BETWEEN ? AND ?
         ORDER BY block_number ASC, log_index ASC`,
      )
      .all(...topics, fromBlock, toBlock) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      txHash: r.tx_hash as string,
      logIndex: r.log_index as number,
      blockNumber: r.block_number as number,
      ts: r.ts as number,
      address: r.address as string,
      topic0: r.topic0 as string | null,
      topic1: r.topic1 as string | null,
      topic2: r.topic2 as string | null,
      topic3: r.topic3 as string | null,
      data: r.data as string,
      eventName: r.event_name as string | null,
      decoded: r.decoded as string | null,
      decoder: r.decoder as string | null,
    }));
  }

  public nftTransfersInRange(fromBlock: number, toBlock: number): StoredNftTransfer[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM nft_transfers WHERE block_number BETWEEN ? AND ?
         ORDER BY block_number ASC, log_index ASC`,
      )
      .all(fromBlock, toBlock) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      txHash: r.tx_hash as string,
      logIndex: r.log_index as number,
      blockNumber: r.block_number as number,
      ts: r.ts as number,
      contract: r.contract as string,
      tokenId: r.token_id as string,
      from: r.from_addr as string,
      to: r.to_addr as string,
    }));
  }

  public nft1155TransfersInRange(fromBlock: number, toBlock: number): StoredNft1155Transfer[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM nft_1155_transfers WHERE block_number BETWEEN ? AND ?
         ORDER BY block_number ASC, log_index ASC, transfer_index ASC`,
      )
      .all(fromBlock, toBlock) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      txHash: r.tx_hash as string,
      logIndex: r.log_index as number,
      transferIndex: r.transfer_index as number,
      blockNumber: r.block_number as number,
      ts: r.ts as number,
      contract: r.contract as string,
      tokenId: r.token_id as string,
      from: r.from_addr as string,
      to: r.to_addr as string,
      amount: r.amount as string,
    }));
  }

  public transactionsByHashes(hashes: string[]): StoredTransaction[] {
    const out: StoredTransaction[] = [];
    for (let i = 0; i < hashes.length; i += IN_CHUNK) {
      const chunk = hashes.slice(i, i + IN_CHUNK);
      const marks = chunk.map(() => "?").join(", ");
      const rows = this.db
        .prepare(`SELECT * FROM transactions WHERE hash IN (${marks})`)
        .all(...chunk) as Array<Record<string, unknown>>;
      for (const r of rows) {
        out.push({
          hash: r.hash as string,
          blockNumber: r.block_number as number,
          blockHash: r.block_hash as string | null,
          ts: r.ts as number,
          txIndex: r.tx_index as number,
          from: r.from_addr as string,
          to: r.to_addr as string | null,
          createdContract: r.created_contract as string | null,
          nonce: r.nonce as number | null,
          value: r.value as string,
          gas: r.gas as string | null,
          gasPrice: r.gas_price as string | null,
          maxFee: r.max_fee as string | null,
          maxPriorityFee: r.max_priority_fee as string | null,
          txType: r.tx_type as number | null,
          input: r.input as string,
          methodSelector: r.method_selector as string | null,
          methodName: r.method_name as string | null,
          status: r.status as number | null,
          gasUsed: r.gas_used as string | null,
          effectiveGasPrice: r.effective_gas_price as string | null,
          fee: r.fee as string | null,
          logCount: r.log_count as number,
          tokenTransferCount: r.token_transfer_count as number,
          category: r.category as string | null,
          error: r.error as string | null,
        });
      }
    }
    return out;
  }

  public tokenTransfersByTxHashes(hashes: string[], token: string): StoredTokenTransfer[] {
    const out: StoredTokenTransfer[] = [];
    const t = token.toLowerCase();
    for (let i = 0; i < hashes.length; i += IN_CHUNK) {
      const chunk = hashes.slice(i, i + IN_CHUNK);
      const marks = chunk.map(() => "?").join(", ");
      const rows = this.db
        .prepare(`SELECT * FROM token_transfers WHERE token = ? AND tx_hash IN (${marks})`)
        .all(t, ...chunk) as Array<Record<string, unknown>>;
      for (const r of rows) {
        out.push({
          chainId: r.chain_id as number,
          txHash: r.tx_hash as string,
          logIndex: r.log_index as number,
          blockNumber: r.block_number as number,
          ts: r.ts as number,
          token: r.token as string,
          from: r.from_addr as string,
          to: r.to_addr as string,
          amount: r.amount as string,
          decimals: r.decimals as number | null,
          symbol: r.symbol as string | null,
          name: r.name as string | null,
          isMint: r.is_mint as number,
          isBurn: r.is_burn as number,
        });
      }
    }
    return out;
  }

  public knownContracts(addrs: string[]): Set<string> {
    const out = new Set<string>();
    const unique = [...new Set(addrs.map((a) => a.toLowerCase()))];
    for (let i = 0; i < unique.length; i += IN_CHUNK) {
      const chunk = unique.slice(i, i + IN_CHUNK);
      const marks = chunk.map(() => "?").join(", ");
      const stats = this.db
        .prepare(`SELECT address FROM address_stats WHERE is_contract = 1 AND address IN (${marks})`)
        .all(...chunk) as Array<{ address: string }>;
      for (const r of stats) out.add(r.address);
      const created = this.db
        .prepare(`SELECT address FROM contract_creations WHERE address IN (${marks})`)
        .all(...chunk) as Array<{ address: string }>;
      for (const r of created) out.add(r.address);
    }
    return out;
  }

  public contractsWithSalesSince(since: number): string[] {
    return (this.contractsSinceStmt.all({ since }) as Array<{ contract: string }>).map(
      (r) => r.contract,
    );
  }

  public saleContractsByStaleness(): string[] {
    return (this.saleContractsStmt.all() as Array<{ contract: string }>).map((r) => r.contract);
  }

  public collectionsByStaleness(): string[] {
    return (
      this.db
        .prepare(`SELECT contract FROM nft_collections ORDER BY updated_ts ASC, contract ASC`)
        .all() as Array<{ contract: string }>
    ).map((r) => r.contract);
  }

  public maxSaleBlock(): number | null {
    return (this.maxSaleBlockStmt.get() as { b: number | null }).b;
  }

  public contractsWithSalesAboveBlock(block: number): {
    trade: string[];
    mintOnly: string[];
    maxBlock: number | null;
  } {
    const rows = this.contractsAboveBlockStmt.all({ block }) as Array<{
      contract: string;
      trade: number;
      b: number;
    }>;
    const trade: string[] = [];
    const mintOnly: string[] = [];
    let maxBlock: number | null = null;
    for (const r of rows) {
      (r.trade ? trade : mintOnly).push(r.contract);
      if (maxBlock === null || r.b > maxBlock) maxBlock = r.b;
    }
    return { trade, mintOnly, maxBlock };
  }

  public contractsWithTradesInTsRange(fromTs: number, toTs: number): string[] {
    return (this.tradesInTsRangeStmt.all({ fromTs, toTs }) as Array<{ contract: string }>).map(
      (r) => r.contract,
    );
  }

  public saleAggregates(contract: string, since: number): NftSaleAggregates {
    const c = contract.toLowerCase();
    const sale = this.saleAggStmt.get({ contract: c, since }) as {
      c: number;
      vol: number;
      buyers: number;
      sellers: number;
    };
    const amm = this.ammAggStmt.get({ contract: c, since }) as { c: number; vol: number };
    const prices = (this.salePricesStmt.all({ contract: c, since }) as Array<{ p: number }>).map(
      (r) => r.p,
    );
    return {
      saleCount: sale.c,
      volumeNative: sale.vol,
      uniqueBuyers: sale.buyers,
      uniqueSellers: sale.sellers,
      medianNative: medianOfSorted(prices),
      ammCount: amm.c,
      ammVolumeNative: amm.vol,
    };
  }

  public salesByContractSince(contract: string, since: number, limit: number): StoredNftSale[] {
    return (
      this.salesSinceStmt.all({ contract: contract.toLowerCase(), since, limit }) as SaleRow[]
    ).map(toSale);
  }

  public salesByContract(contract: string, limit: number, cursor?: NftSaleCursor): StoredNftSale[] {
    const c = contract.toLowerCase();
    const rows = cursor
      ? (this.tapeStmt.all({
          contract: c,
          block: cursor.block,
          log: cursor.logIndex,
          fill: cursor.fillIndex,
          limit,
        }) as SaleRow[])
      : (this.tapeFirstStmt.all({ contract: c, limit }) as SaleRow[]);
    return rows.map(toSale);
  }

  public lifetimeSaleCount(contract: string): number {
    return (this.lifetimeCountStmt.get({ contract: contract.toLowerCase() }) as { c: number }).c;
  }

  public lowestListingNative(contract: string): number | null {
    const now = Math.floor(Date.now() / 1000);
    const row = this.lowestListingStmt.get({ contract: contract.toLowerCase(), now }) as {
      p: number | null;
    };
    return row.p;
  }

  public lowestSaleNativeSince(contract: string, since: number): number | null {
    const row = this.lowestSaleStmt.get({ contract: contract.toLowerCase(), since }) as {
      p: number | null;
    };
    return row.p;
  }

  public holderDistribution(contract: string): NftHolderDistribution {
    const c = contract.toLowerCase();
    // ERC-721 wins for the rare dual-standard contract (getContract precedence).
    let rows = this.holders721Stmt.all({ contract: c }) as Array<{ owner: string; n: number }>;
    if (rows.length === 0) {
      rows = this.holders1155Stmt.all({ contract: c }) as Array<{ owner: string; n: number }>;
    }
    if (rows.length === 0) return { holders: 0, top10Share: null };
    const total = rows.reduce((s, r) => s + r.n, 0);
    const top10 = rows.slice(0, 10).reduce((s, r) => s + r.n, 0);
    return { holders: rows.length, top10Share: total > 0 ? top10 / total : null };
  }

  public upsertCollectionStats(rows: NftCollectionWindowStats[]): void {
    const tx = this.db.transaction((rs: NftCollectionWindowStats[]) => {
      for (const r of rs) {
        this.upsertStatsStmt.run({
          contract: r.contract.toLowerCase(),
          windowSec: r.windowSec,
          saleCount: r.saleCount,
          volumeNative: r.volumeNative,
          ammCount: r.ammCount,
          ammVolumeNative: r.ammVolumeNative,
          uniqueBuyers: r.uniqueBuyers,
          uniqueSellers: r.uniqueSellers,
          medianNative: r.medianNative,
          floorNative: r.floorNative,
          floorSource: r.floorSource,
          holders: r.holders,
          top10Share: r.top10Share,
          washScore: r.washScore,
          washReasons: r.washReasons,
          computedTs: r.computedTs,
        });
      }
    });
    tx(rows);
  }

  public upsertCollection(row: StoredNftCollection): void {
    this.upsertCollectionStmt.run({
      contract: row.contract.toLowerCase(),
      name: row.name,
      symbol: row.symbol,
      standard: row.standard,
      holderCount: row.holderCount,
      lifetimeSales: row.lifetimeSales,
      firstSaleTs: row.firstSaleTs,
      lastActivityTs: row.lastActivityTs,
      updatedTs: row.updatedTs,
    });
  }

  public getCollection(contract: string): StoredNftCollection | undefined {
    const row = this.getCollectionStmt.get({ contract: contract.toLowerCase() }) as
      | CollectionRow
      | undefined;
    return row ? toCollection(row) : undefined;
  }

  public collectionsMissingMeta(limit: number): string[] {
    return (this.missingMetaStmt.all({ limit }) as Array<{ contract: string }>).map(
      (r) => r.contract,
    );
  }

  public venuesSeen(contract: string): NftVenueCount[] {
    return (
      this.venuesSeenStmt.all({ contract: contract.toLowerCase() }) as Array<{
        venue: string;
        c: number;
      }>
    ).map((r) => ({ venue: r.venue, count: r.c }));
  }

  /** Chain-wide sale coverage (cached by the stats job — never per view). */
  public globalSaleCoverage(): { total: number; attributed: number } {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN venue NOT IN ('', 'unknown', 'unattributed') THEN 1 ELSE 0 END) AS attributed
           FROM nft_sales WHERE kind = 'sale'`,
      )
      .get() as { total: number; attributed: number | null };
    return { total: row.total, attributed: row.attributed ?? 0 };
  }

  /** First sane token image becomes the cover; never overwrites one. */
  public setCollectionCoverIfEmpty(contract: string, url: string): void {
    this.db
      .prepare(`UPDATE nft_collections SET cover_image = ? WHERE contract = ? AND cover_image IS NULL`)
      .run(url, contract.toLowerCase());
  }

  /** Display images for a page of tokens in one read, keyed by tokenId. */
  public imagesFor(contract: string, tokenIds: string[]): Map<string, string> {
    if (tokenIds.length === 0) return new Map();
    const out = new Map<string, string>();
    for (let i = 0; i < tokenIds.length; i += IN_CHUNK) {
      const chunk = tokenIds.slice(i, i + IN_CHUNK);
      const placeholders = chunk.map(() => "?").join(",");
      const rows = this.db
        .prepare(
          `SELECT token_id, image_url FROM nft_tokens
            WHERE contract = ? AND token_id IN (${placeholders}) AND image_url IS NOT NULL`,
        )
        .all(contract.toLowerCase(), ...chunk) as Array<{ token_id: string; image_url: string }>;
      for (const r of rows) out.set(r.token_id, r.image_url);
    }
    return out;
  }

  /** Sqlite mirror of the Pg alerts sale stream — rollback-path parity only. */
  public salesInBlockRange(
    fromBlock: number,
    toBlock: number,
  ): Array<{
    contract: string;
    tokenId: string;
    priceNative: number | null;
    buyer: string;
    seller: string;
    txHash: string;
    logIndex: number;
    blockNumber: number;
    ts: number;
  }> {
    const rows = this.db
      .prepare(
        `SELECT contract, token_id, price_native, buyer, seller, tx_hash, log_index, block_number, ts
           FROM nft_sales
          WHERE kind = 'sale' AND block_number >= ? AND block_number <= ?
          ORDER BY block_number, log_index, fill_index`,
      )
      .all(fromBlock, toBlock) as Array<{
      contract: string;
      token_id: string;
      price_native: number | null;
      buyer: string;
      seller: string;
      tx_hash: string;
      log_index: number;
      block_number: number;
      ts: number;
    }>;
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

  /** Sqlite mirror of the Pg token detail — rollback-path parity only. */
  public tokenDetail(
    contract: string,
    tokenId: string,
    salesLimit: number,
  ): {
    tokenId: string;
    imageUrl: string | null;
    owner: string | null;
    sales: Array<{
      txHash: string;
      ts: number;
      priceNative: number | null;
      buyer: string;
      seller: string;
      venue: string;
    }>;
  } | null {
    const a = contract.toLowerCase();
    const token = this.db
      .prepare(`SELECT token_id, image_url, owner FROM nft_tokens WHERE contract = ? AND token_id = ?`)
      .get(a, tokenId) as { token_id: string; image_url: string | null; owner: string } | undefined;
    const sales = this.db
      .prepare(
        `SELECT tx_hash, ts, price_native, buyer, seller, venue FROM nft_sales
          WHERE contract = ? AND token_id = ? AND kind = 'sale'
          ORDER BY ts DESC LIMIT ?`,
      )
      .all(a, tokenId, salesLimit) as Array<{
      tx_hash: string;
      ts: number;
      price_native: number | null;
      buyer: string;
      seller: string;
      venue: string;
    }>;
    // Mirror of the Pg degrade: sales history without an ownership row still
    // answers (owner null, never guessed from the last buyer).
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

  /** Sqlite mirror of the Pg alerts floor read — rollback-path parity only. */
  public floorsFor(contracts: string[]): Map<string, number | null> {
    const out = new Map<string, number | null>();
    if (contracts.length === 0) return out;
    for (let i = 0; i < contracts.length; i += IN_CHUNK) {
      const chunk = contracts.slice(i, i + IN_CHUNK).map((c) => c.toLowerCase());
      const placeholders = chunk.map(() => "?").join(",");
      const rows = this.db
        .prepare(
          `SELECT contract, floor_native FROM nft_collection_stats
            WHERE window_sec = 86400 AND contract IN (${placeholders})`,
        )
        .all(...chunk) as Array<{ contract: string; floor_native: number | null }>;
      for (const r of rows) out.set(r.contract, r.floor_native);
    }
    return out;
  }

  /** Sqlite mirror of the Pg floor+source read — rollback-path parity only. */
  public floorDetailsFor(
    contracts: string[],
  ): Map<string, { floorNative: number | null; floorSource: "listing" | "last_sale" | null }> {
    const out = new Map<
      string,
      { floorNative: number | null; floorSource: "listing" | "last_sale" | null }
    >();
    if (contracts.length === 0) return out;
    for (let i = 0; i < contracts.length; i += IN_CHUNK) {
      const chunk = contracts.slice(i, i + IN_CHUNK).map((c) => c.toLowerCase());
      const placeholders = chunk.map(() => "?").join(",");
      const rows = this.db
        .prepare(
          `SELECT contract, floor_native, floor_source FROM nft_collection_stats
            WHERE window_sec = 86400 AND contract IN (${placeholders})`,
        )
        .all(...chunk) as Array<{
        contract: string;
        floor_native: number | null;
        floor_source: "listing" | "last_sale" | null;
      }>;
      for (const r of rows) {
        out.set(r.contract, { floorNative: r.floor_native, floorSource: r.floor_source });
      }
    }
    return out;
  }

  /** Sqlite mirror of the Pg live-sales feed — rollback-path parity only. */
  public recentSalesAcrossCollections(limit: number): Array<{
    txHash: string;
    ts: number;
    contract: string;
    collectionName: string | null;
    tokenId: string;
    priceNative: number | null;
    buyer: string;
    image: string | null;
  }> {
    const rows = this.db
      .prepare(
        `SELECT s.tx_hash, s.ts, s.contract, c.name, s.token_id,
                s.price_native, s.buyer, t.image_url
           FROM nft_sales s
           LEFT JOIN nft_collections c ON c.contract = s.contract
           LEFT JOIN nft_tokens t ON t.contract = s.contract AND t.token_id = s.token_id
          WHERE s.kind = 'sale'
          ORDER BY s.ts DESC, s.log_index DESC
          LIMIT ?`,
      )
      .all(limit) as Array<{
      tx_hash: string;
      ts: number;
      contract: string;
      name: string | null;
      token_id: string;
      price_native: number | null;
      buyer: string;
      image_url: string | null;
    }>;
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

  /** Sqlite mirror of the Pg gallery page — rollback-path parity only. */
  public tokensPage(
    contract: string,
    limit: number,
    offset: number,
  ): {
    items: Array<{ tokenId: string; imageUrl: string | null; owner: string; lastPriceNative: number | null }>;
    total: number;
  } {
    const a = contract.toLowerCase();
    const rows = this.db
      .prepare(
        `SELECT t.token_id, t.image_url, t.owner,
                (SELECT s.price_native FROM nft_sales s
                  WHERE s.contract = t.contract AND s.token_id = t.token_id
                    AND s.kind = 'sale' AND s.price_native IS NOT NULL
                  ORDER BY s.ts DESC LIMIT 1) AS last_price
           FROM nft_tokens t
          WHERE t.contract = ?
          ORDER BY length(t.token_id), t.token_id
          LIMIT ? OFFSET ?`,
      )
      .all(a, limit, offset) as Array<{
      token_id: string;
      image_url: string | null;
      owner: string;
      last_price: number | null;
    }>;
    const total = (
      this.db.prepare(`SELECT COUNT(*) AS n FROM nft_tokens WHERE contract = ?`).get(a) as
        | { n: number }
        | undefined
    )?.n;
    return {
      items: rows.map((r) => ({
        tokenId: r.token_id,
        imageUrl: r.image_url,
        owner: r.owner,
        lastPriceNative: r.last_price,
      })),
      total: total ?? 0,
    };
  }

  /** Sqlite mirror of the Pg top-sales ranking — rollback-path parity only. */
  public topSaleTokens(
    contract: string,
    limit: number,
  ): Array<{ tokenId: string; topPriceNative: number; saleCount: number; lastTs: number }> {
    const rows = this.db
      .prepare(
        `SELECT token_id, MAX(price_native) AS top_price,
                COUNT(*) AS sale_count, MAX(ts) AS last_ts
           FROM nft_sales
          WHERE contract = ? AND kind = 'sale' AND price_native IS NOT NULL
          GROUP BY token_id
          ORDER BY top_price DESC
          LIMIT ?`,
      )
      .all(contract.toLowerCase(), limit) as Array<{
      token_id: string;
      top_price: number;
      sale_count: number;
      last_ts: number;
    }>;
    return rows.map((r) => ({
      tokenId: r.token_id,
      topPriceNative: Number(r.top_price),
      saleCount: Number(r.sale_count),
      lastTs: Number(r.last_ts),
    }));
  }

  public statsForContract(contract: string): NftCollectionWindowStats[] {
    return (
      this.statsForContractStmt.all({ contract: contract.toLowerCase() }) as StatsRow[]
    ).map(toStats);
  }

  public leaderboard(
    windowSec: number,
    sort: NftLeaderboardSort,
    limit: number,
    minLifetimeSales: number,
  ): NftLeaderboardRow[] {
    let stmt = this.leaderboardStmts.get(sort);
    if (!stmt) {
      const col = SORT_COLUMNS[sort];
      // (col IS NULL) ASC pushes null sort values last (PG: NULLS LAST).
      stmt = this.db.prepare(`
        SELECT s.contract AS s_contract, s.window_sec, s.sale_count, s.volume_native,
               s.amm_count, s.amm_volume_native, s.unique_buyers, s.unique_sellers,
               s.median_native, s.floor_native, s.floor_source, s.holders, s.top10_share,
               s.wash_score, s.wash_reasons, s.computed_ts,
               c.contract AS c_contract, c.name, c.symbol, c.standard, c.holder_count,
               c.lifetime_sales, c.first_sale_ts, c.last_activity_ts, c.updated_ts, c.cover_image
        FROM nft_collection_stats s
        JOIN nft_collections c ON c.contract = s.contract
        WHERE s.window_sec = @windowSec AND c.lifetime_sales >= @minSales
        ORDER BY (${col} IS NULL) ASC, ${col} DESC
        LIMIT @limit
      `);
      this.leaderboardStmts.set(sort, stmt);
    }
    const rows = stmt.all({ windowSec, minSales: minLifetimeSales, limit }) as Array<
      Record<string, unknown>
    >;
    return rows.map((r) => ({
      stats: toStats({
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
      collection: toCollection({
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

  public saleCount(): number {
    return (this.saleCountStmt.get() as { c: number }).c;
  }
}
