import type { Database } from "../Database";
import { approxPgCount } from "./pgCount";
import type { PgDatabase, PgExecutor } from "../PgDatabase";
import { MetaRepository } from "./MetaRepository";
import {
  bindPgListingRebuild,
  LISTING_LIQUIDITY_ORDER,
  LISTING_LIQUIDITY_USD_PG,
  LISTING_RATE_CTE_PG,
  LISTING_REBUILD_PG_SELECT,
  LISTING_REBUILD_PG_WRITE,
  listingChangeTuple,
  listingsStampOf,
  PG_LISTINGS_RATE_UPSERT,
} from "./listingRebuildSql";
import { AUTOMATED_REASON_SQL } from "../../services/automatedTrader";
import { OUTCOME_MATURITY_SEC } from "../../services/deployerScore";
import { BoundedTtlCache, type BoundedTtlCacheStats } from "../../utils/boundedTtlCache";
import type {
  ArchivedSwap,
  ArchivedSwapKey,
  CandleBucketDelta,
  CandleSeedPositions,
  ILogger,
  IMetaRepository,
  IngestGap,
  IngestGapRow,
  IngestGapSummary,
  IRepositories,
  PairHourlyDelta,
  PairWindowStats,
  PriceTrailRow,
  TokenListingRebuildParams,
  TokenListingRebuildResult,
  TokenListingRow,
  TraderStatsRow,
} from "../../interfaces";
import type {
  LaunchOutcome,
  Candle,
  Launch,
  Pair,
  PairVersion,
  Swap,
  Token,
  TraderLeaderboardRow,
  TraderPnlRow,
} from "../../types";

const PG_PARAM_LIMIT = 60000;

/**
 * Default cap for {@link listByQuote}, shared with the SQLite twin (which
 * imports it) so the two backends can never drift apart. This is NOT a paging
 * knob — the screener listing build must see EVERY pair quoted in a listed
 * asset, so the cap exists purely as a memory guard, kept far above plausible
 * growth. At its old value of 200k it sat BELOW the WETH-quoted pair
 * population (233,972 of 250,143 pairs, measured 2026-08-22), and because the
 * query orders by last_ts DESC the ~34k least-recently-active pairs fell off
 * the end of every 30s listing refresh — silently delisting exactly the
 * established-but-dormant tokens TokenListingService promises to keep.
 * TokenListingService warns loudly once a result consumes >80% of this cap;
 * when that fires, raise the value here.
 */
export const LIST_BY_QUOTE_LIMIT = 500_000;

/**
 * Runs `fn` in a transaction — a fresh client on the pool, or the CURRENT one
 * when already inside {@link IRepositories.transaction} (no nested BEGIN). The
 * same seam the explorer repositories use: it is what lets SwapIndexer.flush
 * run the swap insert + all four rollups as one atomic commit while every
 * standalone repo call keeps its own per-call transaction.
 */
type Batch = <T>(fn: (exec: PgExecutor) => Promise<T>) => Promise<T>;

/**
 * Which store backs `repos.meta` on the postgres backend.
 *
 * ROLLBACK SWITCH: flip to "sqlite" to re-bind DEX watermarks/flags to the
 * shared SQLite `meta` table (the pre-P1 layout). Safe because the one-time
 * migration only COPIES SQLite rows into `dex_meta` — it never writes back or
 * clears them — so after a flip the indexer resumes from the (possibly stale)
 * SQLite watermark, which at worst replays blocks; replay is deduped by the
 * swaps PK and the fresh-only rollup feed. Note that "sqlite" also gives up
 * the crash-ordering guarantee this migration exists for.
 */
export const DEX_META_BACKEND: "postgres" | "sqlite" = "postgres";

/** Marker key in `dex_meta` proving the one-time SQLite copy already ran. */
export const DEX_META_MIGRATED_KEY = "dex_meta:migrated";

/**
 * Key in `dex_meta` holding when the Top Traders board was last refreshed
 * (unix seconds). Board-level on purpose: a row's computed_ts only moves when
 * that row changes — see PgTraderPnlRepository.refreshLeaderboard.
 */
export const META_TRADER_LEADERBOARD_COMPUTED_TS = "traderLeaderboardComputedTs";

/**
 * How long leaderboardComputedTs believes that stamp on its own. A build from
 * before the stamp existed (a rolled-back indexer, or an old one beside a new
 * API mid-deploy) still refreshes the board and restamps its rows, but never
 * the stamp — trusted forever, the stamp would freeze the page's "refreshed
 * X ago". Set above the refresh job's own staleness ceiling (maxStaleMs: 20
 * minutes at the default 10-minute cadence), so a board refreshing on
 * schedule always takes the one-lookup path. A stamp-writing refresh gives
 * every row it changes the stamp's own time, so the slower path's row check
 * can only turn up a newer time when an older build did the writing.
 */
export const LEADERBOARD_STAMP_TRUST_SEC = 30 * 60;

/**
 * Bulk INSERT ordered value tuples, chunked under Postgres's parameter limit.
 * When `returning` names a column, its values are collected across chunks and
 * returned — with ON CONFLICT DO NOTHING, RETURNING emits only the rows that
 * were genuinely inserted, which is how insertMany reports new-row ids. Pass an
 * array of columns for composite keys (swap_archive); each result is then the
 * raw row object rather than a scalar.
 */
async function bulkInsert(
  exec: PgExecutor,
  table: string,
  columns: string[],
  rows: unknown[][],
  conflict: string,
  returning?: string | string[],
): Promise<unknown[]> {
  const out: unknown[] = [];
  if (rows.length === 0) return out;
  const perRow = columns.length;
  const chunkSize = Math.max(1, Math.floor(PG_PARAM_LIMIT / perRow));
  const returningSql = Array.isArray(returning) ? returning.join(", ") : returning;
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
    const res = await exec.query(
      `INSERT INTO ${table} (${columns.join(", ")}) VALUES ${tuples.join(", ")} ${conflict}` +
        (returningSql ? ` RETURNING ${returningSql}` : ""),
      params,
    );
    if (typeof returning === "string") {
      for (const row of res.rows) out.push(row[returning]);
    } else if (returning) {
      for (const row of res.rows) out.push(row);
    }
  }
  return out;
}

// --------------------------------- mappers ----------------------------------

interface TokenRow {
  address: string;
  symbol: string;
  name: string;
  decimals: number;
  total_supply: string;
  first_seen_block: number;
  logo_url: string | null;
}
function toToken(r: TokenRow): Token {
  return {
    address: r.address,
    symbol: r.symbol,
    name: r.name,
    decimals: r.decimals,
    totalSupply: r.total_supply ?? "0",
    firstSeenBlock: r.first_seen_block,
    logoUrl: r.logo_url,
  };
}

interface PairRow {
  address: string;
  token0: string;
  token1: string;
  factory: string;
  created_block: number;
  reserve0: string;
  reserve1: string;
  version: string;
  sqrt_price_x96: string | null;
  fee_tier: number | null;
  pool_id: string | null;
  last_block: number;
  last_ts: number;
}
function toPair(r: PairRow): Pair {
  return {
    address: r.address,
    token0: r.token0,
    token1: r.token1,
    factory: r.factory,
    createdBlock: r.created_block,
    reserve0: r.reserve0,
    reserve1: r.reserve1,
    version: (r.version as PairVersion) ?? "v2",
    sqrtPriceX96: r.sqrt_price_x96 ?? null,
    // pg returns INTEGER as a JS number, but a NULL still has to survive as null
    // rather than becoming 0 — a 0 tier would render as "0.00%".
    feeTier: r.fee_tier ?? null,
    poolId: r.pool_id ?? null,
    lastBlock: r.last_block,
    lastTs: r.last_ts,
  };
}

interface SwapRow {
  id: string;
  pair: string;
  block: number;
  ts: number;
  tx_hash: string;
  log_index: number;
  sender: string;
  recipient: string;
  amount0_in: string;
  amount1_in: string;
  amount0_out: string;
  amount1_out: string;
  price: number | null;
  price_usd: number | null;
  amount_native: number | null;
  amount_usd: number | null;
}
function toSwap(r: SwapRow): Swap {
  return {
    id: r.id,
    pair: r.pair,
    block: r.block,
    ts: r.ts,
    txHash: r.tx_hash,
    logIndex: r.log_index,
    sender: r.sender,
    recipient: r.recipient,
    amount0In: r.amount0_in,
    amount1In: r.amount1_in,
    amount0Out: r.amount0_out,
    amount1Out: r.amount1_out,
    price: r.price,
    priceUsd: r.price_usd,
    amountNative: r.amount_native,
    amountUsd: r.amount_usd,
  };
}

interface LaunchRow {
  token: string;
  deployer: string;
  pool: string;
  pair_token: string;
  factory: string;
  block: number;
  ts: number;
  tx_hash: string;
  initial_buy_amount: string;
  first_seen_ms: number | null;
}
function toLaunch(r: LaunchRow): Launch {
  return {
    token: r.token,
    deployer: r.deployer,
    pool: r.pool,
    pairToken: r.pair_token,
    factory: r.factory,
    block: r.block,
    ts: r.ts,
    txHash: r.tx_hash,
    initialBuyAmount: r.initial_buy_amount,
    firstSeenMs: r.first_seen_ms ?? null,
  };
}

// ------------------------------- repositories -------------------------------

class PgTokenRepository {
  constructor(private readonly exec: PgExecutor) {}

  async upsert(t: Token): Promise<void> {
    await this.exec.query(
      `INSERT INTO tokens (address, symbol, name, decimals, total_supply, first_seen_block, logo_url)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (address) DO UPDATE SET
         symbol = EXCLUDED.symbol, name = EXCLUDED.name, decimals = EXCLUDED.decimals,
         total_supply = EXCLUDED.total_supply,
         logo_url = COALESCE(tokens.logo_url, EXCLUDED.logo_url)`,
      [t.address.toLowerCase(), t.symbol, t.name, t.decimals, t.totalSupply, t.firstSeenBlock, t.logoUrl ?? null],
    );
  }
  async get(address: string): Promise<Token | undefined> {
    const { rows } = await this.exec.query<TokenRow>(`SELECT * FROM tokens WHERE address=$1`, [
      address.toLowerCase(),
    ]);
    return rows[0] ? toToken(rows[0]) : undefined;
  }
  async getMany(addresses: string[]): Promise<Map<string, Token>> {
    const out = new Map<string, Token>();
    if (addresses.length === 0) return out;
    const { rows } = await this.exec.query<TokenRow>(`SELECT * FROM tokens WHERE address = ANY($1)`, [
      addresses.map((a) => a.toLowerCase()),
    ]);
    for (const r of rows) {
      const t = toToken(r);
      out.set(t.address, t);
    }
    return out;
  }
  async list(limit = 1000): Promise<Token[]> {
    const { rows } = await this.exec.query<TokenRow>(
      `SELECT * FROM tokens ORDER BY first_seen_block DESC LIMIT $1`,
      [limit],
    );
    return rows.map(toToken);
  }
  async listAfter(afterAddress: string, limit: number): Promise<Token[]> {
    const { rows } = await this.exec.query<TokenRow>(
      `SELECT * FROM tokens WHERE address > $1 ORDER BY address LIMIT $2`,
      [afterAddress.toLowerCase(), limit],
    );
    return rows.map(toToken);
  }
  async count(): Promise<number> {
    const { rows } = await this.exec.query<{ c: number }>(`SELECT COUNT(*) AS c FROM tokens`);
    return rows[0]?.c ?? 0;
  }
  async search(query: string, limit: number): Promise<Token[]> {
    const q = query.trim().toLowerCase();
    const { rows } = await this.exec.query<TokenRow>(
      `SELECT * FROM tokens
       WHERE address = $1 OR address ILIKE $2 OR symbol ILIKE $2 OR name ILIKE $2
       ORDER BY (symbol = $3) DESC, (address = $1) DESC, first_seen_block DESC
       LIMIT $4`,
      [q, `%${q}%`, q, limit],
    );
    return rows.map(toToken);
  }
  async listUncheckedLogos(limit: number): Promise<Token[]> {
    const { rows } = await this.exec.query<TokenRow>(
      `SELECT * FROM tokens WHERE logo_url IS NULL ORDER BY first_seen_block DESC LIMIT $1`,
      [limit],
    );
    return rows.map(toToken);
  }
  async listEmptyLogos(limit: number, checkedBefore?: number): Promise<Token[]> {
    const { rows } = await this.exec.query<TokenRow>(
      `SELECT * FROM tokens
       WHERE logo_url = ''
         AND (logo_checked_at IS NULL OR logo_checked_at < $2)
       ORDER BY first_seen_block DESC LIMIT $1`,
      [limit, checkedBefore ?? Number.MAX_SAFE_INTEGER],
    );
    return rows.map(toToken);
  }
  async listEmptyLogosByVolume(limit: number, checkedBefore?: number): Promise<Token[]> {
    const { rows } = await this.exec.query<TokenRow>(
      `WITH active AS (
         SELECT addr, MAX(vol) AS vol FROM (
           SELECT lower(p.token0) AS addr, COALESCE(s.volume_usd, 0) AS vol
             FROM pair_stats_24h s JOIN pairs p ON p.address = s.pair
           UNION ALL
           SELECT lower(p.token1), COALESCE(s.volume_usd, 0)
             FROM pair_stats_24h s JOIN pairs p ON p.address = s.pair
         ) u GROUP BY addr
       )
       SELECT t.* FROM tokens t
       JOIN active a ON a.addr = t.address
       WHERE (t.logo_url = '' OR t.logo_url IS NULL)
         AND (t.logo_checked_at IS NULL OR t.logo_checked_at < $2)
       ORDER BY a.vol DESC
       LIMIT $1`,
      [limit, checkedBefore ?? Number.MAX_SAFE_INTEGER],
    );
    return rows.map(toToken);
  }
  async filterLogoEligible(addresses: string[], checkedBefore?: number): Promise<string[]> {
    if (addresses.length === 0) return [];
    const { rows } = await this.exec.query<{ address: string }>(
      `SELECT address FROM tokens
       WHERE address = ANY($1::text[])
         AND (logo_url = '' OR logo_url IS NULL)
         AND (logo_checked_at IS NULL OR logo_checked_at < $2)`,
      [addresses.map((a) => a.toLowerCase()), checkedBefore ?? Number.MAX_SAFE_INTEGER],
    );
    return rows.map((r) => r.address);
  }
  async markLogoChecked(addresses: string[], checkedAt: number): Promise<void> {
    if (addresses.length === 0) return;
    await this.exec.query(
      `UPDATE tokens SET logo_checked_at = $2 WHERE address = ANY($1::text[])`,
      [addresses.map((a) => a.toLowerCase()), checkedAt],
    );
  }
  async listWithoutLogo(limit: number): Promise<Token[]> {
    const { rows } = await this.exec.query<TokenRow>(
      `SELECT * FROM tokens WHERE logo_url IS NULL OR logo_url = '' ORDER BY first_seen_block DESC LIMIT $1`,
      [limit],
    );
    return rows.map(toToken);
  }
  async updateLogo(address: string, logoUrl: string): Promise<void> {
    await this.exec.query(`UPDATE tokens SET logo_url = $1 WHERE address = $2`, [
      logoUrl,
      address.toLowerCase(),
    ]);
  }
}

/**
 * listByToken cache TTL. 5s bounds reserve staleness below the price memo's
 * own tolerance; a NEW pair still shows instantly because upsert() drops the
 * affected tokens' entries.
 */
const LIST_BY_TOKEN_CACHE_TTL_MS = 5_000;
/**
 * Entry cap. 4,096 with clear-on-full was the 2026-09/10 failure: the two-hop
 * price router touches far more distinct tokens than that per 5s window (every
 * counterparty of every hub it meets), so the map wiped itself continuously
 * and the read ran ~1,300/s anyway (5.88 billion calls, 2026-09-03..10-05).
 * 32,768 LRU entries hold the hubs plus a 5s slice of the long tail. Memory
 * (measured 2026-10-05, Node 22, pointer compression off): ~800 B per cached
 * Pair row including Map overhead, so ~52 MB when tail-dominated plus ~80 KB
 * per full 128-row hub; expect 60-150 MB per process, held at the high-water
 * mark because stale entries drop lazily. The cap bounds ENTRIES, not rows:
 * the theoretical ceiling (every entry a full hub) is ~2.9 GB against the
 * indexer's 4000M max_memory_restart, which would need ~4M pools queried
 * inside one window — not a chain state this cache will meet.
 */
const LIST_BY_TOKEN_CACHE_MAX = 32_768;

class PgPairRepository {
  /**
   * The pairs-by-token read was the #1 statement in the database — 1.14
   * BILLION calls, ~30 CPU-days, issued per priced event by the live tail
   * (2026-08-31 audit). A TTL cache removes the repeats — PROVIDED it never
   * drops the hot hubs: the first version wiped itself whenever it filled, and
   * the router's fan-out filled it every few seconds (see BoundedTtlCache).
   * Entries are treated as immutable by every caller (mutations go through
   * repo methods).
   */
  private readonly byTokenCache = new BoundedTtlCache<string, Pair[]>(
    LIST_BY_TOKEN_CACHE_MAX,
    LIST_BY_TOKEN_CACHE_TTL_MS,
  );

  constructor(private readonly exec: PgExecutor) {}

  async upsert(p: Pair): Promise<void> {
    // Invalidate BEFORE the write returns: the very next listByToken must
    // see the new/changed pair (callers rely on last_ts DESC ordering).
    this.byTokenCache.delete(p.token0.toLowerCase());
    this.byTokenCache.delete(p.token1.toLowerCase());
    await this.exec.query(
      `INSERT INTO pairs (address, token0, token1, factory, created_block, reserve0, reserve1, version, sqrt_price_x96, fee_tier, pool_id, last_block, last_ts)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       ON CONFLICT (address) DO UPDATE SET
         fee_tier = COALESCE(pairs.fee_tier, EXCLUDED.fee_tier),
         pool_id = COALESCE(pairs.pool_id, EXCLUDED.pool_id)
       WHERE pairs.token0 = EXCLUDED.token0 AND pairs.token1 = EXCLUDED.token1
         AND pairs.factory = EXCLUDED.factory AND pairs.version = EXCLUDED.version
         AND (pairs.pool_id IS NULL OR pairs.pool_id IS NOT DISTINCT FROM EXCLUDED.pool_id)`,
      [
        p.address.toLowerCase(),
        p.token0,
        p.token1,
        p.factory,
        p.createdBlock,
        p.reserve0,
        p.reserve1,
        p.version,
        p.sqrtPriceX96 ?? null,
        p.feeTier ?? null,
        p.poolId ?? null,
        p.lastBlock,
        p.lastTs,
      ],
    );
  }
  async fillMissingFactory(address: string, token0: string, token1: string, factory: string): Promise<boolean> {
    this.byTokenCache.delete(token0.toLowerCase());
    this.byTokenCache.delete(token1.toLowerCase());
    const res = await this.exec.query(
      `UPDATE pairs SET factory = $4
       WHERE address = $1 AND factory = '' AND version = 'v2' AND token0 = $2 AND token1 = $3`,
      [address.toLowerCase(), token0.toLowerCase(), token1.toLowerCase(), factory.toLowerCase()],
    );
    return (res.rowCount ?? 0) > 0;
  }
  async get(address: string): Promise<Pair | undefined> {
    const { rows } = await this.exec.query<PairRow>(`SELECT * FROM pairs WHERE address=$1`, [
      address.toLowerCase(),
    ]);
    return rows[0] ? toPair(rows[0]) : undefined;
  }
  async getMany(addresses: string[]): Promise<Map<string, Pair>> {
    const out = new Map<string, Pair>();
    if (addresses.length === 0) return out;
    const { rows } = await this.exec.query<PairRow>(`SELECT * FROM pairs WHERE address = ANY($1)`, [
      addresses.map((a) => a.toLowerCase()),
    ]);
    for (const r of rows) {
      const p = toPair(r);
      out.set(p.address, p);
    }
    return out;
  }
  async updateReserves(
    address: string,
    reserve0: string,
    reserve1: string,
    block: number,
    ts: number,
  ): Promise<void> {
    await this.exec.query(
      `UPDATE pairs SET reserve0=$2, reserve1=$3, last_block=$4, last_ts=$5
       WHERE address=$1 AND $4 >= last_block`,
      [address.toLowerCase(), reserve0, reserve1, block, ts],
    );
  }
  async updateV3State(
    address: string,
    sqrtPriceX96: string,
    reserve0: string,
    reserve1: string,
    block: number,
    ts: number,
  ): Promise<void> {
    await this.exec.query(
      `UPDATE pairs SET sqrt_price_x96=$2, reserve0=$3, reserve1=$4, last_block=$5, last_ts=$6
       WHERE address=$1 AND $5 >= last_block`,
      [address.toLowerCase(), sqrtPriceX96, reserve0, reserve1, block, ts],
    );
  }
  async updateSqrtPrice(address: string, sqrtPriceX96: string, block: number, ts: number): Promise<void> {
    await this.exec.query(
      `UPDATE pairs SET sqrt_price_x96=$2, last_block=$3, last_ts=$4
       WHERE address=$1 AND $3 >= last_block`,
      [address.toLowerCase(), sqrtPriceX96, block, ts],
    );
  }
  async list(limit = 1000): Promise<Pair[]> {
    const { rows } = await this.exec.query<PairRow>(
      `SELECT * FROM pairs ORDER BY created_block DESC LIMIT $1`,
      [limit],
    );
    return rows.map(toPair);
  }
  async listRecentlyActive(version: PairVersion, limit: number): Promise<Pair[]> {
    const { rows } = await this.exec.query<PairRow>(
      `SELECT * FROM pairs WHERE version = $1 ORDER BY last_ts DESC LIMIT $2`,
      [version, limit],
    );
    return rows.map(toPair);
  }
  async listDeepestByQuote(version: PairVersion, quote: string, limit: number): Promise<Pair[]> {
    // Reserves are decimal TEXT without leading zeros, so ordering by length
    // and then bytewise ("C") is numeric order, with no numeric cast of every
    // v3 row; the SQLite twin orders the same way.
    const { rows } = await this.exec.query<PairRow>(
      `SELECT * FROM pairs WHERE version = $1 AND (token0 = $2 OR token1 = $2)
       ORDER BY length(CASE WHEN token0 = $2 THEN reserve0 ELSE reserve1 END) DESC,
         (CASE WHEN token0 = $2 THEN reserve0 ELSE reserve1 END) COLLATE "C" DESC
       LIMIT $3`,
      [version, quote.toLowerCase(), limit],
    );
    return rows.map(toPair);
  }
  /**
   * In-flight pairs-by-token fetches, so concurrent misses for one token share
   * ONE query. WHY (2026-10-05, read off the cache's own counters after #68):
   * 284,842 lookups in a minute, hit rate 26%, yet only 4,387 entries and zero
   * evictions — the misses were not for unknown tokens, they were for tokens
   * whose first fetch was still in flight. The router values ~44 swaps
   * concurrently and fans every one of them out through the same hub tokens,
   * so dozens of lookups for one hub arrive inside the few milliseconds its
   * query takes, and each one missed and queried again.
   */
  private readonly byTokenInflight = new Map<string, Promise<Pair[]>>();
  private byTokenJoined = 0;

  /** Hit/miss/eviction counters for the pairs-by-token cache plus in-flight joins (the ops log reads them each minute). */
  listByTokenCacheStats(reset = false): BoundedTtlCacheStats & { joined: number } {
    const joined = this.byTokenJoined;
    if (reset) this.byTokenJoined = 0;
    return { ...this.byTokenCache.stats(reset), joined };
  }
  async listByToken(token: string): Promise<Pair[]> {
    const t = token.toLowerCase();
    const hit = this.byTokenCache.get(t);
    if (hit) return hit;
    const inflight = this.byTokenInflight.get(t);
    if (inflight) {
      this.byTokenJoined++;
      return inflight;
    }
    const slot: { fetch?: Promise<Pair[]> } = {};
    slot.fetch = (async () => {
      try {
        const { rows } = await this.exec.query<PairRow>(
          `SELECT * FROM pairs WHERE token0=$1 OR token1=$1 ORDER BY last_ts DESC LIMIT 128`,
          [t],
        );
        const pairs = rows.map(toPair);
        this.byTokenCache.set(t, pairs);
        return pairs;
      } finally {
        // Only clear OUR slot: if a synchronous throw ever ran this finally
        // before the slot was set, a later fetch's slot must not be removed.
        if (this.byTokenInflight.get(t) === slot.fetch) this.byTokenInflight.delete(t);
      }
    })();
    this.byTokenInflight.set(t, slot.fetch);
    return slot.fetch;
  }
  async listByQuote(token: string, limit = LIST_BY_QUOTE_LIMIT): Promise<Pair[]> {
    const { rows } = await this.exec.query<PairRow>(
      `SELECT * FROM pairs WHERE token0=$1 OR token1=$1 ORDER BY last_ts DESC LIMIT $2`,
      [token.toLowerCase(), limit],
    );
    return rows.map(toPair);
  }
  async listStableCounterparties(
    token: string,
    stableSymbols: string[],
    stableAddresses: string[],
  ): Promise<Pair[]> {
    const t = token.toLowerCase();
    const symbols = stableSymbols.map((s) => s.toUpperCase());
    // Two steps on purpose. Inlining the symbol match as a CTE/subquery leaves
    // the planner without statistics on upper(symbol) — it estimated 15.6k
    // stables against an actual 211, and that misestimate bought a merge join
    // walking the ENTIRE token1 index (~1.3s, 235k buffers). With a concrete
    // address array the pairs query plans as a BitmapAnd of the two token
    // indexes (~40ms measured on the 249k-pair table).
    // left(symbol, 32) matches idx_tokens_upper_symbol exactly (a bare
    // upper(symbol) index is impossible — the chain carries a 32KB-symbol spam
    // token that busts the btree row limit). Semantics are identical for any
    // target under 32 chars: a longer symbol's 32-char prefix can never equal
    // a short stable symbol. 330ms seq scan -> 3.6ms index probe, measured.
    const { rows: stableRows } = await this.exec.query<{ address: string }>(
      `SELECT address FROM tokens WHERE upper(left(symbol, 32)) = ANY($1::text[])`,
      [symbols],
    );
    const stables = [
      ...new Set([
        ...stableRows.map((r) => r.address.toLowerCase()),
        ...stableAddresses.map((a) => a.toLowerCase()),
      ]),
    ];
    if (stables.length === 0) return [];
    // The LIMIT is a runaway guard against a scam-symbol pair flood; oldest
    // pools first so an established reference pool can never be the row a
    // flood of freshly-deployed fakes pushes out of the window.
    const { rows } = await this.exec.query<PairRow>(
      `SELECT * FROM pairs
       WHERE (token0 = $1 AND token1 = ANY($2::text[]))
          OR (token1 = $1 AND token0 = ANY($2::text[]))
       ORDER BY created_block ASC
       LIMIT 2000`,
      [t, stables],
    );
    return rows.map(toPair);
  }
  async count(): Promise<number> {
    const { rows } = await this.exec.query<{ c: number }>(`SELECT COUNT(*) AS c FROM pairs`);
    return rows[0]?.c ?? 0;
  }
}

class PgSwapRepository {
  constructor(
    private readonly exec: PgExecutor,
    private readonly batch: Batch,
  ) {}

  private static readonly COLS = [
    "id",
    "pair",
    "block",
    "ts",
    "tx_hash",
    "log_index",
    "sender",
    "recipient",
    "amount0_in",
    "amount1_in",
    "amount0_out",
    "amount1_out",
    "price",
    "price_usd",
    "amount_native",
    "amount_usd",
  ];

  private static row(s: Swap): unknown[] {
    return [
      s.id,
      s.pair.toLowerCase(),
      s.block,
      s.ts,
      s.txHash,
      s.logIndex,
      s.sender,
      s.recipient,
      s.amount0In,
      s.amount1In,
      s.amount0Out,
      s.amount1Out,
      s.price,
      s.priceUsd,
      s.amountNative,
      s.amountUsd,
    ];
  }

  async insert(s: Swap): Promise<void> {
    await this.insertMany([s]);
  }
  async insertMany(swaps: Swap[]): Promise<string[]> {
    if (swaps.length === 0) return [];
    // RETURNING id under DO NOTHING yields only genuinely-inserted rows — the
    // new-row report the interface promises (rollup double-count guard).
    const inserted = await this.batch((exec) =>
      bulkInsert(
        exec,
        "swaps",
        PgSwapRepository.COLS,
        swaps.map((s) => PgSwapRepository.row(s)),
        "ON CONFLICT (id) DO NOTHING",
        "id",
      ),
    );
    return inserted.map(String);
  }
  async recentByPair(pair: string, limit: number): Promise<Swap[]> {
    const { rows } = await this.exec.query<SwapRow>(
      `SELECT * FROM swaps WHERE pair=$1 ORDER BY ts DESC, log_index DESC LIMIT $2`,
      [pair.toLowerCase(), limit],
    );
    return rows.map(toSwap);
  }
  /**
   * `minUsd` filters dust HERE rather than in the browser, because the Live
   * Feed asks for exactly as many rows as it renders — filtering afterwards
   * would just render fewer. At a $1,000 floor only ~4% of swaps qualify, so a
   * client-side filter would leave a handful of rows in a hundred-row table.
   * Ordering stays on idx_swaps_ts; the floor is a filter over that scan.
   */
  async recent(limit: number, sinceTs?: number, minUsd?: number): Promise<Swap[]> {
    const where: string[] = [];
    const params: unknown[] = [];
    if (sinceTs != null) {
      params.push(sinceTs);
      where.push(`ts >= $${params.length}`);
    }
    if (minUsd != null && minUsd > 0) {
      params.push(minUsd);
      where.push(`amount_usd >= $${params.length}`);
    }
    params.push(limit);
    const { rows } = await this.exec.query<SwapRow>(
      `SELECT * FROM swaps${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ` +
        `ORDER BY ts DESC, log_index DESC LIMIT $${params.length}`,
      params,
    );
    return rows.map(toSwap);
  }
  async recentByWallet(wallet: string, limit: number): Promise<Swap[]> {
    const w = wallet.toLowerCase();
    const lim = Math.max(1, Math.min(limit, 1000));
    const { rows } = await this.exec.query<SwapRow>(
      `SELECT * FROM (
         (SELECT * FROM swaps WHERE recipient=$1 ORDER BY ts DESC, log_index DESC LIMIT $2)
         UNION
         (SELECT * FROM swaps WHERE sender=$1 ORDER BY ts DESC, log_index DESC LIMIT $2)
       ) u ORDER BY ts DESC, log_index DESC LIMIT $2`,
      [w, lim],
    );
    return rows.map(toSwap);
  }
  async listByBlockRange(fromBlock: number, toBlock: number): Promise<Swap[]> {
    // The alerts evaluator's stream tail: one bounded window per tick, oldest
    // first so transition conditions see swaps in chain order (idx_swaps_block).
    const { rows } = await this.exec.query<SwapRow>(
      `SELECT * FROM swaps WHERE block BETWEEN $1 AND $2 ORDER BY block ASC, log_index ASC`,
      [fromBlock, toBlock],
    );
    return rows.map(toSwap);
  }
  async priceTrail(
    pair: string,
    span: { readonly lookbackFromTs: number; readonly fromTs: number; readonly toTs: number },
    opts: { readonly minNative: number; readonly before: number; readonly limit: number },
  ): Promise<PriceTrailRow[]> {
    // Two bounded legs on idx_swaps_pair_ts: the latest qualifying rows just
    // below the span (a backward scan that stops at `before` hits or at the
    // lookback floor), then the span itself.
    const { rows } = await this.exec.query<{
      ts: string | number;
      price: string | number;
      block: string | number;
      log_index: string | number;
      leg: number;
    }>(
      `(SELECT ts, price, block, log_index, 0 AS leg FROM swaps
         WHERE pair = $1 AND ts >= $2 AND ts < $3 AND price > 0 AND amount_native >= $5
         ORDER BY ts DESC, block DESC, log_index DESC LIMIT $6)
       UNION ALL
       (SELECT ts, price, block, log_index, 1 AS leg FROM swaps
         WHERE pair = $1 AND ts >= $3 AND ts <= $4 AND price > 0 AND amount_native >= $5
         ORDER BY ts ASC, block ASC, log_index ASC LIMIT $7)`,
      [
        pair.toLowerCase(),
        span.lookbackFromTs,
        span.fromTs,
        span.toTs,
        opts.minNative,
        opts.before,
        opts.limit,
      ],
    );
    const before = rows.filter((r) => Number(r.leg) === 0).reverse();
    const inSpan = rows.filter((r) => Number(r.leg) === 1);
    return [...before, ...inSpan].map((r) => ({
      ts: Number(r.ts),
      price: Number(r.price),
      block: Number(r.block),
      logIndex: Number(r.log_index),
    }));
  }
  async candles(
    pair: string,
    intervalSec: number,
    from: number,
    to: number,
  ): Promise<
    Array<Candle & { openBlock: number; openLogIndex: number; closeBlock: number; closeLogIndex: number }>
  > {
    const interval = Math.max(1, Math.floor(intervalSec));
    // USD only — no COALESCE(price_usd, price) / amount_native fallback. The
    // candle series is single-unit; a swap the pricer couldn't value in USD is
    // excluded (price AND volume) rather than folded in as a native-ratio
    // number, so a pricing outage yields an honestly missing/lighter bucket
    // instead of a permanently unit-mixed one. Windows order by (block,
    // log_index) — true chain order; ts ties across blocks in the same second —
    // and each bucket carries its open/close positions to seed the candles
    // table's out-of-order guards on rebuild.
    const { rows } = await this.exec.query<{
      time: number;
      open: number;
      high: number;
      low: number;
      close: number;
      volume: number;
      openBlock: number;
      openLogIndex: number;
      closeBlock: number;
      closeLogIndex: number;
    }>(
      `WITH pts AS (
         SELECT (ts - ts % $2) AS bucket,
                price_usd AS p,
                COALESCE(amount_usd, 0) AS vol,
                block, log_index,
                ROW_NUMBER() OVER (PARTITION BY (ts - ts % $2) ORDER BY block ASC, log_index ASC) AS rn_first,
                ROW_NUMBER() OVER (PARTITION BY (ts - ts % $2) ORDER BY block DESC, log_index DESC) AS rn_last
         FROM swaps
         WHERE pair=$1 AND ts BETWEEN $3 AND $4 AND price_usd IS NOT NULL
       )
       SELECT bucket AS "time",
              MAX(CASE WHEN rn_first = 1 THEN p END) AS "open",
              MAX(p) AS high, MIN(p) AS low,
              MAX(CASE WHEN rn_last = 1 THEN p END) AS close,
              SUM(vol) AS volume,
              MAX(CASE WHEN rn_first = 1 THEN block END) AS "openBlock",
              MAX(CASE WHEN rn_first = 1 THEN log_index END) AS "openLogIndex",
              MAX(CASE WHEN rn_last = 1 THEN block END) AS "closeBlock",
              MAX(CASE WHEN rn_last = 1 THEN log_index END) AS "closeLogIndex"
       FROM pts GROUP BY bucket ORDER BY bucket ASC`,
      [pair.toLowerCase(), interval, from, to],
    );
    return rows.map((r) => ({
      time: r.time,
      open: r.open,
      high: r.high,
      low: r.low,
      close: r.close,
      volume: r.volume,
      openBlock: r.openBlock,
      openLogIndex: r.openLogIndex,
      closeBlock: r.closeBlock,
      closeLogIndex: r.closeLogIndex,
    }));
  }
  async windowStats(sinceTs: number): Promise<Map<string, PairWindowStats>> {
    const { rows } = await this.exec.query<{
      pair: string;
      volumeUsd: number;
      volumeNative: number;
      txCount: number;
      priceOpen: number | null;
      priceClose: number | null;
    }>(
      `WITH pts AS (
         SELECT pair, COALESCE(amount_usd,0) AS vusd, COALESCE(amount_native,0) AS vnat, price,
                ROW_NUMBER() OVER (PARTITION BY pair ORDER BY ts ASC, log_index ASC) AS rn_first,
                ROW_NUMBER() OVER (PARTITION BY pair ORDER BY ts DESC, log_index DESC) AS rn_last
         FROM swaps WHERE ts >= $1
       )
       SELECT pair, SUM(vusd) AS "volumeUsd", SUM(vnat) AS "volumeNative", COUNT(*) AS "txCount",
              MAX(CASE WHEN rn_first = 1 THEN price END) AS "priceOpen",
              MAX(CASE WHEN rn_last = 1 THEN price END) AS "priceClose"
       FROM pts GROUP BY pair`,
      [sinceTs],
    );
    const out = new Map<string, PairWindowStats>();
    for (const r of rows) out.set(r.pair, r);
    return out;
  }
  async count(): Promise<number> {
    // Estimated: exact COUNT(*) here is a full heap scan — see approxPgCount.
    return approxPgCount(this.exec, "swaps", async () => {
      const { rows } = await this.exec.query<{ c: number }>(`SELECT COUNT(*) AS c FROM swaps`);
      return rows[0]?.c ?? 0;
    });
  }
  async pruneOlderThan(ts: number): Promise<number> {
    const res = await this.exec.query(`DELETE FROM swaps WHERE ts < $1`, [ts]);
    return res.rowCount ?? 0;
  }
  async pruneOlderThanChunk(ts: number, limit: number): Promise<number> {
    const res = await this.exec.query(
      `DELETE FROM swaps WHERE ctid IN (SELECT ctid FROM swaps WHERE ts < $1 LIMIT $2)`,
      [ts, limit],
    );
    return res.rowCount ?? 0;
  }
  async distinctPairs(): Promise<string[]> {
    const { rows } = await this.exec.query<{ pair: string }>(`SELECT DISTINCT pair FROM swaps`);
    return rows.map((r) => r.pair);
  }
  async activityRows(
    pair: string,
    sinceTs: number,
  ): Promise<
    Array<{
      ts: number;
      amount0In: string;
      amount1In: string;
      amount0Out: string;
      amount1Out: string;
      amountUsd: number | null;
      amountNative: number | null;
      price: number | null;
      priceUsd: number | null;
      sender: string;
      recipient: string;
    }>
  > {
    const { rows } = await this.exec.query<{
      ts: number;
      amount0_in: string;
      amount1_in: string;
      amount0_out: string;
      amount1_out: string;
      amount_usd: number | null;
      amount_native: number | null;
      price: number | null;
      price_usd: number | null;
      sender: string;
      recipient: string;
    }>(
      `SELECT ts, amount0_in, amount1_in, amount0_out, amount1_out,
              amount_usd, amount_native, price, price_usd, sender, recipient
       FROM swaps WHERE pair=$1 AND ts >= $2`,
      [pair.toLowerCase(), sinceTs],
    );
    return rows.map((r) => ({
      ts: r.ts,
      amount0In: r.amount0_in,
      amount1In: r.amount1_in,
      amount0Out: r.amount0_out,
      amount1Out: r.amount1_out,
      amountUsd: r.amount_usd,
      amountNative: r.amount_native,
      price: r.price,
      priceUsd: r.price_usd,
      sender: r.sender,
      recipient: r.recipient,
    }));
  }
  async pairWindowStats(
    pair: string,
    cutoffs: readonly [number, number, number, number],
    baseIsToken0: boolean,
  ): Promise<{
    lastTs: number;
    windows: Array<{
      volumeUsd: number;
      volumeNative: number;
      txns: number;
      buys: number;
      sells: number;
      buyVolumeUsd: number;
      sellVolumeUsd: number;
      makers: number;
      openPrice: number | null;
      closePrice: number | null;
    }>;
  }> {
    const baseCol = baseIsToken0 ? "0" : "1";
    const buy = `(CAST(amount${baseCol}_in AS DOUBLE PRECISION) - CAST(amount${baseCol}_out AS DOUBLE PRECISION)) < 0`;
    const walletExpr = `NULLIF(LOWER(COALESCE(NULLIF(recipient, ''), sender)), '')`;
    // params: $1 pair, $2..$5 window cutoffs (w0..w3)
    const cols: string[] = [`MAX(ts) AS "lastTs"`];
    for (let i = 0; i < 4; i++) {
      const inWin = `ts >= $${i + 2}`;
      cols.push(
        `SUM(CASE WHEN ${inWin} THEN 1 ELSE 0 END) AS "txns${i}"`,
        `SUM(CASE WHEN ${inWin} THEN COALESCE(amount_usd,0) ELSE 0 END) AS "vusd${i}"`,
        `SUM(CASE WHEN ${inWin} THEN COALESCE(amount_native,0) ELSE 0 END) AS "vnat${i}"`,
        `SUM(CASE WHEN ${inWin} AND ${buy} THEN 1 ELSE 0 END) AS "buys${i}"`,
        `SUM(CASE WHEN ${inWin} AND NOT (${buy}) THEN 1 ELSE 0 END) AS "sells${i}"`,
        `SUM(CASE WHEN ${inWin} AND ${buy} THEN COALESCE(amount_usd,0) ELSE 0 END) AS "bvusd${i}"`,
        `SUM(CASE WHEN ${inWin} AND NOT (${buy}) THEN COALESCE(amount_usd,0) ELSE 0 END) AS "svusd${i}"`,
        `COUNT(DISTINCT CASE WHEN ${inWin} THEN ${walletExpr} END) AS "makers${i}"`,
      );
    }
    const p = pair.toLowerCase();
    const { rows } = await this.exec.query<Record<string, number | null>>(
      `SELECT ${cols.join(", ")} FROM swaps WHERE pair=$1 AND ts >= $5`,
      [p, cutoffs[0], cutoffs[1], cutoffs[2], cutoffs[3]],
    );
    const agg = rows[0] ?? {};
    const windows = cutoffs.map(async (cut, i) => {
      const [open, close] = await Promise.all([this.firstPrice(p, cut), this.lastPrice(p, cut)]);
      return {
        volumeUsd: agg[`vusd${i}`] ?? 0,
        volumeNative: agg[`vnat${i}`] ?? 0,
        txns: agg[`txns${i}`] ?? 0,
        buys: agg[`buys${i}`] ?? 0,
        sells: agg[`sells${i}`] ?? 0,
        buyVolumeUsd: agg[`bvusd${i}`] ?? 0,
        sellVolumeUsd: agg[`svusd${i}`] ?? 0,
        makers: agg[`makers${i}`] ?? 0,
        openPrice: open,
        closePrice: close,
      };
    });
    return { lastTs: agg.lastTs ?? 0, windows: await Promise.all(windows) };
  }
  // First/last positive NATIVE-ratio price (`price`) in a window. These two
  // values exist only to be divided into pairWindowStats' per-window
  // priceChange, so both ends MUST be the same unit — the old
  // COALESCE(price_usd, price) could hand back a USD open against a
  // native-ratio close (USD pricer warm for one end, cold for the other),
  // the same unit-mixing disease the candle fallback had. `price` over
  // `price_usd` because (a) every sibling open/close source
  // (windowStats, hourlyBuckets, pair_hourly.price_open/price_close) already
  // stores `price`, so all windows in one PairStatsDTO agree; and (b)
  // price_usd is derived from price (× native/USD rate), so `price` is
  // non-null whenever price_usd is — dropping the COALESCE loses zero
  // coverage. A window whose swaps carry no native price reports an honest
  // null instead of a cross-unit number. Mirrored in SqliteDexAdapter's
  // SwapRepository (firstPriceStmt/lastPriceStmt).
  private async firstPrice(pair: string, cut: number): Promise<number | null> {
    const { rows } = await this.exec.query<{ px: number }>(
      `SELECT price AS px FROM swaps
       WHERE pair=$1 AND ts >= $2 AND price > 0
       ORDER BY ts ASC, log_index ASC LIMIT 1`,
      [pair, cut],
    );
    return rows[0]?.px ?? null;
  }
  private async lastPrice(pair: string, cut: number): Promise<number | null> {
    const { rows } = await this.exec.query<{ px: number }>(
      `SELECT price AS px FROM swaps
       WHERE pair=$1 AND ts >= $2 AND price > 0
       ORDER BY ts DESC, log_index DESC LIMIT 1`,
      [pair, cut],
    );
    return rows[0]?.px ?? null;
  }
  async pairActivityStats(
    pair: string,
    sinceTs: number,
    baseIsToken0: boolean,
  ): Promise<{
    buys: number;
    sells: number;
    buyVolumeUsd: number;
    sellVolumeUsd: number;
    buyers: number;
    sellers: number;
  }> {
    const baseCol = baseIsToken0 ? "0" : "1";
    const buy = `(CAST(amount${baseCol}_in AS DOUBLE PRECISION) - CAST(amount${baseCol}_out AS DOUBLE PRECISION)) < 0`;
    const walletExpr = `NULLIF(LOWER(COALESCE(NULLIF(recipient, ''), sender)), '')`;
    const { rows } = await this.exec.query<{
      buys: number | null;
      sells: number | null;
      buyVolumeUsd: number | null;
      sellVolumeUsd: number | null;
      buyers: number | null;
      sellers: number | null;
    }>(
      `SELECT
         SUM(CASE WHEN ${buy} THEN 1 ELSE 0 END) AS buys,
         SUM(CASE WHEN NOT (${buy}) THEN 1 ELSE 0 END) AS sells,
         SUM(CASE WHEN ${buy} THEN COALESCE(amount_usd,0) ELSE 0 END) AS "buyVolumeUsd",
         SUM(CASE WHEN NOT (${buy}) THEN COALESCE(amount_usd,0) ELSE 0 END) AS "sellVolumeUsd",
         COUNT(DISTINCT CASE WHEN ${buy} THEN ${walletExpr} END) AS buyers,
         COUNT(DISTINCT CASE WHEN NOT (${buy}) THEN ${walletExpr} END) AS sellers
       FROM swaps WHERE pair=$1 AND ts >= $2`,
      [pair.toLowerCase(), sinceTs],
    );
    const r = rows[0] ?? {};
    return {
      buys: r.buys ?? 0,
      sells: r.sells ?? 0,
      buyVolumeUsd: r.buyVolumeUsd ?? 0,
      sellVolumeUsd: r.sellVolumeUsd ?? 0,
      buyers: r.buyers ?? 0,
      sellers: r.sellers ?? 0,
    };
  }
  async swapTimeBounds(): Promise<{ minTs: number; maxTs: number } | null> {
    const { rows } = await this.exec.query<{ minTs: number | null; maxTs: number | null }>(
      `SELECT MIN(ts) AS "minTs", MAX(ts) AS "maxTs" FROM swaps`,
    );
    const r = rows[0];
    if (!r || r.minTs == null || r.maxTs == null) return null;
    return { minTs: r.minTs, maxTs: r.maxTs };
  }
  async hourlyBuckets(
    from: number,
    to: number,
  ): Promise<
    Array<{
      pair: string;
      hour: number;
      volumeUsd: number;
      volumeNative: number;
      txCount: number;
      priceOpen: number | null;
      priceClose: number | null;
      openBlock: number | null;
      openLogIndex: number | null;
      closeBlock: number | null;
      closeLogIndex: number | null;
    }>
  > {
    // Windows order by (block, log_index) — true chain order (ts ties across
    // blocks within a second). Positions are emitted only when the selected
    // swap actually HAS a price, so a null priceOpen/priceClose ships null
    // positions and can never claim a guard slot downstream.
    const { rows } = await this.exec.query<{
      pair: string;
      hour: number;
      volumeUsd: number;
      volumeNative: number;
      txCount: number;
      priceOpen: number | null;
      priceClose: number | null;
      openBlock: number | null;
      openLogIndex: number | null;
      closeBlock: number | null;
      closeLogIndex: number | null;
    }>(
      `WITH pts AS (
         SELECT pair, (ts - ts % 3600) AS hour,
                COALESCE(amount_usd,0) AS vusd, COALESCE(amount_native,0) AS vnat, price,
                block, log_index,
                ROW_NUMBER() OVER (PARTITION BY pair, (ts - ts % 3600) ORDER BY block ASC, log_index ASC) AS rn_first,
                ROW_NUMBER() OVER (PARTITION BY pair, (ts - ts % 3600) ORDER BY block DESC, log_index DESC) AS rn_last
         FROM swaps WHERE ts BETWEEN $1 AND $2
       )
       SELECT pair, hour, SUM(vusd) AS "volumeUsd", SUM(vnat) AS "volumeNative", COUNT(*) AS "txCount",
              MAX(CASE WHEN rn_first = 1 THEN price END) AS "priceOpen",
              MAX(CASE WHEN rn_last = 1 THEN price END) AS "priceClose",
              MAX(CASE WHEN rn_first = 1 AND price IS NOT NULL THEN block END) AS "openBlock",
              MAX(CASE WHEN rn_first = 1 AND price IS NOT NULL THEN log_index END) AS "openLogIndex",
              MAX(CASE WHEN rn_last = 1 AND price IS NOT NULL THEN block END) AS "closeBlock",
              MAX(CASE WHEN rn_last = 1 AND price IS NOT NULL THEN log_index END) AS "closeLogIndex"
       FROM pts GROUP BY pair, hour ORDER BY pair ASC, hour ASC`,
      [from, to],
    );
    return rows;
  }
}

class PgCandleRepository {
  constructor(
    private readonly exec: PgExecutor,
    private readonly batch: Batch,
  ) {}

  /**
   * One multi-row INSERT..ON CONFLICT per flush — this replaced a per-swap
   * per-interval `touch` that cost 6 autocommit round trips per swap. The
   * caller (CandleRollupService) guarantees rows are unique by
   * (pair, interval_sec, time); a statement whose conflict target is hit twice
   * would be rejected outright.
   *
   * open/close settle by CHAIN POSITION, not write order: batches legitimately
   * arrive out of chain order across flushes (GapReplayer drains skipped ranges
   * after the live tail passed them; the history backfill walks backward), so
   * `open` is taken only when the delta's open position is chain-EARLIER than
   * the row's recorded (open_block, open_log_index), and `close` only when
   * chain-LATER than (close_block, close_log_index). A NULL recorded position
   * means "unknown" (row predates the guards or was rebuilt without positions)
   * and is claimed by the first position-carrying write. The guard columns move
   * with the value they guard, always in the same statement.
   */
  async touchMany(deltas: CandleBucketDelta[]): Promise<void> {
    if (deltas.length === 0) return;
    const openEarlier = `(candles.open_block IS NULL
             OR EXCLUDED.open_block < candles.open_block
             OR (EXCLUDED.open_block = candles.open_block
                 AND EXCLUDED.open_log_index < candles.open_log_index))`;
    const closeLater = `(candles.close_block IS NULL
             OR EXCLUDED.close_block > candles.close_block
             OR (EXCLUDED.close_block = candles.close_block
                 AND EXCLUDED.close_log_index > candles.close_log_index))`;
    await this.batch((exec) =>
      bulkInsert(
        exec,
        "candles",
        [
          "pair",
          "interval_sec",
          "time",
          "open",
          "high",
          "low",
          "close",
          "volume",
          "open_block",
          "open_log_index",
          "close_block",
          "close_log_index",
        ],
        deltas.map((d) => [
          d.pair.toLowerCase(),
          d.intervalSec,
          d.time,
          d.open,
          d.high,
          d.low,
          d.close,
          d.volume,
          d.openBlock,
          d.openLogIndex,
          d.closeBlock,
          d.closeLogIndex,
        ]),
        `ON CONFLICT (pair, interval_sec, time) DO UPDATE SET
           open = CASE WHEN ${openEarlier} THEN EXCLUDED.open ELSE candles.open END,
           open_block = CASE WHEN ${openEarlier} THEN EXCLUDED.open_block ELSE candles.open_block END,
           open_log_index = CASE WHEN ${openEarlier} THEN EXCLUDED.open_log_index ELSE candles.open_log_index END,
           high = GREATEST(candles.high, EXCLUDED.high),
           low = LEAST(candles.low, EXCLUDED.low),
           close = CASE WHEN ${closeLater} THEN EXCLUDED.close ELSE candles.close END,
           close_block = CASE WHEN ${closeLater} THEN EXCLUDED.close_block ELSE candles.close_block END,
           close_log_index = CASE WHEN ${closeLater} THEN EXCLUDED.close_log_index ELSE candles.close_log_index END,
           volume = candles.volume + EXCLUDED.volume`,
      ),
    );
  }
  async list(pair: string, intervalSec: number, from: number, to: number): Promise<Candle[]> {
    const { rows } = await this.exec.query<Candle>(
      `SELECT time, open, high, low, close, volume FROM candles
       WHERE pair=$1 AND interval_sec=$2 AND time BETWEEN $3 AND $4 ORDER BY time ASC`,
      [pair.toLowerCase(), intervalSec, from, to],
    );
    return rows;
  }
  async listRecent(pair: string, intervalSec: number, limit: number): Promise<Candle[]> {
    // DESC + LIMIT walks the (pair, interval_sec, time DESC) index from the
    // newest bucket; reversed in JS so callers still get ascending series.
    const { rows } = await this.exec.query<Candle>(
      `SELECT time, open, high, low, close, volume FROM candles
       WHERE pair=$1 AND interval_sec=$2 ORDER BY time DESC LIMIT $3`,
      [pair.toLowerCase(), intervalSec, limit],
    );
    return rows.reverse();
  }
  async upsertMany(
    rows: Array<Candle & { pair: string; intervalSec: number } & CandleSeedPositions>,
  ): Promise<void> {
    if (rows.length === 0) return;
    // A single INSERT with duplicate PKs can't ON CONFLICT twice, so dedupe by
    // PK first — last row wins, matching what the old row-by-row loop left
    // behind. Backfiller rows are already bucketed, so this is nearly a no-op.
    const byKey = new Map<string, (typeof rows)[number]>();
    for (const r of rows) byKey.set(`${r.pair.toLowerCase()}|${r.intervalSec}|${r.time}`, r);
    await this.batch((exec) =>
      bulkInsert(
        exec,
        "candles",
        [
          "pair",
          "interval_sec",
          "time",
          "open",
          "high",
          "low",
          "close",
          "volume",
          "open_block",
          "open_log_index",
          "close_block",
          "close_log_index",
        ],
        [...byKey.values()].map((r) => [
          r.pair.toLowerCase(),
          r.intervalSec,
          r.time,
          r.open,
          r.high,
          r.low,
          r.close,
          r.volume ?? 0,
          r.openBlock ?? null,
          r.openLogIndex ?? null,
          r.closeBlock ?? null,
          r.closeLogIndex ?? null,
        ]),
        // Authoritative rebuild: the guard columns are REPLACED along with the
        // OHLC they describe (stale guards on rebuilt values would deadlock the
        // out-of-order rule). Rows without positions reset the guards to NULL =
        // unknown; the first position-carrying touch claims them.
        `ON CONFLICT (pair, interval_sec, time) DO UPDATE SET
           open = EXCLUDED.open, high = EXCLUDED.high, low = EXCLUDED.low,
           close = EXCLUDED.close, volume = EXCLUDED.volume,
           open_block = EXCLUDED.open_block, open_log_index = EXCLUDED.open_log_index,
           close_block = EXCLUDED.close_block, close_log_index = EXCLUDED.close_log_index`,
      ),
    );
  }
  async pruneOlderThan(cutoffTs: number, intervals?: readonly number[]): Promise<number> {
    if (intervals && intervals.length > 0) {
      const res = await this.exec.query(
        `DELETE FROM candles WHERE time < $1 AND interval_sec = ANY($2)`,
        [cutoffTs, intervals],
      );
      return res.rowCount ?? 0;
    }
    const res = await this.exec.query(`DELETE FROM candles WHERE time < $1`, [cutoffTs]);
    return res.rowCount ?? 0;
  }
  async pruneOlderThanChunk(
    cutoffTs: number,
    limit: number,
    intervals?: readonly number[],
  ): Promise<number> {
    // Bounded prune (same ctid-loop pattern as swaps): the subquery seeks via
    // idx_candles_interval_time and the outer DELETE hits at most `limit` rows,
    // so a large backlog is drained across short transactions instead of one
    // unbounded full-scan DELETE holding locks for minutes.
    if (intervals && intervals.length > 0) {
      const res = await this.exec.query(
        `DELETE FROM candles WHERE ctid IN (
           SELECT ctid FROM candles WHERE time < $1 AND interval_sec = ANY($2) LIMIT $3
         )`,
        [cutoffTs, intervals, limit],
      );
      return res.rowCount ?? 0;
    }
    const res = await this.exec.query(
      `DELETE FROM candles WHERE ctid IN (
         SELECT ctid FROM candles WHERE time < $1 LIMIT $2
       )`,
      [cutoffTs, limit],
    );
    return res.rowCount ?? 0;
  }
  async count(): Promise<number> {
    // Estimated: exact COUNT(*) here is a full heap scan — see approxPgCount.
    return approxPgCount(this.exec, "candles", async () => {
      const { rows } = await this.exec.query<{ c: number }>(`SELECT COUNT(*) AS c FROM candles`);
      return rows[0]?.c ?? 0;
    });
  }
}

class PgPairHourlyRepository {
  constructor(
    private readonly exec: PgExecutor,
    private readonly batch: Batch,
  ) {}

  /**
   * One multi-row INSERT..ON CONFLICT per flush — replaced a per-swap `touch`
   * (one autocommit round trip and tx_count += 1 each). The caller
   * (VolumeRollupService) guarantees rows are unique by (pair, hour), and
   * tx_count advances by the delta's folded swap count instead of 1.
   *
   * price_open/price_close settle by CHAIN POSITION via the same guard columns
   * as the candles table (see PgCandleRepository.touchMany): earlier claims
   * open, later claims close, NULL recorded position = unknown/claimable. A
   * delta whose position is NULL (its batch held no priced swap) can claim
   * neither side, so an unpriced batch never clobbers a real price.
   */
  async touchMany(deltas: PairHourlyDelta[]): Promise<void> {
    if (deltas.length === 0) return;
    const openEarlier = `(EXCLUDED.open_block IS NOT NULL
             AND (pair_hourly.open_block IS NULL
             OR EXCLUDED.open_block < pair_hourly.open_block
             OR (EXCLUDED.open_block = pair_hourly.open_block
                 AND EXCLUDED.open_log_index < pair_hourly.open_log_index)))`;
    const closeLater = `(EXCLUDED.close_block IS NOT NULL
             AND (pair_hourly.close_block IS NULL
             OR EXCLUDED.close_block > pair_hourly.close_block
             OR (EXCLUDED.close_block = pair_hourly.close_block
                 AND EXCLUDED.close_log_index > pair_hourly.close_log_index)))`;
    await this.batch((exec) =>
      bulkInsert(
        exec,
        "pair_hourly",
        [
          "pair",
          "hour",
          "volume_usd",
          "volume_native",
          "tx_count",
          "price_open",
          "price_close",
          "open_block",
          "open_log_index",
          "close_block",
          "close_log_index",
        ],
        deltas.map((d) => [
          d.pair.toLowerCase(),
          d.hour,
          d.volumeUsd,
          d.volumeNative,
          d.txCount,
          // Null prices persist as 0, matching the old per-row touch — but with
          // NULL guard positions, so any priced write later reclaims the side.
          d.priceOpen ?? 0,
          d.priceClose ?? 0,
          d.openBlock,
          d.openLogIndex,
          d.closeBlock,
          d.closeLogIndex,
        ]),
        `ON CONFLICT (pair, hour) DO UPDATE SET
           volume_usd = pair_hourly.volume_usd + EXCLUDED.volume_usd,
           volume_native = pair_hourly.volume_native + EXCLUDED.volume_native,
           tx_count = LEAST(pair_hourly.tx_count + EXCLUDED.tx_count, 1000000000),
           price_open = CASE WHEN ${openEarlier} THEN EXCLUDED.price_open ELSE pair_hourly.price_open END,
           open_block = CASE WHEN ${openEarlier} THEN EXCLUDED.open_block ELSE pair_hourly.open_block END,
           open_log_index = CASE WHEN ${openEarlier} THEN EXCLUDED.open_log_index ELSE pair_hourly.open_log_index END,
           price_close = CASE WHEN ${closeLater} THEN EXCLUDED.price_close ELSE pair_hourly.price_close END,
           close_block = CASE WHEN ${closeLater} THEN EXCLUDED.close_block ELSE pair_hourly.close_block END,
           close_log_index = CASE WHEN ${closeLater} THEN EXCLUDED.close_log_index ELSE pair_hourly.close_log_index END`,
      ),
    );
  }
  async rolling24h(sinceTs: number): Promise<Map<string, PairWindowStats>> {
    return this.rolling24hFiltered(sinceTs, null);
  }

  async rolling24hForPairs(
    sinceTs: number,
    pairs: readonly string[],
  ): Promise<Map<string, PairWindowStats>> {
    if (pairs.length === 0) return new Map();
    return this.rolling24hFiltered(
      sinceTs,
      pairs.map((p) => p.toLowerCase()),
    );
  }

  private async rolling24hFiltered(
    sinceTs: number,
    pairs: string[] | null,
  ): Promise<Map<string, PairWindowStats>> {
    const sinceHour = sinceTs - (sinceTs % 3600);
    const pairFilter = pairs ? ` AND pair = ANY($2)` : "";
    const params: unknown[] = pairs ? [sinceHour, pairs] : [sinceHour];
    // Ordered aggregates pick each pair's first open / last close in SQL. The
    // previous shape shipped EVERY pair_hourly row in the window (24h × every
    // pair) to JS just to fold first/last prices — one row per pair instead.
    const { rows } = await this.exec.query<{
      pair: string;
      volumeUsd: number;
      volumeNative: number;
      txCount: number;
      priceOpen: number | null;
      priceClose: number | null;
    }>(
      `SELECT pair, SUM(volume_usd) AS "volumeUsd", SUM(volume_native) AS "volumeNative",
              SUM(tx_count) AS "txCount",
              (ARRAY_AGG(price_open ORDER BY hour ASC))[1] AS "priceOpen",
              (ARRAY_AGG(price_close ORDER BY hour DESC))[1] AS "priceClose"
       FROM pair_hourly WHERE hour >= $1${pairFilter} GROUP BY pair`,
      params,
    );
    const out = new Map<string, PairWindowStats>();
    for (const row of rows) {
      const tx = Number(row.txCount);
      out.set(row.pair, {
        pair: row.pair,
        volumeUsd: Number(row.volumeUsd) || 0,
        volumeNative: Number(row.volumeNative) || 0,
        // Guard against corrupted/overflowed aggregates (seen as 1e17+ "txns").
        txCount: Number.isFinite(tx) && tx >= 0 && tx < 1e9 ? Math.floor(tx) : 0,
        priceOpen: row.priceOpen ?? null,
        priceClose: row.priceClose ?? null,
      });
    }
    return out;
  }
  async upsertMany(
    rows: Array<
      {
        pair: string;
        hour: number;
        volumeUsd: number;
        volumeNative: number;
        txCount: number;
        priceOpen: number | null;
        priceClose: number | null;
      } & CandleSeedPositions
    >,
  ): Promise<void> {
    if (rows.length === 0) return;
    // Dedupe by PK (last row wins, matching the old row-by-row loop) so the
    // multi-row ON CONFLICT never sees the same (pair, hour) twice.
    const byKey = new Map<string, (typeof rows)[number]>();
    for (const r of rows) byKey.set(`${r.pair.toLowerCase()}|${r.hour}`, r);
    await this.batch((exec) =>
      bulkInsert(
        exec,
        "pair_hourly",
        [
          "pair",
          "hour",
          "volume_usd",
          "volume_native",
          "tx_count",
          "price_open",
          "price_close",
          "open_block",
          "open_log_index",
          "close_block",
          "close_log_index",
        ],
        [...byKey.values()].map((r) => {
          const tx = Number(r.txCount);
          const txCount = Number.isFinite(tx) && tx >= 0 && tx < 1e9 ? Math.floor(tx) : 0;
          return [
            r.pair.toLowerCase(),
            r.hour,
            r.volumeUsd,
            r.volumeNative,
            txCount,
            r.priceOpen,
            r.priceClose,
            r.openBlock ?? null,
            r.openLogIndex ?? null,
            r.closeBlock ?? null,
            r.closeLogIndex ?? null,
          ];
        }),
        // Authoritative rebuild — guards are replaced with the values they
        // describe (see PgCandleRepository.upsertMany).
        `ON CONFLICT (pair, hour) DO UPDATE SET
           volume_usd = EXCLUDED.volume_usd, volume_native = EXCLUDED.volume_native,
           tx_count = EXCLUDED.tx_count, price_open = EXCLUDED.price_open,
           price_close = EXCLUDED.price_close,
           open_block = EXCLUDED.open_block, open_log_index = EXCLUDED.open_log_index,
           close_block = EXCLUDED.close_block, close_log_index = EXCLUDED.close_log_index`,
      ),
    );
  }

  /** Fresh-DB guard already ran this process (see {@link ensurePairStats24h}). */
  private ensured = false;

  // Only called inside replaceMaterialized24h's transaction: schema-dex.sql
  // creates the table on startup, but the writer can race a fresh DB whose
  // schema apply hasn't finished — the read path must NOT pay this DDL per
  // call, and (via the `ensured` flag) neither does any refresh after the
  // first successful one: steady state is pure DML.
  private async ensurePairStats24h(exec: PgExecutor): Promise<void> {
    await exec.query(`
      CREATE TABLE IF NOT EXISTS pair_stats_24h (
        pair           TEXT PRIMARY KEY,
        volume_usd     DOUBLE PRECISION NOT NULL DEFAULT 0,
        volume_native  DOUBLE PRECISION NOT NULL DEFAULT 0,
        tx_count       BIGINT NOT NULL DEFAULT 0,
        price_open     DOUBLE PRECISION,
        price_close    DOUBLE PRECISION,
        updated_at     BIGINT NOT NULL DEFAULT 0
      )
    `);
  }

  /**
   * In-place snapshot refresh: upsert the fresh stats, then delete the pairs
   * that left the fresh set — one transaction, same shape as
   * PgTokenListingRepository.replaceAll (audit finding #9). The old
   * DELETE-all + reinsert turned over every row on every ~30s refresh
   * (2 dead tuples per pair per cycle for a mostly-unchanged snapshot); the
   * upsert touches survivors in place and the key-set diff deletes only real
   * departures. Readers on READ COMMITTED see the old snapshot until COMMIT —
   * never a half-refreshed mix.
   */
  async replaceMaterialized24h(stats: Iterable<PairWindowStats>): Promise<void> {
    // Dedupe by lowercased PK (last row wins): one INSERT may not touch the
    // same conflict row twice, and chunking must not split duplicates apart.
    const byPair = new Map<string, PairWindowStats>();
    for (const s of stats) byPair.set(s.pair.toLowerCase(), s);
    const now = Math.floor(Date.now() / 1000);
    await this.batch(async (exec) => {
      if (!this.ensured) await this.ensurePairStats24h(exec);
      if (byPair.size === 0) {
        await exec.query(`DELETE FROM pair_stats_24h`);
        return;
      }
      // The IS DISTINCT FROM guard on the DO UPDATE (updated_at deliberately
      // excluded, same rationale as replaceAll's) makes an unchanged snapshot
      // row a true no-op instead of a dead tuple: without it this table turned
      // over all ~7.8k rows every 30s (measured: 5.5M row updates on 7,799
      // live rows, autovacuum ~every minute) purely to restamp updated_at.
      await bulkInsert(
        exec,
        "pair_stats_24h",
        [
          "pair",
          "volume_usd",
          "volume_native",
          "tx_count",
          "price_open",
          "price_close",
          "updated_at",
        ],
        [...byPair.entries()].map(([pair, s]) => {
          const tx = Number(s.txCount);
          return [
            pair,
            s.volumeUsd,
            s.volumeNative,
            Number.isFinite(tx) && tx >= 0 && tx < 1e9 ? Math.floor(tx) : 0,
            s.priceOpen,
            s.priceClose,
            now,
          ];
        }),
        `ON CONFLICT (pair) DO UPDATE SET
           volume_usd = EXCLUDED.volume_usd,
           volume_native = EXCLUDED.volume_native,
           tx_count = EXCLUDED.tx_count,
           price_open = EXCLUDED.price_open,
           price_close = EXCLUDED.price_close,
           updated_at = EXCLUDED.updated_at
         WHERE ROW(pair_stats_24h.volume_usd, pair_stats_24h.volume_native,
                   pair_stats_24h.tx_count, pair_stats_24h.price_open,
                   pair_stats_24h.price_close)
           IS DISTINCT FROM
               ROW(EXCLUDED.volume_usd, EXCLUDED.volume_native,
                   EXCLUDED.tx_count, EXCLUDED.price_open,
                   EXCLUDED.price_close)`,
      );
      await exec.query(`DELETE FROM pair_stats_24h WHERE NOT (pair = ANY($1))`, [
        [...byPair.keys()],
      ]);
    });
    // Only after COMMIT — a rolled-back ensure must retry on the next refresh.
    this.ensured = true;
  }

  async materialized24h(): Promise<Map<string, PairWindowStats>> {
    const { rows } = await this.exec.query<{
      pair: string;
      volumeUsd: number;
      volumeNative: number;
      txCount: number;
      priceOpen: number | null;
      priceClose: number | null;
    }>(
      `SELECT pair, volume_usd AS "volumeUsd", volume_native AS "volumeNative",
              tx_count AS "txCount", price_open AS "priceOpen", price_close AS "priceClose"
       FROM pair_stats_24h`,
    );
    const out = new Map<string, PairWindowStats>();
    for (const row of rows) {
      const tx = Number(row.txCount);
      out.set(row.pair, {
        pair: row.pair,
        volumeUsd: Number(row.volumeUsd) || 0,
        volumeNative: Number(row.volumeNative) || 0,
        txCount: Number.isFinite(tx) && tx >= 0 && tx < 1e9 ? Math.floor(tx) : 0,
        priceOpen: row.priceOpen,
        priceClose: row.priceClose,
      });
    }
    return out;
  }

  async pruneOlderThan(cutoffHour: number): Promise<number> {
    const res = await this.exec.query(`DELETE FROM pair_hourly WHERE hour < $1`, [cutoffHour]);
    return res.rowCount ?? 0;
  }
  async count(): Promise<number> {
    const { rows } = await this.exec.query<{ c: number }>(`SELECT COUNT(*) AS c FROM pair_hourly`);
    return rows[0]?.c ?? 0;
  }
}

/**
 * Every listing reader's column list, behind LISTING_RATE_CTE_PG. liquidityUsd
 * is computed at READ time (LISTING_LIQUIDITY_USD_PG: native × the rate the
 * last rebuild recorded, per row, in the reader's own snapshot), so an ETH/USD
 * move never rewrites the table.
 */
const PG_LISTING_COLUMNS = `address, primary_pool AS "primaryPool", volume_24h_usd AS "volume24hUsd",
       volume_24h_native AS "volume24hNative", txns_24h AS "txns24h",
       price_change_24h AS "priceChange24h", ${LISTING_LIQUIDITY_USD_PG} AS "liquidityUsd",
       liquidity_native AS "liquidityNative",
       pair_count AS "pairCount", last_ts AS "lastTs", updated_at AS "updatedAt"`;

class PgTokenListingRepository {
  /** Fresh-DB guard already ran this process (see {@link ensureTokenListings}). */
  private ensured = false;

  constructor(
    private readonly exec: PgExecutor,
    private readonly batch: Batch,
  ) {}

  // schema-dex.sql owns the table + its indexes; this exists only for a fresh
  // database whose boot-time schema apply hasn't landed when the first refresh
  // fires (same rationale as ensurePairStats24h). Runs at most once per
  // process — every steady-state refresh is pure DML. No ALTER here on
  // purpose: an existing table always went through the boot apply, which
  // adds liquidity_native, and an ALTER would take ACCESS EXCLUSIVE on the
  // screener's read table at every process start.
  private async ensureTokenListings(exec: PgExecutor): Promise<void> {
    await exec.query(`
      CREATE TABLE IF NOT EXISTS token_listings (
        address            TEXT PRIMARY KEY,
        primary_pool       TEXT NOT NULL,
        volume_24h_usd     DOUBLE PRECISION NOT NULL DEFAULT 0,
        volume_24h_native  DOUBLE PRECISION NOT NULL DEFAULT 0,
        txns_24h           BIGINT NOT NULL DEFAULT 0,
        price_change_24h   DOUBLE PRECISION,
        liquidity_usd      DOUBLE PRECISION,
        pair_count         BIGINT NOT NULL DEFAULT 0,
        last_ts            BIGINT NOT NULL DEFAULT 0,
        updated_at         BIGINT NOT NULL DEFAULT 0,
        liquidity_native   DOUBLE PRECISION
      )
    `);
    await exec.query(
      `CREATE INDEX IF NOT EXISTS idx_token_listings_volume ON token_listings(volume_24h_native DESC)`,
    );
    // The liquidity sort rides the native column (NULLS LAST, as the sort);
    // the liquidity_usd sort index is no longer created (and is dropped by
    // hand — schema-dex.sql has the why).
    await exec.query(
      `CREATE INDEX IF NOT EXISTS idx_token_listings_liquidity_native ON token_listings(liquidity_native DESC NULLS LAST)`,
    );
  }

  /**
   * In-place refresh: upsert every fresh row, then delete the rows whose key
   * left the fresh set — all in ONE transaction.
   *
   * This replaced a shadow-table DROP/CREATE/rename (+ 2× CREATE INDEX) per
   * 30s refresh: ~2,880 AccessExclusive DDL cycles a day on the exact table
   * the screener's hottest reads hit, each one a lock spike plus catalog and
   * index churn (steady-state destructive churn, audit finding #9). Reader
   * atomicity is unchanged: under READ COMMITTED a concurrent SELECT keeps
   * the pre-refresh snapshot until COMMIT, so the API sees the old rows or
   * the new rows, never a half-refreshed mix — the same guarantee the rename
   * gave, now without any DDL. The stale sweep ships the fresh key set as a
   * single array parameter, so it never approaches the tuple-insert
   * parameter limit that bulkInsert chunks under.
   */
  async replaceAll(rows: TokenListingRow[], ethUsd: number | null = null): Promise<void> {
    // Dedupe by lowercased PK (last row wins): one INSERT may not touch the
    // same conflict row twice, and chunking must not split duplicates apart.
    const byAddress = new Map<string, TokenListingRow>();
    for (const r of rows) byAddress.set(r.address.toLowerCase(), r);
    await this.batch(async (exec) => {
      if (!this.ensured) await this.ensureTokenListings(exec);
      // The rate the rows are valued at commits with them (the rebuild
      // statement's `rate` CTE), stamped with the now those rows carry, so a
      // reader converts liquidity_native at it for every row written here.
      const stampAt = listingsStampOf([...byAddress.values()]);
      if (ethUsd !== null && stampAt !== null) await exec.query(PG_LISTINGS_RATE_UPSERT, [ethUsd, stampAt]);
      if (byAddress.size === 0) {
        await exec.query(`DELETE FROM token_listings`);
        return;
      }
      // The IS DISTINCT FROM guard on the DO UPDATE compares every data
      // column but NOT updated_at, so a row whose data did not move since the
      // last refresh writes nothing at all. Without it the service's
      // per-cycle updatedAt=now stamp forced the update on all ~102k rows
      // every 30s (measured: 108.2M row updates on 101,793 live rows,
      // autovacuum ~every minute) — the largest steady-state write churn left
      // on this ~100-IOPS disk. Cost: updated_at now means "last change", not
      // "last refresh" — verified fine for both consumers (SnapshotWatcher
      // shows it as display-only snapshotAt and cools down on wall clock;
      // monitoring only counts rows). Row-wise IS DISTINCT FROM treats
      // NULL = NULL as equal, so null optional columns don't force a rewrite.
      // Liquidity compares in native units (listingChangeTuple), so an
      // ETH/USD-only move rewrites nothing. Unlike rebuild() there is no
      // NOT EXISTS pre-filter on this VALUES form, so conflicting rows are
      // still LOCKED (xmax, WAL) — acceptable on this rollback-only path.
      await bulkInsert(
        exec,
        "token_listings",
        [
          "address",
          "primary_pool",
          "volume_24h_usd",
          "volume_24h_native",
          "txns_24h",
          "price_change_24h",
          "liquidity_usd",
          "liquidity_native",
          "pair_count",
          "last_ts",
          "updated_at",
        ],
        [...byAddress.entries()].map(([address, r]) => [
          address,
          r.primaryPool.toLowerCase(),
          r.volume24hUsd,
          r.volume24hNative,
          r.txns24h,
          r.priceChange24h,
          r.liquidityUsd,
          r.liquidityNative,
          r.pairCount,
          r.lastTs,
          r.updatedAt,
        ]),
        `ON CONFLICT (address) DO UPDATE SET
           primary_pool = EXCLUDED.primary_pool,
           volume_24h_usd = EXCLUDED.volume_24h_usd,
           volume_24h_native = EXCLUDED.volume_24h_native,
           txns_24h = EXCLUDED.txns_24h,
           price_change_24h = EXCLUDED.price_change_24h,
           liquidity_usd = EXCLUDED.liquidity_usd,
           liquidity_native = EXCLUDED.liquidity_native,
           pair_count = EXCLUDED.pair_count,
           last_ts = EXCLUDED.last_ts,
           updated_at = EXCLUDED.updated_at
         WHERE ${listingChangeTuple("token_listings")}
           IS DISTINCT FROM ${listingChangeTuple("EXCLUDED")}`,
      );
      // Key-set diff: only rows that genuinely left the listing set die, so a
      // steady screener refresh deletes (near) nothing instead of everything.
      await exec.query(`DELETE FROM token_listings WHERE NOT (address = ANY($1))`, [
        [...byAddress.keys()],
      ]);
    });
    // Only after COMMIT — a rolled-back ensure must retry on the next refresh.
    this.ensured = true;
  }

  /**
   * Server-side rebuild (2026-09-30): the whole S6–S13 fold of
   * TokenListingService — candidates → listability → per-pair liquidity and
   * 24h stats → per-base aggregation → upsert with replaceAll's data-column
   * change guard → key-set sweep — as ONE statement on ONE client, so readers
   * keep the same old-or-new snapshot guarantee replaceAll documents and
   * nothing about the ~1M-pair candidate set ever crosses the wire.
   *
   * MUST run on the indexer role: SET LOCAL statement_timeout caps a wedged
   * refresh at 180 s (it rolls back and the last-good rows keep serving), and
   * the api role's 8 s per-connection timeout would kill it. work_mem is
   * raised for the transaction only: data-modifying CTEs force a serial
   * plan, and at the 24 MB default the 307k-row sort + 984k-row tokens hash
   * spilled ~65-144 MB of temp files per cycle on the I/O-bound SATA box; at
   * 128 MB it measured 0 temp bytes. Revisit only if durationMs climbs.
   *
   * Guard #2 lives INSIDE the statement (the sweep runs only when fresh rows
   * exist or the market is genuinely empty), so zero rows from a nonempty
   * market cannot touch the table even if a caller forgot to check.
   *
   * Since 2026-10-06 the same statement records the ETH/USD rate it valued
   * liquidity at (dex_meta listings:eth_usd) and stores liquidity in native
   * units, and unchanged rows are filtered out BEFORE ON CONFLICT (which
   * would lock them): an ETH/USD-only move now rewrites only the rows whose
   * 24h USD volume moves with it (tokens that traded) plus one meta row,
   * instead of every listing.
   */
  async rebuild(p: TokenListingRebuildParams): Promise<TokenListingRebuildResult> {
    const params = bindPgListingRebuild(p);
    const out = await this.batch(async (exec) => {
      if (!this.ensured) await this.ensureTokenListings(exec);
      await exec.query(`SET LOCAL statement_timeout = 180000`);
      await exec.query(`SET LOCAL work_mem = '128MB'`);
      const { rows } = await exec.query<{
        rows: number;
        had_candidates: boolean;
        changed: number;
        deleted: number;
      }>(LISTING_REBUILD_PG_WRITE, params);
      const r = rows[0];
      return {
        rows: Number(r?.rows ?? 0),
        hadCandidates: r?.had_candidates === true,
        changed: Number(r?.changed ?? 0),
        deleted: Number(r?.deleted ?? 0),
      };
    });
    // Only after COMMIT, as replaceAll does.
    this.ensured = true;
    return out;
  }

  /** SELECT-only twin of {@link rebuild} (parity tooling); pool executor, no writes. */
  async computeRows(p: TokenListingRebuildParams): Promise<TokenListingRow[]> {
    const { rows } = await this.exec.query<TokenListingRow>(
      LISTING_REBUILD_PG_SELECT,
      bindPgListingRebuild(p),
    );
    return rows;
  }

  async list(limit: number, sort: "volume" | "liquidity" | "recent" = "volume"): Promise<TokenListingRow[]> {
    // "liquidity" is LISTING_LIQUIDITY_ORDER: native, then stored USD, both
    // NULLS LAST, read in order through idx_token_listings_liquidity_native
    // (liquidity_native DESC NULLS LAST; liquidity_usd stays out of the index —
    // an incremental sort breaks the rare ties).
    const order =
      sort === "liquidity"
        ? LISTING_LIQUIDITY_ORDER
        : sort === "recent"
          ? "last_ts DESC"
          : "volume_24h_native DESC";
    const { rows } = await this.exec.query<TokenListingRow>(
      `${LISTING_RATE_CTE_PG}
       SELECT ${PG_LISTING_COLUMNS} FROM token_listings ORDER BY ${order} LIMIT $1`,
      [limit],
    );
    return rows;
  }
  async getMany(addresses: string[]): Promise<Map<string, TokenListingRow>> {
    const out = new Map<string, TokenListingRow>();
    if (addresses.length === 0) return out;
    const { rows } = await this.exec.query<TokenListingRow>(
      `${LISTING_RATE_CTE_PG}
       SELECT ${PG_LISTING_COLUMNS} FROM token_listings WHERE address = ANY($1)`,
      [addresses.map((a) => a.toLowerCase())],
    );
    for (const r of rows) out.set(r.address, r);
    return out;
  }
  async count(): Promise<number> {
    const { rows } = await this.exec.query<{ c: number }>(`SELECT COUNT(*) AS c FROM token_listings`);
    return rows[0]?.c ?? 0;
  }
}

class PgTraderStatsRepository {
  constructor(
    private readonly exec: PgExecutor,
    private readonly batch: Batch,
  ) {}

  async applyMany(
    deltas: Array<{
      pair: string;
      trader: string;
      buyVolumeUsd: number;
      sellVolumeUsd: number;
      buyCount: number;
      sellCount: number;
      netNative: number;
      ts: number;
    }>,
  ): Promise<void> {
    if (deltas.length === 0) return;
    // Pre-aggregate by (pair, trader) so one INSERT never touches a conflict row
    // twice (Postgres rejects that under ON CONFLICT DO UPDATE).
    const merged = new Map<
      string,
      {
        pair: string;
        trader: string;
        buyVolumeUsd: number;
        sellVolumeUsd: number;
        buyCount: number;
        sellCount: number;
        netNative: number;
        firstTs: number;
        lastTs: number;
      }
    >();
    for (const d of deltas) {
      const pair = d.pair.toLowerCase();
      const trader = d.trader.toLowerCase();
      const key = `${pair}|${trader}`;
      const cur = merged.get(key);
      if (cur) {
        cur.buyVolumeUsd += d.buyVolumeUsd;
        cur.sellVolumeUsd += d.sellVolumeUsd;
        cur.buyCount += d.buyCount;
        cur.sellCount += d.sellCount;
        cur.netNative += d.netNative;
        cur.firstTs = Math.min(cur.firstTs, d.ts);
        cur.lastTs = Math.max(cur.lastTs, d.ts);
      } else {
        merged.set(key, {
          pair,
          trader,
          buyVolumeUsd: d.buyVolumeUsd,
          sellVolumeUsd: d.sellVolumeUsd,
          buyCount: d.buyCount,
          sellCount: d.sellCount,
          netNative: d.netNative,
          firstTs: d.ts,
          lastTs: d.ts,
        });
      }
    }
    // The merge above made every (pair, trader) unique, so the whole batch is
    // legal as one multi-row statement instead of one round trip per row.
    await this.batch((exec) =>
      bulkInsert(
        exec,
        "pair_trader_stats",
        [
          "pair",
          "trader",
          "buy_volume_usd",
          "sell_volume_usd",
          "buy_count",
          "sell_count",
          "net_native",
          "first_ts",
          "last_ts",
        ],
        [...merged.values()].map((m) => [
          m.pair,
          m.trader,
          m.buyVolumeUsd,
          m.sellVolumeUsd,
          m.buyCount,
          m.sellCount,
          m.netNative,
          m.firstTs,
          m.lastTs,
        ]),
        `ON CONFLICT (pair, trader) DO UPDATE SET
           buy_volume_usd = pair_trader_stats.buy_volume_usd + EXCLUDED.buy_volume_usd,
           sell_volume_usd = pair_trader_stats.sell_volume_usd + EXCLUDED.sell_volume_usd,
           buy_count = pair_trader_stats.buy_count + EXCLUDED.buy_count,
           sell_count = pair_trader_stats.sell_count + EXCLUDED.sell_count,
           net_native = pair_trader_stats.net_native + EXCLUDED.net_native,
           first_ts = LEAST(pair_trader_stats.first_ts, EXCLUDED.first_ts),
           last_ts = GREATEST(pair_trader_stats.last_ts, EXCLUDED.last_ts)`,
      ),
    );
  }
  async topByPair(pair: string, limit: number, sort: "volume" | "net" = "volume"): Promise<TraderStatsRow[]> {
    const lim = Math.max(1, Math.min(limit, 500));
    const order = sort === "net" ? "net_native DESC" : "(buy_volume_usd + sell_volume_usd) DESC";
    const { rows } = await this.exec.query<{
      trader: string;
      buyVolumeUsd: number;
      sellVolumeUsd: number;
      buyCount: number;
      sellCount: number;
      netNative: number;
      firstTs: number;
      lastTs: number;
    }>(
      `SELECT trader, buy_volume_usd AS "buyVolumeUsd", sell_volume_usd AS "sellVolumeUsd",
              buy_count AS "buyCount", sell_count AS "sellCount", net_native AS "netNative",
              first_ts AS "firstTs", last_ts AS "lastTs"
       FROM pair_trader_stats WHERE pair=$1 ORDER BY ${order} LIMIT $2`,
      [pair.toLowerCase(), lim],
    );
    return rows;
  }
  async count(): Promise<number> {
    // Estimated: exact COUNT(*) here is a full heap scan — see approxPgCount.
    return approxPgCount(this.exec, "pair_trader_stats", async () => {
      const { rows } = await this.exec.query<{ c: number }>(`SELECT COUNT(*) AS c FROM pair_trader_stats`);
      return rows[0]?.c ?? 0;
    });
  }
}

interface TraderPnlDbRow {
  trader: string;
  token: string;
  bought_qty: number;
  bought_usd: number;
  sold_qty: number;
  sold_usd: number;
  position_qty: number;
  realized_pnl: number;
  trade_count: number;
  priced_trade_count: number;
  last_block: number;
  stale: boolean;
  first_ts: number;
  last_ts: number;
}
function toTraderPnl(r: TraderPnlDbRow): TraderPnlRow {
  return {
    trader: r.trader,
    token: r.token,
    boughtQty: Number(r.bought_qty),
    boughtUsd: Number(r.bought_usd),
    soldQty: Number(r.sold_qty),
    soldUsd: Number(r.sold_usd),
    positionQty: Number(r.position_qty),
    realizedPnl: Number(r.realized_pnl),
    tradeCount: Number(r.trade_count),
    pricedTradeCount: Number(r.priced_trade_count ?? 0),
    lastBlock: Number(r.last_block ?? 0),
    stale: Boolean(r.stale),
    firstTs: Number(r.first_ts),
    lastTs: Number(r.last_ts),
  };
}

/** Clamp-PnL accumulators — whole-row upserts only (order-sensitive state). */
class PgTraderPnlRepository {
  constructor(
    private readonly exec: PgExecutor,
    private readonly batch: Batch,
  ) {}

  async getMany(keys: Array<{ trader: string; token: string }>): Promise<TraderPnlRow[]> {
    if (keys.length === 0) return [];
    const { rows } = await this.exec.query<TraderPnlDbRow>(
      `SELECT t.* FROM trader_pnl t
       JOIN unnest($1::text[], $2::text[]) AS k(trader, token)
         ON t.trader = k.trader AND t.token = k.token`,
      [keys.map((k) => k.trader.toLowerCase()), keys.map((k) => k.token.toLowerCase())],
    );
    return rows.map(toTraderPnl);
  }

  async upsertMany(rowsIn: TraderPnlRow[]): Promise<void> {
    if (rowsIn.length === 0) return;
    // Postgres refuses a statement with more than 65535 bind parameters. At 14
    // columns that is 4681 rows, and a dense flush (one key per trader×token
    // touched in the window) can exceed it — the throw would roll back the
    // whole flush transaction, SwapIndexer would restore the batch, and the
    // retry would fail identically: ingestion wedged permanently, not degraded.
    const MAX_ROWS = 1_000;
    for (let i = 0; i < rowsIn.length; i += MAX_ROWS) {
      await this.upsertChunk(rowsIn.slice(i, i + MAX_ROWS));
    }
  }

  private async upsertChunk(rowsIn: TraderPnlRow[]): Promise<void> {
    const values: unknown[] = [];
    const tuples = rowsIn.map((r, i) => {
      values.push(
        r.trader.toLowerCase(), r.token.toLowerCase(), r.boughtQty, r.boughtUsd,
        r.soldQty, r.soldUsd, r.positionQty, r.realizedPnl, r.tradeCount,
        r.pricedTradeCount, r.lastBlock, r.stale, r.firstTs, r.lastTs,
      );
      const b = i * 14;
      return `($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6},$${b + 7},$${b + 8},$${b + 9},$${b + 10},$${b + 11},$${b + 12},$${b + 13},$${b + 14})`;
    });
    await this.exec.query(
      `INSERT INTO trader_pnl (trader, token, bought_qty, bought_usd, sold_qty, sold_usd, position_qty, realized_pnl, trade_count, priced_trade_count, last_block, stale, first_ts, last_ts)
       VALUES ${tuples.join(",")}
       ON CONFLICT (trader, token) DO UPDATE SET
         bought_qty = EXCLUDED.bought_qty, bought_usd = EXCLUDED.bought_usd,
         sold_qty = EXCLUDED.sold_qty, sold_usd = EXCLUDED.sold_usd,
         position_qty = EXCLUDED.position_qty, realized_pnl = EXCLUDED.realized_pnl,
         trade_count = EXCLUDED.trade_count,
         priced_trade_count = EXCLUDED.priced_trade_count,
         last_block = EXCLUDED.last_block,
         stale = EXCLUDED.stale,
         first_ts = EXCLUDED.first_ts,
         last_ts = EXCLUDED.last_ts`,
      values,
    );
  }

  async byTrader(trader: string, limit: number): Promise<TraderPnlRow[]> {
    const { rows } = await this.exec.query<TraderPnlDbRow>(
      `SELECT * FROM trader_pnl WHERE trader = $1
       ORDER BY ABS(realized_pnl) DESC, (bought_usd + sold_usd) DESC
       LIMIT $2`,
      [trader.toLowerCase(), Math.max(1, Math.min(500, limit))],
    );
    return rows.map(toTraderPnl);
  }
  async openPositionsByTrader(trader: string, limit: number): Promise<TraderPnlRow[]> {
    const { rows } = await this.exec.query<TraderPnlDbRow>(
      `SELECT * FROM trader_pnl WHERE trader = $1 AND position_qty > 0
       ORDER BY bought_usd DESC
       LIMIT $2`,
      [trader.toLowerCase(), Math.max(1, Math.min(500, limit))],
    );
    return rows.map(toTraderPnl);
  }

  async totalsByTrader(trader: string): Promise<{
    realizedPnl: number;
    volumeUsd: number;
    tradeCount: number;
    pricedTradeCount: number;
    tokenCount: number;
    winTokens: number;
    lossTokens: number;
    firstTs: number;
    lastTs: number;
  }> {
    // PK is (trader, token), so this rides the primary key prefix.
    const { rows } = await this.exec.query<{
      realized_pnl: string; volume_usd: string; trade_count: string;
      priced_trade_count: string; token_count: string;
      win_tokens: string; loss_tokens: string; first_ts: string; last_ts: string;
    }>(
      `SELECT COALESCE(SUM(realized_pnl),0)::text        AS realized_pnl,
              COALESCE(SUM(bought_usd + sold_usd),0)::text AS volume_usd,
              COALESCE(SUM(trade_count),0)::text          AS trade_count,
              COALESCE(SUM(priced_trade_count),0)::text   AS priced_trade_count,
              COUNT(*)::text                              AS token_count,
              COUNT(*) FILTER (WHERE realized_pnl > 0)::text AS win_tokens,
              COUNT(*) FILTER (WHERE realized_pnl < 0)::text AS loss_tokens,
              COALESCE(MIN(first_ts),0)::text             AS first_ts,
              COALESCE(MAX(last_ts),0)::text              AS last_ts
         FROM trader_pnl WHERE trader = $1`,
      [trader.toLowerCase()],
    );
    const r = rows[0];
    return {
      realizedPnl: Number(r?.realized_pnl ?? 0),
      volumeUsd: Number(r?.volume_usd ?? 0),
      tradeCount: Number(r?.trade_count ?? 0),
      pricedTradeCount: Number(r?.priced_trade_count ?? 0),
      tokenCount: Number(r?.token_count ?? 0),
      winTokens: Number(r?.win_tokens ?? 0),
      lossTokens: Number(r?.loss_tokens ?? 0),
      firstTs: Number(r?.first_ts ?? 0),
      lastTs: Number(r?.last_ts ?? 0),
    };
  }

  async refreshLeaderboard(opts: {
    minTrades: number;
    minVolumeUsd: number;
    computedTs: number;
  }): Promise<number> {
    // One statement, plus the freshness stamp, in one transaction: readers
    // see the old board until this commits, never a half-refreshed one.
    // Floors keep the board honest and the table small.
    //
    // The delete MUST be scoped to traders that fell out of eligibility, and
    // the insert MUST upsert. Data-modifying CTEs all run against the same
    // snapshot and cannot see each other's effects, so a blanket
    // `DELETE FROM trader_leaderboard` beside a plain INSERT of the same
    // traders raises duplicate key on every refresh after the first — the
    // board computes once and then freezes silently forever. Verified against
    // Postgres directly; pinned in PgDexRepositories.test.ts.
    //
    // Only rows whose figures moved are written. Stamping computed_ts on
    // every row rewrote the whole board every 10 minutes whether or not a
    // number changed (measured: 838M UPDATEs in 16 days on ~277k rows, almost
    // none HOT — ~10% of all row writes on this disk-bound box). Two guards,
    // both over every data column and NEVER computed_ts, or the stamp alone
    // forces the write they exist to prevent:
    //   - the NOT EXISTS in `ins` keeps an unchanged trader out of the INSERT
    //     entirely. A DO UPDATE ... WHERE alone is not enough: Postgres locks
    //     every conflicting row before it tests the condition, and that lock
    //     still dirties the page and logs WAL for all ~277k rows;
    //   - the DO UPDATE WHERE re-tests against the row as locked, so a
    //     concurrent writer's identical result is not rewritten either.
    // Float sums compare exactly. In practice an untouched trader re-sums to
    // the same bits (a writing statement never runs in parallel, and the scan
    // order is stable); a stray last-bit difference costs one rewrite, never
    // a missed change. A row's computed_ts therefore means "this row last
    // changed"; board freshness is the separate dex_meta stamp below.
    //
    // SET LOCAL work_mem: the GROUP BY over all of trader_pnl spilled ~1.3GB
    // of temp files to the SATA disk on every 10-minute refresh (1,228GB of
    // the database's lifetime 1,360GB temp spill — 2026-08-31 audit). LOCAL
    // scopes it to this transaction; the pooled connection reverts on commit.
    const rows = await this.batch(async (exec) => {
      await exec.query(`SET LOCAL work_mem = '512MB'`);
      const { rows } = await exec.query<{ n: string }>(
        `WITH agg AS (
         SELECT trader,
                SUM(realized_pnl)           AS realized_pnl,
                SUM(bought_usd + sold_usd)  AS volume_usd,
                SUM(trade_count)            AS trade_count,
                SUM(priced_trade_count)     AS priced_trade_count,
                COUNT(*)                    AS token_count,
                MIN(first_ts)               AS first_ts,
                COUNT(*) FILTER (WHERE realized_pnl > 0) AS win_tokens,
                COUNT(*) FILTER (WHERE realized_pnl < 0) AS loss_tokens,
                MAX(last_ts)                AS last_ts
         FROM trader_pnl
         GROUP BY trader
         HAVING SUM(trade_count) >= $1 AND SUM(bought_usd + sold_usd) >= $2
       ), del AS (
         DELETE FROM trader_leaderboard b
         WHERE NOT EXISTS (SELECT 1 FROM agg a WHERE a.trader = b.trader)
       ), ins AS (
         INSERT INTO trader_leaderboard
           (trader, realized_pnl, volume_usd, trade_count, priced_trade_count, token_count, win_tokens, loss_tokens, first_ts, last_ts, computed_ts)
         SELECT a.trader, a.realized_pnl, a.volume_usd, a.trade_count, a.priced_trade_count, a.token_count, a.win_tokens, a.loss_tokens, a.first_ts, a.last_ts, $3
         FROM agg a
         WHERE NOT EXISTS (
           SELECT 1 FROM trader_leaderboard b
            WHERE b.trader = a.trader
              AND ROW(b.realized_pnl, b.volume_usd, b.trade_count, b.priced_trade_count,
                      b.token_count, b.win_tokens, b.loss_tokens, b.first_ts, b.last_ts)
                  IS NOT DISTINCT FROM
                  ROW(a.realized_pnl, a.volume_usd, a.trade_count, a.priced_trade_count,
                      a.token_count, a.win_tokens, a.loss_tokens, a.first_ts, a.last_ts)
         )
         ON CONFLICT (trader) DO UPDATE SET
           realized_pnl = EXCLUDED.realized_pnl,
           volume_usd = EXCLUDED.volume_usd,
           trade_count = EXCLUDED.trade_count,
           priced_trade_count = EXCLUDED.priced_trade_count,
           token_count = EXCLUDED.token_count,
           win_tokens = EXCLUDED.win_tokens,
           loss_tokens = EXCLUDED.loss_tokens,
           first_ts = EXCLUDED.first_ts,
           last_ts = EXCLUDED.last_ts,
           computed_ts = EXCLUDED.computed_ts
         WHERE ROW(trader_leaderboard.realized_pnl, trader_leaderboard.volume_usd,
                   trader_leaderboard.trade_count, trader_leaderboard.priced_trade_count,
                   trader_leaderboard.token_count, trader_leaderboard.win_tokens,
                   trader_leaderboard.loss_tokens, trader_leaderboard.first_ts,
                   trader_leaderboard.last_ts)
           IS DISTINCT FROM
               ROW(EXCLUDED.realized_pnl, EXCLUDED.volume_usd,
                   EXCLUDED.trade_count, EXCLUDED.priced_trade_count,
                   EXCLUDED.token_count, EXCLUDED.win_tokens,
                   EXCLUDED.loss_tokens, EXCLUDED.first_ts,
                   EXCLUDED.last_ts)
         RETURNING 1
       )
       SELECT count(*)::text AS n FROM ins`,
        [opts.minTrades, opts.minVolumeUsd, opts.computedTs],
      );
      // Board freshness, committed with the rows it describes (a rolled-back
      // refresh must not claim to have run). Always Postgres dex_meta, never
      // the DEX_META_BACKEND rollback store: the stamp has to share this
      // transaction, and the board itself only lives here.
      await new PgDexMetaRepository(exec).setNumber(
        META_TRADER_LEADERBOARD_COMPUTED_TS,
        opts.computedTs,
      );
      return rows;
    });
    // RETURNING covers only rows the upsert actually wrote, so this is the
    // rows inserted or changed — ~0 on a steady board — not the board size.
    return Number(rows[0]?.n ?? 0);
  }

  async leaderboard(limit: number, includeAutomated = false): Promise<TraderLeaderboardRow[]> {
    // Filter in SQL, not after the fetch: hiding rows client-side would make
    // "top 50" mean "top 50 minus however many bots happened to be in it".
    const { rows } = await this.exec.query<{
      trader: string; realized_pnl: number; volume_usd: number; trade_count: number;
      priced_trade_count: number; token_count: number; win_tokens: number;
      loss_tokens: number; last_ts: number; computed_ts: number;
      automated_reason: string | null;
    }>(
      `SELECT *, ${AUTOMATED_REASON_SQL} AS automated_reason
         FROM trader_leaderboard
        WHERE $2::boolean OR (${AUTOMATED_REASON_SQL}) IS NULL
        ORDER BY realized_pnl DESC
        LIMIT $1`,
      [Math.max(1, Math.min(200, limit)), includeAutomated],
    );
    return rows.map((r) => ({
      trader: r.trader,
      realizedPnl: Number(r.realized_pnl),
      volumeUsd: Number(r.volume_usd),
      tradeCount: Number(r.trade_count),
      pricedTradeCount: Number(r.priced_trade_count ?? 0),
      tokenCount: Number(r.token_count),
      winTokens: Number(r.win_tokens),
      lossTokens: Number(r.loss_tokens),
      lastTs: Number(r.last_ts),
      computedTs: Number(r.computed_ts),
      automatedReason: (r.automated_reason) ?? null,
    }));
  }

  async countAutomated(): Promise<number> {
    const { rows } = await this.exec.query<{ c: string }>(
      `SELECT count(*)::text AS c FROM trader_leaderboard
        WHERE (${AUTOMATED_REASON_SQL}) IS NOT NULL`,
    );
    return Number(rows[0]?.c ?? 0);
  }

  async clearLeaderboard(): Promise<void> {
    // The freshness stamp goes with the rows: a withheld board must read as
    // never computed (null), as MAX over the emptied table always did, not as
    // "refreshed N ago" over nothing.
    await this.batch(async (exec) => {
      await exec.query(`DELETE FROM trader_leaderboard`);
      await exec.query(`DELETE FROM dex_meta WHERE key = $1`, [
        META_TRADER_LEADERBOARD_COMPUTED_TS,
      ]);
    });
  }

  async leaderboardComputedTs(): Promise<number | null> {
    // The board-level stamp refreshLeaderboard commits with the rows. A row's
    // computed_ts only moves when the row changes, so MAX(computed_ts) alone
    // would freeze on a steady board. Fast path: a stamp younger than
    // LEADERBOARD_STAMP_TRUST_SEC is the answer, in one key lookup.
    const stamped = await new PgDexMetaRepository(this.exec).getNumber(
      META_TRADER_LEADERBOARD_COMPUTED_TS,
    );
    if (stamped !== undefined && Date.now() / 1000 - stamped < LEADERBOARD_STAMP_TRUST_SEC) {
      return stamped;
    }
    // No stamp (a board written before it existed — first boot after that
    // deploy, every row still carrying the last full rewrite's time) or an
    // old one (a pre-stamp build may be the writer): the rows decide. An
    // empty board reads as no board, as MAX over it always did — a withheld
    // board must say so even when a pre-stamp build's clear left the stamp
    // behind. Otherwise the newer of the two times is the board's freshness.
    const { rows } = await this.exec.query<{ c: string | null }>(
      `SELECT MAX(computed_ts)::text AS c FROM trader_leaderboard`,
    );
    const c = rows[0]?.c;
    if (c == null) return null;
    const newestRow = Number(c);
    return stamped !== undefined && stamped > newestRow ? stamped : newestRow;
  }

  async count(): Promise<number> {
    // Estimated: exact COUNT(*) here is a full heap scan — see approxPgCount.
    return approxPgCount(this.exec, "trader_pnl", async () => {
      const { rows } = await this.exec.query<{ c: string }>(
        `SELECT count(*)::text AS c FROM trader_pnl`,
      );
      return Number(rows[0]?.c ?? 0);
    });
  }
}

class PgSwapArchiveRepository {
  constructor(
    private readonly exec: PgExecutor,
    private readonly batch: Batch,
  ) {}

  async insertMany(rows: ArchivedSwap[]): Promise<ArchivedSwapKey[]> {
    if (rows.length === 0) return [];
    // RETURNING under DO NOTHING yields only genuinely-inserted keys — the
    // same new-row report the swaps insert makes. SwapArchiveBackfiller feeds
    // the additive trader rollup ONLY these, so re-archiving rows that already
    // exist (every boot re-walks the hot window) cannot inflate it.
    const inserted = await this.batch((exec) =>
      bulkInsert(
        exec,
        "swap_archive",
        [
          "tx_hash",
          "log_index",
          "pair",
          "trader",
          "side",
          "amount_usd",
          "amount_native",
          "price_usd",
          "ts",
          "block",
        ],
        rows.map((r) => [
          r.txHash,
          r.logIndex,
          r.pair.toLowerCase(),
          r.trader.toLowerCase(),
          r.side,
          r.amountUsd,
          r.amountNative,
          r.priceUsd,
          r.ts,
          r.block,
        ]),
        "ON CONFLICT (tx_hash, log_index) DO NOTHING",
        ["tx_hash", "log_index"],
      ),
    );
    return (inserted as Array<{ tx_hash: string; log_index: number }>).map((r) => ({
      txHash: r.tx_hash,
      logIndex: Number(r.log_index),
    }));
  }
  /** `params` must end with the LIMIT value; `where` uses the earlier placeholders. */
  private async query(where: string, params: unknown[]): Promise<ArchivedSwap[]> {
    const { rows } = await this.exec.query<{
      tx_hash: string;
      log_index: number;
      pair: string;
      trader: string;
      side: string;
      amount_usd: number | null;
      amount_native: number | null;
      price_usd: number | null;
      ts: number;
      block: number;
    }>(
      `SELECT tx_hash, log_index, pair, trader, side, amount_usd, amount_native, price_usd, ts, block
       FROM swap_archive WHERE ${where} ORDER BY ts DESC, log_index DESC LIMIT $${params.length}`,
      [...params],
    );
    return rows.map((r) => ({
      txHash: r.tx_hash,
      logIndex: r.log_index,
      pair: r.pair,
      trader: r.trader,
      side: r.side,
      amountUsd: r.amount_usd,
      amountNative: r.amount_native,
      priceUsd: r.price_usd,
      ts: r.ts,
      block: r.block,
    }));
  }
  async byTrader(trader: string, limit: number, beforeTs?: number): Promise<ArchivedSwap[]> {
    const lim = Math.max(1, Math.min(limit, 1000));
    const t = trader.toLowerCase();
    return beforeTs != null
      ? this.query(`trader=$1 AND ts < $2`, [t, beforeTs, lim])
      : this.query(`trader=$1`, [t, lim]);
  }
  async byPair(pair: string, limit: number, beforeTs?: number): Promise<ArchivedSwap[]> {
    const lim = Math.max(1, Math.min(limit, 1000));
    const p = pair.toLowerCase();
    return beforeTs != null
      ? this.query(`pair=$1 AND ts < $2`, [p, beforeTs, lim])
      : this.query(`pair=$1`, [p, lim]);
  }
  async keysInBlockRange(
    fromBlock: number,
    toBlock: number,
    filter?: { readonly pairs: readonly string[]; readonly fromTs: number; readonly toTs: number },
  ): Promise<string[]> {
    let rows: Array<{ block: string | number; log_index: number }>;
    if (filter) {
      if (filter.pairs.length === 0) return [];
      ({ rows } = await this.exec.query<{ block: string | number; log_index: number }>(
        `SELECT block, log_index FROM swap_archive
         WHERE pair = ANY($3::text[]) AND ts >= $4 AND ts <= $5 AND block >= $1 AND block <= $2`,
        [fromBlock, toBlock, filter.pairs.map((p) => p.toLowerCase()), filter.fromTs, filter.toTs],
      ));
    } else {
      ({ rows } = await this.exec.query<{ block: string | number; log_index: number }>(
        `SELECT block, log_index FROM swap_archive WHERE block >= $1 AND block <= $2`,
        [fromBlock, toBlock],
      ));
    }
    return rows.map((r) => `${Number(r.block)}-${Number(r.log_index)}`);
  }
  async byTraderOnPairs(trader: string, pairs: string[], limit: number): Promise<ArchivedSwap[]> {
    if (pairs.length === 0) return [];
    // ASCENDING chain order — a replay plays forward (the shared `query`
    // helper orders DESC for feeds, so this one is bespoke). Rides
    // idx_swap_archive_trader_ts on the trader prefix.
    const lim = Math.max(1, Math.min(limit, 1000));
    const { rows } = await this.exec.query<{
      tx_hash: string; log_index: number; pair: string; trader: string; side: string;
      amount_usd: number | null; amount_native: number | null; price_usd: number | null;
      ts: number; block: number;
    }>(
      `SELECT tx_hash, log_index, pair, trader, side, amount_usd, amount_native, price_usd, ts, block
         FROM swap_archive
        WHERE trader = $1 AND pair = ANY($2::text[])
        ORDER BY block ASC, log_index ASC
        LIMIT $3`,
      [trader.toLowerCase(), pairs.map((p) => p.toLowerCase()), lim],
    );
    return rows.map((r) => ({
      txHash: r.tx_hash,
      logIndex: r.log_index,
      pair: r.pair,
      trader: r.trader,
      side: r.side,
      amountUsd: r.amount_usd,
      amountNative: r.amount_native,
      priceUsd: r.price_usd,
      ts: r.ts,
      block: r.block,
    }));
  }
  async count(): Promise<number> {
    // Estimated: exact COUNT(*) here is a full heap scan — see approxPgCount.
    return approxPgCount(this.exec, "swap_archive", async () => {
      const { rows } = await this.exec.query<{ c: number }>(`SELECT COUNT(*) AS c FROM swap_archive`);
      return rows[0]?.c ?? 0;
    });
  }
  async minBlock(): Promise<number | null> {
    const { rows } = await this.exec.query<{ b: number | null }>(`SELECT MIN(block) AS b FROM swap_archive`);
    return rows[0]?.b ?? null;
  }
}

/** The summary's split bound: "no bound" (or a non-integer) counts every pending block as drainable. */
function summaryBound(aboveBlock: number | undefined): number {
  return aboveBlock !== undefined && Number.isSafeInteger(aboveBlock) ? aboveBlock : Number.MAX_SAFE_INTEGER;
}

/**
 * Skipped live-tail block ranges awaiting replay (see IIngestGapRepository).
 * ON CONFLICT DO NOTHING on the (from_block, to_block) key collapses the
 * re-record a crash between "record gap" and "rewrite watermark" produces.
 */
class PgIngestGapRepository {
  constructor(private readonly exec: PgExecutor) {}

  async record(gap: IngestGap): Promise<void> {
    await this.exec.query(
      `INSERT INTO ingest_gaps (from_block, to_block, created_ts) VALUES ($1,$2,$3)
       ON CONFLICT (from_block, to_block) DO NOTHING`,
      [gap.fromBlock, gap.toBlock, gap.createdTs],
    );
  }
  async list(): Promise<IngestGap[]> {
    const { rows } = await this.exec.query<{
      from_block: number;
      to_block: number;
      created_ts: number;
    }>(`SELECT * FROM ingest_gaps WHERE status='pending' ORDER BY from_block ASC, to_block ASC`);
    return rows.map((r) => ({ fromBlock: r.from_block, toBlock: r.to_block, createdTs: r.created_ts }));
  }
  async listAll(): Promise<IngestGapRow[]> {
    const { rows } = await this.exec.query<{
      from_block: number;
      to_block: number;
      created_ts: number;
      status: string;
    }>(
      `SELECT from_block, to_block, created_ts, status FROM ingest_gaps ORDER BY from_block ASC, to_block ASC`,
    );
    return rows.map((r) => ({
      fromBlock: r.from_block,
      toBlock: r.to_block,
      createdTs: r.created_ts,
      status: r.status === "parked" ? "parked" : "pending",
    }));
  }
  async advance(fromBlock: number, toBlock: number, newFromBlock: number): Promise<void> {
    await this.exec.query(
      `UPDATE ingest_gaps SET from_block=$3 WHERE from_block=$1 AND to_block=$2`,
      [fromBlock, toBlock, newFromBlock],
    );
  }
  async delete(fromBlock: number, toBlock: number): Promise<void> {
    await this.exec.query(`DELETE FROM ingest_gaps WHERE from_block=$1 AND to_block=$2`, [
      fromBlock,
      toBlock,
    ]);
  }
  async park(fromBlock: number, toBlock: number): Promise<void> {
    await this.exec.query(`UPDATE ingest_gaps SET status='parked' WHERE from_block=$1 AND to_block=$2`, [
      fromBlock,
      toBlock,
    ]);
  }
  async count(): Promise<number> {
    const { rows } = await this.exec.query<{ c: number }>(`SELECT COUNT(*) AS c FROM ingest_gaps`);
    return rows[0]?.c ?? 0;
  }
  async summary(aboveBlock?: number): Promise<IngestGapSummary> {
    const { rows } = await this.exec.query<{
      pending: number;
      parked: number;
      pending_blocks: number;
      parked_blocks: number;
      oldest: number | null;
      newest: number | null;
      drainable_blocks: number;
      blocked_blocks: number;
    }>(
      // One pass over a ~1.6k-row table. $1 + 1 must stay below the bigint
      // ceiling, hence MAX_SAFE_INTEGER (not the bigint max) for "no bound".
      `SELECT
         COUNT(*) FILTER (WHERE status='pending')::int AS pending,
         COUNT(*) FILTER (WHERE status='parked')::int AS parked,
         COALESCE(SUM(to_block - from_block + 1) FILTER (WHERE status='pending'), 0)::bigint AS pending_blocks,
         COALESCE(SUM(to_block - from_block + 1) FILTER (WHERE status='parked'), 0)::bigint AS parked_blocks,
         MIN(from_block) FILTER (WHERE status='pending') AS oldest,
         MAX(to_block) FILTER (WHERE status='pending') AS newest,
         COALESCE(SUM(LEAST(to_block, $1::bigint) - from_block + 1)
           FILTER (WHERE status='pending' AND from_block <= $1::bigint), 0)::bigint AS drainable_blocks,
         COALESCE(SUM(to_block - GREATEST(from_block, $1::bigint + 1) + 1)
           FILTER (WHERE status='pending' AND to_block > $1::bigint), 0)::bigint AS blocked_blocks
       FROM ingest_gaps`,
      [summaryBound(aboveBlock)],
    );
    const r = rows[0];
    return {
      pending: r?.pending ?? 0,
      parked: r?.parked ?? 0,
      pendingBlocks: r?.pending_blocks ?? 0,
      parkedBlocks: r?.parked_blocks ?? 0,
      oldestPendingFrom: r?.oldest ?? null,
      newestPendingTo: r?.newest ?? null,
      drainableBlocks: r?.drainable_blocks ?? 0,
      blockedBlocks: r?.blocked_blocks ?? 0,
    };
  }
}

class PgLaunchRepository {
  constructor(private readonly exec: PgExecutor) {}

  async upsert(l: Launch): Promise<void> {
    // first_seen_ms is stamped on INSERT only — an update means we already had
    // the row, and moving the receipt later would misreport our own detection.
    await this.exec.query(
      `INSERT INTO launches (token, deployer, pool, pair_token, factory, block, ts, tx_hash, initial_buy_amount, first_seen_ms)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (token) DO UPDATE SET
         pool = EXCLUDED.pool, pair_token = EXCLUDED.pair_token,
         deployer = EXCLUDED.deployer, factory = EXCLUDED.factory`,
      [
        l.token.toLowerCase(),
        l.deployer,
        l.pool,
        l.pairToken,
        l.factory,
        l.block,
        l.ts,
        l.txHash,
        l.initialBuyAmount,
        l.firstSeenMs ?? Date.now(),
      ],
    );
  }
  /** Synthesized (pair-discovery) path: never overwrite a TokenLaunched row. */
  async insertIfAbsent(l: Launch): Promise<void> {
    await this.exec.query(
      `INSERT INTO launches (token, deployer, pool, pair_token, factory, block, ts, tx_hash, initial_buy_amount, first_seen_ms)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (token) DO NOTHING`,
      [
        l.token.toLowerCase(),
        l.deployer,
        l.pool,
        l.pairToken,
        l.factory,
        l.block,
        l.ts,
        l.txHash,
        l.initialBuyAmount,
        l.firstSeenMs ?? Date.now(),
      ],
    );
  }
  async get(token: string): Promise<Launch | undefined> {
    const { rows } = await this.exec.query<LaunchRow>(`SELECT * FROM launches WHERE token=$1`, [
      token.toLowerCase(),
    ]);
    return rows[0] ? toLaunch(rows[0]) : undefined;
  }
  async list(limit = 100): Promise<Launch[]> {
    const { rows } = await this.exec.query<LaunchRow>(
      `SELECT * FROM launches ORDER BY ts DESC, block DESC LIMIT $1`,
      [limit],
    );
    return rows.map(toLaunch);
  }
  async count(): Promise<number> {
    const { rows } = await this.exec.query<{ c: number }>(`SELECT COUNT(*) AS c FROM launches`);
    return rows[0]?.c ?? 0;
  }
  /** Launches from any of `factories` (lowercased) at or after `sinceTs`. */
  async countByFactorySince(factories: readonly string[], sinceTs: number): Promise<number> {
    if (factories.length === 0) return 0;
    const { rows } = await this.exec.query<{ c: number | string }>(
      `SELECT COUNT(*)::int AS c FROM launches WHERE ts >= $1 AND factory = ANY($2)`,
      [sinceTs, factories.map((f) => f.toLowerCase())],
    );
    return Number(rows[0]?.c ?? 0);
  }
  /** One deployer's launches, newest first (idx_launches_deployer). */
  async listByDeployer(deployer: string, limit: number): Promise<Launch[]> {
    const { rows } = await this.exec.query<LaunchRow>(
      `SELECT * FROM launches WHERE deployer = $1 ORDER BY ts DESC LIMIT $2`,
      [deployer.toLowerCase(), Math.max(1, Math.min(500, limit))],
    );
    return rows.map(toLaunch);
  }

  /**
   * LaunchImageJob queue: logoless tokens not yet calldata-scanned, newest
   * first. tokens.address is stored lowercase, so lower(l.token) probes its
   * primary key; the launches side walks idx_launches_block backward. Rows
   * without a full creation tx hash are left out: there is no calldata to
   * read until a replay fills the hash in, and asking a node for an empty
   * hash only earns an invalid-argument error.
   */
  async listImageScanQueue(limit: number): Promise<Launch[]> {
    const { rows } = await this.exec.query<LaunchRow>(
      `SELECT l.* FROM launches l
         JOIN tokens t ON t.address = lower(l.token)
        WHERE l.image_scan_ts IS NULL
          AND (t.logo_url IS NULL OR t.logo_url = '')
          AND length(l.tx_hash) = 66
        ORDER BY l.block DESC
        LIMIT $1`,
      [Math.max(1, Math.min(500, limit))],
    );
    return rows.map(toLaunch);
  }

  /** Final calldata-scan verdict stamp (see ILaunchRepository). */
  async markImageScanned(token: string, ts: number): Promise<void> {
    await this.exec.query(`UPDATE launches SET image_scan_ts = $2 WHERE token = $1`, [token, ts]);
  }

  /** Recent launches by block time — the detection-receipt stats window. */
  async listSince(sinceTs: number, limit: number): Promise<Launch[]> {
    const { rows } = await this.exec.query<LaunchRow>(
      `SELECT * FROM launches WHERE ts >= $1 ORDER BY ts DESC LIMIT $2`,
      [sinceTs, Math.max(1, Math.min(5000, limit))],
    );
    return rows.map(toLaunch);
  }
  /** Launches with fromBlock <= block <= toBlock, in chain order (block ASC). */
  async listByBlockRange(fromBlock: number, toBlock: number): Promise<Launch[]> {
    const { rows } = await this.exec.query<LaunchRow>(
      `SELECT * FROM launches WHERE block >= $1 AND block <= $2 ORDER BY block ASC, ts ASC`,
      [fromBlock, toBlock],
    );
    return rows.map(toLaunch);
  }
}

/**
 * DEX indexer bookkeeping over the Postgres `dex_meta` table. Living in the
 * same database (and therefore the same WAL stream) as the swap data means a
 * `synchronous_commit=off` crash can only lose watermark AND data together —
 * never keep a watermark whose data vanished. `dex_meta`, not `meta`: the DEX
 * and explorer schemas may share one physical database, and the explorer
 * already owns a `meta` table there.
 */
class PgDexMetaRepository implements IMetaRepository {
  constructor(private readonly exec: PgExecutor) {}

  public async get(key: string): Promise<string | undefined> {
    const { rows } = await this.exec.query<{ value: string }>(
      `SELECT value FROM dex_meta WHERE key=$1`,
      [key],
    );
    return rows[0]?.value;
  }
  public async set(key: string, value: string): Promise<void> {
    await this.exec.query(
      `INSERT INTO dex_meta (key, value) VALUES ($1, $2)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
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
 * Postgres-backed DEX product repositories, including `meta` (the `dex_meta`
 * table — see {@link PgDexMetaRepository}). The SQLite {@link Database} is still
 * required: it is the one-time meta migration's source and the rollback target
 * (see {@link DEX_META_BACKEND}).
 *
 * Built on the same (exec, batch) seam as the explorer repositories:
 * `transaction(fn)` hands `fn` a repository set bound to ONE pooled client
 * inside BEGIN/COMMIT, and every internal per-repo batch reuses that client
 * instead of opening a nested transaction.
 */
/** Launch outcomes — the deployer safety score's raw material (job-written). */
class PgLaunchOutcomeRepository {
  constructor(private readonly exec: PgExecutor) {}

  async upsertMany(rows: LaunchOutcome[]): Promise<void> {
    if (rows.length === 0) return;
    const values: unknown[] = [];
    const tuples = rows.map((r, i) => {
      values.push(
        r.token.toLowerCase(), r.deployer.toLowerCase(), r.pool?.toLowerCase() ?? null,
        r.launchedTs, r.peakPrice, r.lastPrice, r.drawdownPct, r.lastTradeTs,
        r.liquidityUsd, r.status, r.computedTs,
      );
      const b = i * 11;
      return `($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6},$${b + 7},$${b + 8},$${b + 9},$${b + 10},$${b + 11})`;
    });
    await this.exec.query(
      `INSERT INTO launch_outcomes
         (token, deployer, pool, launched_ts, peak_price, last_price, drawdown_pct, last_trade_ts, liquidity_usd, status, computed_ts)
       VALUES ${tuples.join(",")}
       ON CONFLICT (token) DO UPDATE SET
         deployer = EXCLUDED.deployer, pool = EXCLUDED.pool,
         launched_ts = EXCLUDED.launched_ts, peak_price = EXCLUDED.peak_price,
         last_price = EXCLUDED.last_price, drawdown_pct = EXCLUDED.drawdown_pct,
         last_trade_ts = EXCLUDED.last_trade_ts, liquidity_usd = EXCLUDED.liquidity_usd,
         status = EXCLUDED.status, computed_ts = EXCLUDED.computed_ts`,
      values,
    );
  }

  async getMany(tokens: string[]): Promise<Map<string, LaunchOutcome>> {
    if (tokens.length === 0) return new Map();
    const { rows } = await this.exec.query<LaunchOutcomeDbRow>(
      `SELECT * FROM launch_outcomes WHERE token = ANY($1::text[])`,
      [tokens.map((t) => t.toLowerCase())],
    );
    return new Map(rows.map((r) => [r.token, toLaunchOutcome(r)]));
  }

  async listMissing(limit: number): Promise<Launch[]> {
    // Newest first: a fresh launch earns its outcome (and its deployer's
    // history a data point) within one job tick, not after a genesis walk.
    const { rows } = await this.exec.query<LaunchRow>(
      `SELECT l.* FROM launches l
       LEFT JOIN launch_outcomes o ON o.token = l.token
       WHERE o.token IS NULL AND l.deployer <> ''
       ORDER BY l.ts DESC LIMIT $1`,
      [Math.max(1, Math.min(500, limit))],
    );
    return rows.map(toLaunch);
  }

  async listRefreshDue(nowSec: number, limit: number): Promise<LaunchOutcome[]> {
    // Young rows refresh on the active cadence: they must graduate to a
    // judged status promptly once they outlive the maturity window.
    const { rows } = await this.exec.query<LaunchOutcomeDbRow>(
      `SELECT * FROM launch_outcomes
       WHERE (status IN ('active','young') AND computed_ts < $1)
          OR (status NOT IN ('active','young') AND computed_ts < $2)
       ORDER BY computed_ts ASC LIMIT $3`,
      [nowSec - 3_600, nowSec - 7 * 86_400, Math.max(1, Math.min(500, limit))],
    );
    return rows.map(toLaunchOutcome);
  }

  async summaryByDeployers(deployers: string[]): Promise<
    Array<{
      deployer: string; launches: number; active: number; inactive: number;
      collapsed: number;
    }>
  > {
    if (deployers.length === 0) return [];
    // Judged history only: young rows are in the table (so refresh finds
    // them) but count toward nothing — an hours-old sibling launch must not
    // vouch for its deployer.
    const { rows } = await this.exec.query<{
      deployer: string; launches: string; active: string; inactive: string;
      collapsed: string;
    }>(
      `SELECT deployer,
              COUNT(*) FILTER (WHERE status <> 'young')::text    AS launches,
              COUNT(*) FILTER (WHERE status = 'active')::text    AS active,
              COUNT(*) FILTER (WHERE status = 'inactive')::text  AS inactive,
              COUNT(*) FILTER (WHERE status = 'collapsed')::text AS collapsed
         FROM launch_outcomes
        WHERE deployer = ANY($1::text[])
        GROUP BY deployer`,
      [deployers.map((d) => d.toLowerCase())],
    );
    return rows.map((r) => ({
      deployer: r.deployer,
      launches: Number(r.launches),
      active: Number(r.active),
      inactive: Number(r.inactive),
      collapsed: Number(r.collapsed),
    }));
  }

  /**
   * Per deployer: how many launches they have EVER made (`raw`) and how many
   * are old enough to be judged or already collapsed (`judgeable` — the
   * denominator a complete track record must reach). Both computed from the
   * launches table + collapsed outcomes, so coverage claims never depend on
   * how far the outcome backfill has walked.
   */
  async historyPopulationByDeployers(
    deployers: string[],
    nowSec: number,
  ): Promise<Map<string, { raw: number; judgeable: number }>> {
    if (deployers.length === 0) return new Map();
    const { rows } = await this.exec.query<{ deployer: string; raw: string; judgeable: string }>(
      `SELECT l.deployer,
              COUNT(*)::text AS raw,
              COUNT(*) FILTER (
                WHERE l.ts <= $2 OR EXISTS (
                  SELECT 1 FROM launch_outcomes o
                   WHERE o.token = l.token AND o.status = 'collapsed'
                )
              )::text AS judgeable
         FROM launches l
        WHERE l.deployer = ANY($1::text[])
        GROUP BY l.deployer`,
      [deployers.map((d) => d.toLowerCase()), nowSec - OUTCOME_MATURITY_SEC],
    );
    return new Map(rows.map((r) => [r.deployer, { raw: Number(r.raw), judgeable: Number(r.judgeable) }]));
  }

  async count(): Promise<number> {
    const { rows } = await this.exec.query<{ c: string }>(
      `SELECT count(*)::text AS c FROM launch_outcomes`,
    );
    return Number(rows[0]?.c ?? 0);
  }
}

interface LaunchOutcomeDbRow {
  token: string; deployer: string; pool: string | null; launched_ts: number;
  peak_price: number | null; last_price: number | null; drawdown_pct: number | null;
  last_trade_ts: number | null; liquidity_usd: number | null; status: string;
  computed_ts: number;
}
function toLaunchOutcome(r: LaunchOutcomeDbRow): LaunchOutcome {
  return {
    token: r.token,
    deployer: r.deployer,
    pool: r.pool,
    launchedTs: Number(r.launched_ts),
    peakPrice: r.peak_price != null ? Number(r.peak_price) : null,
    lastPrice: r.last_price != null ? Number(r.last_price) : null,
    drawdownPct: r.drawdown_pct != null ? Number(r.drawdown_pct) : null,
    lastTradeTs: r.last_trade_ts != null ? Number(r.last_trade_ts) : null,
    liquidityUsd: r.liquidity_usd != null ? Number(r.liquidity_usd) : null,
    status: r.status as LaunchOutcome["status"],
    computedTs: Number(r.computed_ts),
  };
}

export function createPgDexRepositories(pg: PgDatabase, sqliteDb: Database): IRepositories {
  // Rollback path: the shared SQLite meta table (constructed once — prepared
  // statements are per-connection, and the sqlite handle is a singleton).
  const sqliteMeta: IMetaRepository | null =
    DEX_META_BACKEND === "sqlite" ? new MetaRepository(sqliteDb.db) : null;

  const make = (exec: PgExecutor, batch: Batch): IRepositories => ({
    tokens: new PgTokenRepository(exec),
    pairs: new PgPairRepository(exec),
    swaps: new PgSwapRepository(exec, batch),
    candles: new PgCandleRepository(exec, batch),
    pairHourly: new PgPairHourlyRepository(exec, batch),
    tokenListings: new PgTokenListingRepository(exec, batch),
    traderStats: new PgTraderStatsRepository(exec, batch),
    traderPnl: new PgTraderPnlRepository(exec, batch),
    swapArchive: new PgSwapArchiveRepository(exec, batch),
    ingestGaps: new PgIngestGapRepository(exec),
    launches: new PgLaunchRepository(exec),
    launchOutcomes: new PgLaunchOutcomeRepository(exec),
    meta: sqliteMeta ?? new PgDexMetaRepository(exec),
    transaction: async <T>(fn: (tx: IRepositories) => Promise<T>): Promise<T> =>
      batch(async (client) => {
        // Inside the tx, every repo write must land on the same client, and any
        // nested transaction() reuses it (no new BEGIN).
        const txRepos = make(client, (f) => f(client));
        return fn(txRepos);
      }),
  });

  const poolBatch: Batch = (fn) => pg.withTransaction((client) => fn(client));
  return make(pg.exec, poolBatch);
}

/**
 * One-time copy of EVERY SQLite `meta` row into Postgres `dex_meta`, gated on
 * the {@link DEX_META_MIGRATED_KEY} marker. Runs on indexer boot (the schema
 * owner), after the Pg schema apply and BEFORE any startable can write a
 * watermark — which is what makes re-running a mid-copy crash safe: no PG
 * value can be newer than its SQLite source yet, so the re-copy in that window
 * cannot regress anything. Copy + marker commit as ONE transaction, so the
 * marker can never exist without the rows (and vice versa).
 *
 * The SQLite table is left completely untouched (read-only here) — that is the
 * rollback story: flip {@link DEX_META_BACKEND} to "sqlite" and the indexer
 * resumes from the old table (stale watermark ⇒ replay, which the pipeline
 * dedupes).
 *
 * Returns the number of rows copied, or null when the marker was already set
 * (or the meta backend is rolled back to sqlite).
 */
export async function migrateDexMetaToPg(
  pg: PgDatabase,
  sqliteDb: Database,
  logger: ILogger,
): Promise<number | null> {
  if (DEX_META_BACKEND !== "postgres") return null;
  const log = logger.child("dex-meta-migration");

  const marker = await pg.query<{ value: string }>(`SELECT value FROM dex_meta WHERE key=$1`, [
    DEX_META_MIGRATED_KEY,
  ]);
  if (marker.length > 0) {
    log.info("Skipped — dex_meta already migrated", { migratedAt: marker[0].value });
    return null;
  }

  const rows = new MetaRepository(sqliteDb.db).allRows();
  await pg.withTransaction(async (exec) => {
    // ON CONFLICT DO UPDATE (not DO NOTHING): a mid-copy crash re-runs the
    // whole copy, and the SQLite source is still the newest state pre-ingest.
    await bulkInsert(
      exec,
      "dex_meta",
      ["key", "value"],
      rows.map((r) => [r.key, r.value]),
      `ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    );
    await exec.query(
      `INSERT INTO dex_meta (key, value) VALUES ($1, $2)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      [DEX_META_MIGRATED_KEY, new Date().toISOString()],
    );
  });
  log.info("Copied SQLite meta into Postgres dex_meta", { rows: rows.length });
  return rows.length;
}
