import type { TokenListingRebuildParams } from "../../interfaces";

/**
 * The token_listings rebuild as ONE server-side statement — the Postgres text
 * (write + SELECT-only twin) and the SQLite twin (rollback path + CI harness),
 * plus the parameter binders both repositories share so the dialects can never
 * drift in what they are handed.
 *
 * WHY THIS EXISTS (2026-09-30): the in-process rebuild pulled every WETH-quoted
 * pair over the wire (capped at LIST_BY_QUOTE_LIMIT = 500k, ordered last_ts
 * DESC) and folded them in a JS loop that ran for MINUTES on the indexer role.
 * With 1,024,871 WETH pairs post-spam-wave the cap silently dropped ~478k
 * dormant pairs — delisting exactly the established-but-quiet tokens the
 * screener promises to keep — and the loop starved the live tail. The same
 * fold in SQL is ~10 s serial, sees EVERY pair, and never leaves the database.
 *
 * PLANNER LAWS (each one was measured; do not "clean up" past them):
 *  - F1 (the pairs filter) MUST stay on plain columns. A CASE-expression qual
 *    gets the 0.5% default selectivity → a 308k-probe nested loop, 8-14 s.
 *  - The GROUP BY / PARTITION key MUST be tokens.address (a real column with
 *    statistics). A CASE key gets the 200-group default estimate.
 *  - Never lpad a string longer than the pad width: Postgres lpad TRUNCATES —
 *    the first draft lost the leading digit of every 20+-digit reserve.
 *  - Do not "simplify" the conversion to raw::float8 / 10^d: 1-ULP drift flips
 *    floor and primary-pool decisions on near-ties. The splice-then-float8in
 *    form is bit-identical to Number(formatUnits(raw, d)).
 *  - `OFFSET 0` inside the `valued` CTE is an optimizer fence so the liquidity
 *    CASE is evaluated once per row instead of being duplicated into the outer
 *    WHERE (Postgres has no common-subexpression elimination).
 *
 * MARK-PRICE LAW: the statement computes no token prices and walks no routes.
 * USD enters only through the ethUsd parameter; primary_pool is chosen by the
 * deepest WETH reserve. Nothing here memoizes nulls.
 *
 * NATIVE LIQUIDITY (2026-10-06): liquidity is STORED in native units
 * (liquidity_native = Σ 2 × WETH reserve) and converted to USD at READ time
 * with the rate this statement records in the same commit (dex_meta
 * {@link LISTINGS_ETH_USD_KEY}). Stored as USD, every ETH/USD tick changed
 * every listing, so the change guard rewrote all ~298k rows each cycle — 525M
 * non-HOT updates in 16 days for ~3k tokens that actually trade. The per-pair
 * floor and the primary-pool rank still run on the per-pair USD value, the
 * same two multiplications in the same order as before, so which pairs list
 * and which pool is primary are bit-identical; only the per-token SUM moved
 * from Σ(native·rate) to (Σ native)·rate — equal to the last ULP or two for a
 * token with several pools, exact for one. A reader trusts native × rate for
 * a row only if no writer has touched that row since the rate was stamped
 * (see {@link LISTING_LIQUIDITY_USD_PG}); otherwise it serves the row's
 * stored liquidity_usd.
 */

/**
 * dex_meta key (the SQLite twin: `meta`, the table beside its token_listings)
 * holding `<rate>@<unix seconds>`: the ETH/USD rate the last rebuild valued
 * liquidity at, stamped with the WRITER's own `now` — the very value that
 * statement writes into updated_at, so every row it writes carries
 * updated_at = the stamp exactly and no second clock enters the comparison.
 * Written only by the rebuild statement / replaceAll, in the same transaction
 * as the rows, on every rebuild that writes. Read only by
 * {@link LISTING_LIQUIDITY_USD_PG} and its SQLite twin.
 */
export const LISTINGS_ETH_USD_KEY = "listings:eth_usd";

/**
 * A stamp further than this beyond the reader's clock is garbage (a hand edit,
 * a wildly wrong host clock) and is not used. Deliberately loose: writer-host
 * clock drift must never silently switch readers to the stored USD. There is
 * no PAST bound — an old stamp only means no rebuild has written since, and
 * then the last good rate is the best value there is (the degraded-pricing
 * guard skips rebuilds for as long as the node is frozen, sometimes days).
 */
export const LISTINGS_STAMP_MAX_FUTURE_SEC = 24 * 60 * 60;
/**
 * A recorded rate outside these bounds is not used. Not plausibility (the
 * price service only elects 50..50,000) but arithmetic safety: within them
 * liquidity_native × rate can neither overflow nor underflow, both of which
 * RAISE in Postgres and would fail every listing read.
 */
export const LISTINGS_RATE_MIN = 1e-6;
export const LISTINGS_RATE_MAX = 1e9;

/**
 * The value's shape, anchored: a float8out-style unsigned rate, '@', 1-12
 * digits of unix seconds. Shared verbatim by the Postgres reader (POSIX ARE)
 * and {@link usableListingsStamp} (JS RegExp) — the pattern means the same in both.
 */
export const LISTINGS_RATE_VALUE_PATTERN = "^([0-9]+(\\.[0-9]+)?(e[+-]?[0-9]+)?)@([0-9]{1,12})$";
const LISTINGS_RATE_VALUE_RE = new RegExp(LISTINGS_RATE_VALUE_PATTERN);

/**
 * The recorded rate and its stamp, or null unless the value is well-formed,
 * the rate finite and within the bounds, and the stamp not absurdly in the
 * future of `nowSec`. The JS twin of `listings_rate` in
 * {@link LISTING_RATE_CTE_PG}; SQLite registers it as nest_listings_rate /
 * nest_listings_rate_at.
 */
export function usableListingsStamp(value: unknown, nowSec: number): { rate: number; at: number } | null {
  if (typeof value !== "string") return null;
  const m = LISTINGS_RATE_VALUE_RE.exec(value);
  if (!m) return null;
  const rate = Number(m[1]);
  const at = Number(m[4]);
  if (!Number.isFinite(rate) || rate < LISTINGS_RATE_MIN || rate > LISTINGS_RATE_MAX) return null;
  if (at > nowSec + LISTINGS_STAMP_MAX_FUTURE_SEC) return null;
  return { rate, at };
}

/**
 * The stamp a replaceAll records: the `now` its rows carry (their newest
 * updated_at), so every row it writes satisfies updated_at <= stamp. Null for
 * an empty write — there is nothing to value.
 */
export function listingsStampOf(rows: readonly { updatedAt: number }[]): number | null {
  let at: number | null = null;
  for (const r of rows) if (at === null || r.updatedAt > at) at = r.updatedAt;
  return at === null ? null : Math.floor(at);
}

/** Postgres: `<rate>@<at>` for a float8 rate and a bigint stamp (float8 → text is shortest-exact). */
function pgListingsRateValue(rate: string, at: string): string {
  return `${rate}::float8::text || '@' || ${at}::bigint::text`;
}

/**
 * What "this listing did not change" means, as a row constructor over table
 * alias `t`: every data column, NEVER updated_at (updated_at = "last change"),
 * with liquidity compared in NATIVE units. liquidity_usd is liquidity_native ×
 * the writing rebuild's rate, so comparing it is what rewrote every listing on
 * every ETH/USD tick; it still refreshes whenever a row is written for another
 * reason. The CASE keeps it a data column only where it is NOT derived — rows
 * with no native value (written before the column existed, or by a native-less
 * replaceAll). Shared by the rebuild's NOT EXISTS pre-filter, its DO UPDATE
 * guard and replaceAll's guard, so the three can never disagree.
 */
export function listingChangeTuple(t: string): string {
  return (
    `ROW(${t}.primary_pool, ${t}.volume_24h_usd, ${t}.volume_24h_native, ${t}.txns_24h, ` +
    `${t}.price_change_24h, ${t}.liquidity_native, ` +
    `CASE WHEN ${t}.liquidity_native IS NULL THEN ${t}.liquidity_usd END, ` +
    `${t}.pair_count, ${t}.last_ts)`
  );
}

// ---------------------------------------------------------------------------
// Postgres
// ---------------------------------------------------------------------------

/**
 * $1  weth text (lowercase)
 * $2  quotes text[] (lowercase, never empty)
 * $3  w_in_quotes bool
 * $4  exclude_stable bool
 * $5  stable_addrs text[] (lowercase)
 * $6  stable_symbols text[] (upper)
 * $7  eth_usd float8 or NULL
 * $8  min_liq float8
 * $9  weth_decimals int or NULL
 * $10 min_len int (0 = disabled)
 * $11 now bigint
 */
export const LISTING_REBUILD_PG_PREFIX = `
WITH valued AS (
  -- wethLiquidityUsd() = native × rate: the same two multiplications in the same order as when the CASE
  -- below ended in "* $7", so the per-pair floor and the primary-pool rank are bit-identical. liq_native
  -- is already 0 wherever the rate is NULL, which keeps that path's 0 as well.
  SELECT n.address, n.base, n.last_ts, n.liq_native,
         n.liq_native * COALESCE($7::float8, 0::float8) AS liq
  FROM (
    -- Per-pair projection computed ONCE per row: OFFSET 0 is an optimizer fence so the liquidity
    -- CASE is not duplicated into the outer WHERE (Postgres has no common-subexpression elimination).
    SELECT c.address, c.base, c.last_ts,
           CASE
             -- 2 × WETH reserve: 0 when not WETH-quoted, no rate, or unusable WETH decimals
             WHEN c.weth_raw IS NULL OR $7::float8 IS NULL OR $9::int IS NULL THEN 0::float8
             -- '0' fast path (43% of WETH pairs) + conservative length pre-filter (proof in lengthPrefilterDigits)
             WHEN c.weth_raw = '0' OR length(c.weth_raw) < $10::int THEN 0::float8
             -- rawToNumber throw paths → 0: non-decimal strings (translate = ^[0-9]+$ without a regex)
             WHEN c.weth_raw = '' OR translate(c.weth_raw, '0123456789', '') <> '' THEN 0::float8
             -- formatUnits overflow (>= 2^512) → 0; exact compare, only reached for 155+-digit strings
             WHEN length(c.weth_raw) >= 155
              AND c.weth_raw::numeric >= 13407807929942597099574024998205846127479365820592393377723561443721764030073546976801874298166903427690031858186486050853753882811946569946433649006084096::numeric
               THEN 0::float8
             -- EXACT: splice the decimal point into the digit string and let float8in (strtod, correctly
             -- rounded) parse it once — bit-identical to Number(formatUnits(raw, d)). Verified 0/556,544
             -- production reserves and 1..78-digit synthetics. NEVER lpad the long branch (lpad truncates).
             ELSE (CASE WHEN $9::int = 0 THEN c.weth_raw
                        WHEN length(c.weth_raw) > $9::int
                          THEN left(c.weth_raw, -($9::int)) || '.' || right(c.weth_raw, $9::int)
                        ELSE '0.' || lpad(c.weth_raw, $9::int, '0')
                   END)::float8 * 2::float8
           END AS liq_native
    FROM (
      SELECT p.address, p.last_ts,
             -- baseToken(): token0 when token1 is WETH; token1 when token0 is WETH; else token0
             CASE WHEN p.token1 = $1::text THEN p.token0
                  WHEN p.token0 = $1::text THEN p.token1
                  ELSE p.token0 END AS base,
             CASE WHEN p.token0 = $1::text THEN p.reserve0
                  WHEN p.token1 = $1::text THEN p.reserve1 END AS weth_raw
      FROM pairs p
      -- listablePairs() ∘ isListable() F1 on PLAIN columns (planner-estimable), no row cap:
      --   WETH-quoted pair → listable iff WETH is a listed quote; pair without WETH → base = token0,
      --   quote = token1 → listable iff token1 is listed. listable ⊆ candidates, so the separate
      --   candidate filter and the \`seen\` dedupe are subsumed.
      WHERE (   ((p.token0 = $1::text OR p.token1 = $1::text) AND $3::bool)
             OR (p.token0 <> $1::text AND p.token1 <> $1::text AND p.token1 = ANY($2::text[])) )
    ) c
    OFFSET 0
  ) n
),
kept AS (
  SELECT v.address,
         t.address AS base,            -- real column with statistics: the GROUP BY / PARTITION key
         v.last_ts, v.liq, v.liq_native,
         COALESCE(s.volume_native, 0::float8) AS vol_native,
         CASE WHEN $7::float8 IS NOT NULL THEN COALESCE(s.volume_native, 0::float8) * $7::float8
              ELSE COALESCE(s.volume_usd, 0::float8) END AS vol_usd,
         COALESCE(s.tx_count, 0)::bigint AS txns,   -- pair_stats_24h already holds the <1e9 re-guarded value
         -- priceChange24h with JS truthiness (open > 0, close non-null/non-zero; negative close passes).
         -- Bounds keep float8 arithmetic from RAISING (Postgres errors on overflow; JS yields ±Infinity/NaN,
         -- which sanitizeChange and the alerts non-finite check already treat as "no metric"). NaN fails
         -- the <= 1e300 bounds (NaN > 0 is TRUE in Postgres, so \`> 0\` alone would pass it). The inner
         -- CASE guarantees evaluation order — an OR could be reordered and overflow on open * 1e308.
         CASE WHEN s.price_open > 0 AND s.price_open <= 1e300
               AND s.price_close IS NOT NULL AND s.price_close <> 0 AND abs(s.price_close) <= 1e300
               AND (CASE WHEN s.price_open >= 1e-8 THEN TRUE
                         ELSE abs(s.price_close - s.price_open) <= s.price_open * 1e308 END)
              THEN (s.price_close - s.price_open) / s.price_open END AS chg
  FROM valued v
  JOIN tokens t ON t.address = v.base                 -- S11 token-row requirement (INNER)
  LEFT JOIN pair_stats_24h s ON s.pair = v.address    -- the window S3 wrote moments earlier
  WHERE v.liq >= $8::float8                           -- per-PAIR floor before aggregation (equal passes)
    -- isListable() F2: excludeStableBases && isStablecoin(base) — configured address OR symbol match;
    -- upper(left(symbol,32)) == JS symbol.toUpperCase() for every <=5-char target (idx_tokens_upper_symbol shape)
    AND NOT ($4::bool AND (t.address = ANY($5::text[])
                           OR upper(left(t.symbol, 32)) = ANY($6::text[])))
),
ranked AS (
  -- Primary pool = deepest liquidity; JS strict '>' while iterating last_ts DESC ⇒ ties go to the most
  -- recently active pair; address breaks the remaining (JS-arbitrary) ties deterministically.
  SELECT k.*, row_number() OVER (PARTITION BY k.base ORDER BY k.liq DESC, k.last_ts DESC, k.address) AS rn
  FROM kept k
),
agg AS (
  -- Ordered SUMs reproduce the JS sequential += in its scan order (last_ts DESC); bit-identical whenever
  -- last_ts is a total order, and DETERMINISTIC across cycles so the IS DISTINCT FROM guard never sees
  -- ULP noise from a different summation order. Groups are tiny (max pair_count ~200): negligible cost.
  SELECT r.base AS address,
         MAX(CASE WHEN r.rn = 1 THEN r.address END)                 AS primary_pool,
         SUM(r.vol_usd    ORDER BY r.last_ts DESC, r.address)        AS volume_24h_usd,
         SUM(r.vol_native ORDER BY r.last_ts DESC, r.address)        AS volume_24h_native,
         SUM(r.txns)::bigint                                         AS txns_24h,
         MAX(CASE WHEN r.rn = 1 THEN r.chg END)                     AS price_change_24h,  -- NULL iff the primary pool is unpriced
         SUM(r.liq        ORDER BY r.last_ts DESC, r.address)        AS liq_sum,
         SUM(r.liq_native ORDER BY r.last_ts DESC, r.address)        AS liq_native_sum,
         COUNT(*)::bigint                                            AS pair_count,
         GREATEST(MAX(r.last_ts), 0)::bigint                         AS last_ts
  FROM ranked r
  GROUP BY r.base
),
fresh AS MATERIALIZED (
  SELECT a.address, a.primary_pool, a.volume_24h_usd, a.volume_24h_native, a.txns_24h, a.price_change_24h,
         -- NULL iff the USD sum is not > 0, exactly as before; liquidity_usd is what a reader computes
         -- from liquidity_native at this rebuild's rate (LISTING_LIQUIDITY_USD_PG), stored for pre-deploy readers
         CASE WHEN a.liq_sum > 0 THEN a.liq_native_sum * $7::float8 END AS liquidity_usd,
         CASE WHEN a.liq_sum > 0 THEN a.liq_native_sum END AS liquidity_native,
         a.pair_count, a.last_ts, $11::bigint AS updated_at
  FROM agg a
)`;

/** computeRows: the rows the rebuild would write, sorted by address. SELECT-only. */
export const LISTING_REBUILD_PG_SELECT = `${LISTING_REBUILD_PG_PREFIX}
SELECT f.address, f.primary_pool AS "primaryPool", f.volume_24h_usd AS "volume24hUsd",
       f.volume_24h_native AS "volume24hNative", f.txns_24h AS "txns24h",
       f.price_change_24h AS "priceChange24h", f.liquidity_usd AS "liquidityUsd",
       f.liquidity_native AS "liquidityNative",
       f.pair_count AS "pairCount", f.last_ts AS "lastTs", f.updated_at AS "updatedAt"
FROM fresh f ORDER BY f.address`;

/** rebuild: upsert + structurally guarded key-set sweep, returning the four counts. */
export const LISTING_REBUILD_PG_WRITE = `${LISTING_REBUILD_PG_PREFIX}
, market AS (
  -- guard #2 input: "nonempty market" = at least one pair quoted in a listed asset.
  -- Two EXISTS (not OR inside one) so each stops at its first hit (idx_pairs_token0/token1) instead of a BitmapOr.
  SELECT (EXISTS (SELECT 1 FROM pairs WHERE token0 = ANY($2::text[]))
       OR EXISTS (SELECT 1 FROM pairs WHERE token1 = ANY($2::text[]))) AS has_candidates
),
ins AS (
  INSERT INTO token_listings (address, primary_pool, volume_24h_usd, volume_24h_native, txns_24h,
                              price_change_24h, liquidity_usd, liquidity_native, pair_count, last_ts, updated_at)
  SELECT f.address, f.primary_pool, f.volume_24h_usd, f.volume_24h_native, f.txns_24h,
         f.price_change_24h, f.liquidity_usd, f.liquidity_native, f.pair_count, f.last_ts, f.updated_at
  FROM fresh f
  -- Unchanged rows never reach ON CONFLICT: it LOCKS every conflicting row before it evaluates the
  -- DO UPDATE guard, so a guard alone still stamped xmax, dirtied the page and wrote WAL for every
  -- listing every cycle. Same tuple as the guard (listingChangeTuple); the statement's one snapshot
  -- predates its own writes, and del touches only keys absent from fresh.
  WHERE NOT EXISTS (
    SELECT 1 FROM token_listings tl
    WHERE tl.address = f.address
      AND ${listingChangeTuple("tl")}
          IS NOT DISTINCT FROM ${listingChangeTuple("f")})
  ON CONFLICT (address) DO UPDATE SET
     primary_pool      = EXCLUDED.primary_pool,
     volume_24h_usd    = EXCLUDED.volume_24h_usd,
     volume_24h_native = EXCLUDED.volume_24h_native,
     txns_24h          = EXCLUDED.txns_24h,
     price_change_24h  = EXCLUDED.price_change_24h,
     liquidity_usd     = EXCLUDED.liquidity_usd,
     liquidity_native  = EXCLUDED.liquidity_native,
     pair_count        = EXCLUDED.pair_count,
     last_ts           = EXCLUDED.last_ts,
     updated_at        = EXCLUDED.updated_at
   -- replaceAll's guard verbatim, kept behind the pre-filter as the race belt (the refresher mutex means
   -- no second writer today); see listingChangeTuple for why liquidity compares in native units.
   WHERE ${listingChangeTuple("token_listings")}
     IS DISTINCT FROM ${listingChangeTuple("EXCLUDED")}
  RETURNING 1
),
del AS (
  -- Key-set sweep, STRUCTURALLY guarded: runs only when fresh rows exist, or when the market is genuinely
  -- empty (the one legitimate empty write = today's replaceAll([])). Zero fresh rows from a nonempty market
  -- therefore cannot touch the table (guard #2 inside the statement; the 09-20 wipe cannot recur here).
  -- ins and del touch disjoint key sets, which is what makes them legal in one statement.
  DELETE FROM token_listings tl
  WHERE (EXISTS (SELECT 1 FROM fresh) OR NOT (SELECT has_candidates FROM market))
    AND NOT EXISTS (SELECT 1 FROM fresh f WHERE f.address = tl.address)
  RETURNING 1
),
rate AS (
  -- The ETH/USD rate the rows above were valued at, committed by the SAME statement and stamped with $11 —
  -- the very now this statement writes into updated_at — so a reader can never pair one rebuild's rows with
  -- another's rate, and every row written here satisfies updated_at = stamp. Same gate as del (the
  -- statement rewrote the table) plus a rate to record: a refused rebuild keeps the last-good rows AND the
  -- rate they were valued at. float8 -> text is the shortest exact form (Ryu, extra_float_digits >= 1 — the
  -- same text every float column already reaches the app as), so the reader's cast is this very double.
  -- Written on EVERY such rebuild, rate moved or not (one meta row per cycle).
  INSERT INTO dex_meta (key, value)
  SELECT '${LISTINGS_ETH_USD_KEY}', ${pgListingsRateValue("$7", "$11")}
  WHERE $7::float8 IS NOT NULL
    AND (EXISTS (SELECT 1 FROM fresh) OR NOT (SELECT has_candidates FROM market))
  ON CONFLICT (key) DO UPDATE SET
     value = EXCLUDED.value
  RETURNING 1
)
SELECT (SELECT count(*) FROM fresh)::int    AS rows,
       (SELECT has_candidates FROM market)  AS had_candidates,
       (SELECT count(*) FROM ins)::int      AS changed,
       (SELECT count(*) FROM del)::int      AS deleted`;

// ---------------------------------------------------------------------------
// SQLite (rollback path + CI harness)
// ---------------------------------------------------------------------------

/**
 * Same CTE skeleton as a pure SELECT (SQLite CTEs cannot modify data); the
 * write reuses the tested replaceAllTx. Named @params; arrays arrive as JSON
 * and are unpacked with json_each; booleans MUST be 1/0. Three UDFs registered
 * by TokenListingRepository make the twin BIT-identical to the JS:
 *   nest_raw_to_number(raw, dec) — rawToNumber, every throw→0 path included;
 *   nest_js_upper(s)             — JS toUpperCase (SQLite upper() is ASCII-only);
 *   nest_seq_sum(x ORDER BY …)   — sequential += (SQLite 3.53's SUM is
 *                                  Kahan-Babuska: sum(1e16,1,1,-1e16) = 2 vs JS 0).
 * Dialect notes: no NaN/Infinity guards (SQLite stores NaN as NULL; REAL
 * division never raises); no regex/2^512/digit guards (rawToNumber handles
 * them exactly); json_each is re-evaluated per reference (arrays are tiny).
 */
export const LISTING_REBUILD_SQLITE_SELECT = `
WITH cand AS (
  SELECT p.address, p.last_ts,
         CASE WHEN p.token1 = @weth THEN p.token0 WHEN p.token0 = @weth THEN p.token1 ELSE p.token0 END AS base,
         CASE WHEN p.token0 = @weth THEN p.reserve0 WHEN p.token1 = @weth THEN p.reserve1 END AS weth_raw
  FROM pairs p
  WHERE (   ((p.token0 = @weth OR p.token1 = @weth) AND @wInQuotes)
         OR (p.token0 <> @weth AND p.token1 <> @weth AND p.token1 IN (SELECT value FROM json_each(@quotes))) )
),
valued AS (
  SELECT n.address, n.base, n.last_ts, n.liq_native, n.liq_native * COALESCE(@ethUsd, 0.0) AS liq
  FROM (
    SELECT c.address, c.base, c.last_ts,
           CASE WHEN c.weth_raw IS NULL OR @ethUsd IS NULL OR @wethDecimals IS NULL THEN 0.0
                WHEN c.weth_raw = '0' OR length(c.weth_raw) < @minLen THEN 0.0
                ELSE nest_raw_to_number(c.weth_raw, @wethDecimals) * 2.0 END AS liq_native
    FROM cand c
  ) n
),
kept AS (
  SELECT v.address, t.address AS base, v.last_ts, v.liq, v.liq_native,
         COALESCE(s.volume_native, 0.0) AS vol_native,
         CASE WHEN @ethUsd IS NOT NULL THEN COALESCE(s.volume_native, 0.0) * @ethUsd ELSE COALESCE(s.volume_usd, 0.0) END AS vol_usd,
         COALESCE(s.tx_count, 0) AS txns,
         CASE WHEN s.price_open > 0 AND s.price_close IS NOT NULL AND s.price_close <> 0
              THEN (s.price_close - s.price_open) / s.price_open END AS chg
  FROM valued v
  JOIN tokens t ON t.address = v.base
  LEFT JOIN pair_stats_24h s ON s.pair = v.address
  WHERE v.liq >= @minLiq
    AND NOT (@excludeStable AND (t.address IN (SELECT value FROM json_each(@stableAddrs))
             OR nest_js_upper(substr(t.symbol, 1, 32)) IN (SELECT value FROM json_each(@stableSymbols))))
),
ranked AS (
  SELECT k.*, row_number() OVER (PARTITION BY k.base ORDER BY k.liq DESC, k.last_ts DESC, k.address) AS rn FROM kept k
),
agg AS (
  SELECT r.base AS address,
         MAX(CASE WHEN r.rn = 1 THEN r.address END) AS primary_pool,
         nest_seq_sum(r.vol_usd ORDER BY r.last_ts DESC, r.address) AS volume_24h_usd,
         nest_seq_sum(r.vol_native ORDER BY r.last_ts DESC, r.address) AS volume_24h_native,
         CAST(SUM(r.txns) AS INTEGER) AS txns_24h,
         MAX(CASE WHEN r.rn = 1 THEN r.chg END) AS price_change_24h,
         nest_seq_sum(r.liq ORDER BY r.last_ts DESC, r.address) AS liq_sum,
         nest_seq_sum(r.liq_native ORDER BY r.last_ts DESC, r.address) AS liq_native_sum,
         COUNT(*) AS pair_count,
         CASE WHEN MAX(r.last_ts) > 0 THEN MAX(r.last_ts) ELSE 0 END AS last_ts
  FROM ranked r GROUP BY r.base
)
SELECT address, primary_pool AS primaryPool, volume_24h_usd AS volume24hUsd, volume_24h_native AS volume24hNative,
       txns_24h AS txns24h, price_change_24h AS priceChange24h,
       CASE WHEN liq_sum > 0 THEN liq_native_sum * @ethUsd END AS liquidityUsd,
       CASE WHEN liq_sum > 0 THEN liq_native_sum END AS liquidityNative,
       pair_count AS pairCount, last_ts AS lastTs, @now AS updatedAt
FROM agg ORDER BY address`;

/** guard #2 input on SQLite: any pair quoted in a listed asset? (@quotes = JSON array) */
export const SQLITE_HAS_CANDIDATES = `SELECT EXISTS (SELECT 1 FROM pairs WHERE token0 IN (SELECT value FROM json_each(@quotes)) OR token1 IN (SELECT value FROM json_each(@quotes))) AS h`;

/**
 * SQLite twin of the Postgres statement's `rate` CTE (and of replaceAll's rate
 * write on both dialects): the rate travels as JS text (String(n) is the
 * shortest exact form) with the writer's own stamp (@at: the now its rows
 * carry), and is read back through nest_listings_rate / nest_listings_rate_at,
 * never CAST — SQLite's text→REAL conversion is not guaranteed correctly rounded.
 */
export const SQLITE_LISTINGS_RATE_UPSERT = `INSERT INTO meta (key, value)
  VALUES ('${LISTINGS_ETH_USD_KEY}', @rate || '@' || CAST(@at AS INTEGER))
  ON CONFLICT(key) DO UPDATE SET value = excluded.value`;

/** Postgres rate write for replaceAll: $1 = eth_usd float8, $2 = the stamp (the now its rows carry). */
export const PG_LISTINGS_RATE_UPSERT = `INSERT INTO dex_meta (key, value)
  VALUES ('${LISTINGS_ETH_USD_KEY}', ${pgListingsRateValue("$1", "$2")})
  ON CONFLICT (key) DO UPDATE SET
    value = EXCLUDED.value`;

// ---------------------------------------------------------------------------
// Read-time USD liquidity
// ---------------------------------------------------------------------------

/**
 * The recorded rate and its stamp, read ONCE per reader statement (a
 * materialized CTE behind the two InitPlans of {@link LISTING_LIQUIDITY_USD_PG}),
 * and only when usable. Every cast runs on input the nested CASE already
 * validated — the shape regex, then pg_input_is_valid (Postgres 16+), then the
 * arithmetic bounds and the garbage-only future bound — so no recorded value
 * can make a listing read raise. A missing or unusable value yields no row,
 * and every reader then serves the stored liquidity_usd.
 */
export const LISTING_RATE_CTE_PG = `WITH listings_rate AS MATERIALIZED (
  SELECT split_part(value, '@', 1)::float8 AS rate, split_part(value, '@', 2)::bigint AS at
  FROM dex_meta
  WHERE key = '${LISTINGS_ETH_USD_KEY}'
    AND CASE WHEN value ~ '${LISTINGS_RATE_VALUE_PATTERN}' THEN
          CASE WHEN pg_input_is_valid(split_part(value, '@', 1), 'float8') THEN
            split_part(value, '@', 1)::float8 BETWEEN ${LISTINGS_RATE_MIN}::float8 AND ${LISTINGS_RATE_MAX}::float8
            AND split_part(value, '@', 2)::bigint
                <= floor(extract(epoch FROM now()))::bigint + ${LISTINGS_STAMP_MAX_FUTURE_SEC}
          END
        END
)`;

/**
 * The `liquidityUsd` every listing reader returns (behind
 * {@link LISTING_RATE_CTE_PG}): liquidity_native × the recorded rate for a row
 * no writer has touched since the rate was stamped — updated_at <= stamp; the
 * stamping statement's own rows carry updated_at = stamp exactly — and the
 * row's STORED liquidity_usd otherwise (no native value, no usable stamp, or a
 * later write). At the rate of the rebuild that last wrote a row this is the
 * very double stored in that row's liquidity_usd, and it equals what the
 * pre-2026-10-06 rebuild stored up to the summation-order ULP in the header.
 *
 * Per row, on purpose:
 *  - a pre-change writer (an indexer rolled back alone, or a deploy whose
 *    nodebox step failed) compares USD, so it rewrites — and re-dates — every
 *    row its rate tick or a reserve move touches, and those rows serve the
 *    fresh liquidity_usd it wrote at once; rows it never touched still hold a
 *    current native value and read native × the stamped rate. Nothing is ever
 *    frozen at the switch, and when the native writer returns, its re-stamp
 *    covers everything again;
 *  - no age limit: while the degraded-pricing guard skips rebuilds (node
 *    frozen or deep in catch-up, sometimes for days) nothing writes, every row
 *    keeps reading native × the last good rate — one uniform rate, as before
 *    the native column — instead of each row's own last-change rate.
 * A rebuild that writes native NULL also writes liquidity_usd NULL, so the
 * fallback never resurrects a dead number. Only the writer's clock is
 * involved; should it step back by more than a cycle, rows the previous
 * rebuild wrote read their stored USD (that rebuild's rate) until they are
 * rewritten or the clock passes their updated_at again.
 */
export const LISTING_LIQUIDITY_USD_PG = `CASE WHEN liquidity_native IS NOT NULL
              AND updated_at <= (SELECT at FROM listings_rate)
             THEN liquidity_native * (SELECT rate FROM listings_rate)
             ELSE liquidity_usd END`;

/**
 * SQLite twin of {@link LISTING_LIQUIDITY_USD_PG}, the identical rule:
 * nest_listings_rate / nest_listings_rate_at are {@link usableListingsStamp}
 * handed SQLite's clock (uncorrelated subqueries: evaluated once per statement).
 */
export const LISTING_LIQUIDITY_USD_SQLITE = `CASE WHEN liquidity_native IS NOT NULL
              AND updated_at <= (SELECT nest_listings_rate_at(value, CAST(strftime('%s', 'now') AS INTEGER))
                                 FROM meta WHERE key = '${LISTINGS_ETH_USD_KEY}')
             THEN liquidity_native * (SELECT nest_listings_rate(value, CAST(strftime('%s', 'now') AS INTEGER))
                                      FROM meta WHERE key = '${LISTINGS_ETH_USD_KEY}')
             ELSE liquidity_usd END`;

/**
 * The liquidity sort, both dialects. Native first (the USD order under one
 * rate once natives are filled), stored USD breaking ties and ordering the
 * rows whose native is still NULL. NULLS LAST on both keys: Postgres's DESC
 * default is NULLS FIRST, which would lift any native-less row (an old
 * writer's inserts during a rollback, or every row before the first rebuild)
 * into the screener's most visible slots; SQLite already sorts NULLs last
 * under DESC, so this also aligns the two. Postgres reads it through
 * idx_token_listings_liquidity_native (liquidity_native DESC NULLS LAST).
 */
export const LISTING_LIQUIDITY_ORDER = "liquidity_native DESC NULLS LAST, liquidity_usd DESC NULLS LAST";

// ---------------------------------------------------------------------------
// Parameter helpers
// ---------------------------------------------------------------------------

/**
 * rawToNumber throws (→ 0) for decimals that are not an integer in 0..80
 * (ethers: 'underflow' / 'invalid FixedNumber decimals'). null here makes the
 * SQL's liquidity CASE yield 0 everywhere — the same outcome for every pair.
 */
export function sanitizeWethDecimals(d: number): number | null {
  return Number.isInteger(d) && d >= 0 && d <= 80 ? d : null;
}

/**
 * Conservative digit-count pre-filter: a WETH reserve string with fewer than
 * the returned number of digits can NEVER clear the liquidity floor, so the
 * statement may skip its conversion (liquidity 0, which the floor drops —
 * exactly what the real value would have done).
 *
 * PROOF. Let t = (minLiq / (2·ethUsd)) · 10^dec be the raw value whose
 * liquidity is exactly minLiq, and n = floor(log10 t) − 1. A raw with fewer
 * than n digits is < 10^(n−1) = 10^(floor(log10 t) − 2) ≤ t/100, so its
 * liquidity ≤ minLiq/100 < minLiq — strictly conservative. The 100× margin
 * absorbs every float rounding in the conversion and the two products, so
 * the result set never changes; the filter only saves work. 0 disables it
 * (a floor of 0 keeps zero-liquidity pairs exactly like the JS does).
 *
 * Production value 14 (floor 50, rate ~2695, 18 decimals): skips 468,578 of
 * 1,025,122 conversions (436,648 of them the literal '0').
 */
export function lengthPrefilterDigits(minLiq: number, ethUsd: number | null, dec: number | null): number {
  if (ethUsd === null || !(ethUsd > 0) || !(minLiq > 0) || dec === null) return 0;
  const t = (minLiq / (2 * ethUsd)) * 10 ** dec;
  if (!Number.isFinite(t) || t < 100) return 0;
  return Math.max(0, Math.floor(Math.log10(t)) - 1);
}

/** Postgres positional parameters, $1..$11 in the order the texts document. */
export function bindPgListingRebuild(p: TokenListingRebuildParams): unknown[] {
  const weth = p.wrappedNative.toLowerCase();
  const quotes = p.listedQuotes.map((q) => q.toLowerCase());
  const dec = sanitizeWethDecimals(p.wethDecimals);
  return [
    weth,
    quotes,
    quotes.includes(weth),
    p.excludeStableBases,
    p.stableAddresses.map((a) => a.toLowerCase()),
    p.stableSymbols.map((s) => s.toUpperCase()),
    p.ethUsd,
    p.minLiquidityUsd,
    dec,
    lengthPrefilterDigits(p.minLiquidityUsd, p.ethUsd, dec),
    p.now,
  ];
}

/**
 * SQLite named parameters. Arrays travel as JSON text (json_each unpacks
 * them); booleans MUST be 1/0; every @name in the text must be bound or
 * better-sqlite3 throws.
 */
export function bindSqliteListingRebuild(p: TokenListingRebuildParams): Record<string, unknown> {
  const weth = p.wrappedNative.toLowerCase();
  const quotes = p.listedQuotes.map((q) => q.toLowerCase());
  const dec = sanitizeWethDecimals(p.wethDecimals);
  return {
    weth,
    quotes: JSON.stringify(quotes),
    wInQuotes: quotes.includes(weth) ? 1 : 0,
    excludeStable: p.excludeStableBases ? 1 : 0,
    stableAddrs: JSON.stringify(p.stableAddresses.map((a) => a.toLowerCase())),
    stableSymbols: JSON.stringify(p.stableSymbols.map((s) => s.toUpperCase())),
    ethUsd: p.ethUsd,
    minLiq: p.minLiquidityUsd,
    wethDecimals: dec,
    minLen: lengthPrefilterDigits(p.minLiquidityUsd, p.ethUsd, dec),
    now: p.now,
  };
}
