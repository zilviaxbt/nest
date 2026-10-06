#!/usr/bin/env node
/**
 * READ-ONLY production parity check for the SQL-side token_listings rebuild
 * (backend/src/database/repositories/listingRebuildSql.ts) against the
 * reference JS fold (backend/src/services/tokenListingLegacy.ts).
 *
 * Unlike the other operator scripts this one imports from dist/ on purpose:
 * the parity oracle must be the EXACT shipped code, not a mirror of it. Build
 * first (`npm run build`), then:
 *
 *   node --max-old-space-size=8192 scripts/listing-parity-check.mjs [--eth-usd=N] [--probe=5000]
 *
 * What it does, all without a single write or DDL:
 *   1. loads config + repos exactly as the app does (migrate:false, 2 conns);
 *   2. ethUsd = PriceService.getNativeUsd(), or --eth-usd=N (use ~3000 while
 *      the node is frozen and every reference pool is stale);
 *   3. stats = pairHourly.materialized24h() — the SAME pair_stats_24h table the
 *      SQL reads (NOT rolling24h, which would race the indexer's refresh);
 *      steps 3–5 run on ONE pinned client under REPEATABLE READ READ ONLY, so
 *      both sides see the same snapshot — the first run (2026-09-30) took the
 *      JS side 30 s before the SQL side while the gap replayer was rewriting
 *      reserves/last_ts, and 93 "mismatches" were exactly those live writes;
 *   4. JS side: listablePairs UNCAPPED (limit 1e7, so the pairs today's capped
 *      loop never saw are on both sides) → tokens.getMany → legacyListingRows;
 *   5. SQL side: tokenListings.computeRows(params) (timed);
 *   6. compares every column with Object.is, reporting primary_pool ties on
 *      equal (liquidity, last_ts) separately (the one documented divergence);
 *   7. probes the reserve→float8 conversion fragment on random + binary-
 *      midpoint raws against rawToNumber.
 * Exit 1 on any mismatch outside the documented tie case. Prints no secrets.
 */

import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dist = (p) => path.join(__dirname, "..", "dist", p);

const { loadConfig } = await import(dist("config/env.js"));
const { PgDatabase } = await import(dist("database/PgDatabase.js"));
const { Database } = await import(dist("database/Database.js"));
const { createPgDexRepositories } = await import(dist("database/repositories/PgDexRepositories.js"));
const { PriceService, STABLE_SYMBOLS } = await import(dist("pricing/PriceService.js"));
const { legacyListingRows } = await import(dist("services/tokenListingLegacy.js"));
const { rawToNumber } = await import(dist("utils/decimal.js"));
const { bindPgListingRebuild } = await import(dist("database/repositories/listingRebuildSql.js"));

const args = process.argv.slice(2);
const flag = (name) => {
  const hit = args.find((a) => a.startsWith(`${name}=`));
  return hit ? hit.slice(name.length + 1) : undefined;
};
const ETH_USD_OVERRIDE = flag("--eth-usd") !== undefined ? Number(flag("--eth-usd")) : null;
const PROBE_N = Number(flag("--probe") ?? "5000");

const logger = {
  level: "warn",
  debug() {},
  info() {},
  warn(m, meta) {
    console.error("[warn]", m, meta ?? "");
  },
  error(m, meta) {
    console.error("[error]", m, meta ?? "");
  },
  child() {
    return logger;
  },
};

const { config } = loadConfig();
if (!config.dexDatabaseUrl) throw new Error("DEX_DATABASE_URL not set");
const dex = config.dex;

const pg = new PgDatabase(config.dexDatabaseUrl, logger, {
  migrate: false,
  schemaFile: "schema-dex.sql",
  maxConnections: 2,
});
const sqlite = new Database(":memory:", logger);
const poolRepos = createPgDexRepositories(pg, sqlite);

const t0 = Date.now();
const log = (m, extra = {}) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${m}`, extra);

try {
  const wnative = dex.wrappedNative.toLowerCase();
  const listedQuotes = new Set(dex.listedQuotes.map((q) => q.toLowerCase()));
  const quotes = listedQuotes.size > 0 ? [...listedQuotes] : [wnative];
  const stableAddresses = dex.stablecoins.map((s) => s.toLowerCase());
  const configuredStable = new Set(stableAddresses);

  // 2. the rate
  let ethUsd;
  if (ETH_USD_OVERRIDE !== null) {
    ethUsd = ETH_USD_OVERRIDE;
    log("using --eth-usd override", { ethUsd });
  } else {
    const price = new PriceService(poolRepos.pairs, poolRepos.tokens, dex);
    ethUsd = await price.getNativeUsd();
    log("PriceService.getNativeUsd()", { ethUsd });
    if (ethUsd === null && dex.minListingLiquidityUsd > 0) {
      console.log("No ETH/USD reference (node frozen?) — the service would skip; rerun with --eth-usd=N");
      process.exit(2);
    }
  }
  const now = Math.floor(Date.now() / 1000);

  // Steps 3–5 on ONE pinned client in a read-only snapshot transaction: the
  // live indexer (gap replay included) keeps rewriting pairs.reserve*/last_ts,
  // so two separate reads 30 s apart are two different markets.
  const snap = await pg.withTransaction(async (exec) => {
    await exec.query(`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`);
    const repos = createPgDexRepositories({ exec, withTransaction: (fn) => fn(exec) }, sqlite);

    // 3. the window snapshot both sides read
    const stats = await repos.pairHourly.materialized24h();
    log("pair_stats_24h loaded", { pairs: stats.size });

    // 4. JS side, uncapped
    const seen = new Set();
    const pairs = [];
    for (const quote of quotes) {
      const rows = await repos.pairs.listByQuote(quote, 10_000_000);
      for (const p of rows) {
        if (seen.has(p.address)) continue;
        seen.add(p.address);
        pairs.push(p);
      }
    }
    log("candidate pairs loaded (uncapped)", { pairs: pairs.length });
    const tokenAddrs = new Set();
    for (const p of pairs) {
      tokenAddrs.add(p.token0);
      tokenAddrs.add(p.token1);
    }
    const tokens = await repos.tokens.getMany([...tokenAddrs]);
    log("tokens loaded", { tokens: tokens.size, distinct: tokenAddrs.size });
    const wethDecimals = tokens.get(wnative)?.decimals ?? 18;

    // PriceService.isStable's exact decision, over the batch (memo-free).
    const isStablecoin = async (a) => {
      if (configuredStable.has(a)) return true;
      const row = tokens.get(a) ?? (await repos.tokens.get(a));
      if (!row) return false;
      const sym = row.symbol?.toUpperCase();
      return sym ? STABLE_SYMBOLS.has(sym) : false;
    };
    const tJs = Date.now();
    const jsRows = await legacyListingRows({
      pairs,
      tokens,
      stats,
      ethUsd,
      now,
      wnative,
      listedQuotes,
      excludeStableBases: dex.excludeStableBases,
      isStablecoin,
      getToken: (a) => repos.tokens.get(a),
      minListingLiquidityUsd: dex.minListingLiquidityUsd,
    });
    log("JS reference rows", { rows: jsRows.length, ms: Date.now() - tJs });

    // 5. SQL side
    const params = {
      wrappedNative: wnative,
      listedQuotes: quotes,
      excludeStableBases: dex.excludeStableBases,
      stableAddresses,
      stableSymbols: [...STABLE_SYMBOLS],
      ethUsd,
      minLiquidityUsd: dex.minListingLiquidityUsd,
      wethDecimals,
      now,
    };
    const tSql = Date.now();
    const sqlRows = await repos.tokenListings.computeRows(params);
    const sqlMs = Date.now() - tSql;
    log("SQL computeRows", { rows: sqlRows.length, ms: sqlMs, minLen: bindPgListingRebuild(params)[9] });
    return { pairs, jsRows, sqlRows, sqlMs, wethDecimals };
  });
  const { pairs, jsRows, sqlRows, sqlMs, wethDecimals } = snap;

  // 6. compare
  const cols = [
    "primaryPool",
    "volume24hUsd",
    "volume24hNative",
    "txns24h",
    "priceChange24h",
    "liquidityUsd",
    "liquidityNative",
    "pairCount",
    "lastTs",
  ];
  const jsBy = new Map(jsRows.map((r) => [r.address, r]));
  const sqlBy = new Map(sqlRows.map((r) => [r.address, r]));
  const onlyJs = [...jsBy.keys()].filter((a) => !sqlBy.has(a));
  const onlySql = [...sqlBy.keys()].filter((a) => !jsBy.has(a));
  const diffs = Object.fromEntries(cols.map((c) => [c, []]));
  let tieDivergences = 0;
  // The three float sums may differ by an ULP when a base has pairs sharing a
  // last_ts: the JS adds them in the driver's arbitrary tie order, the SQL in
  // address order. Documented incidental (spec §14); reported, not failed.
  const SUM_COLS = new Set(["volume24hUsd", "volume24hNative", "liquidityUsd", "liquidityNative"]);
  const ulpSumDiffs = [];
  const isUlpLevel = (x, y) =>
    typeof x === "number" && typeof y === "number" && Math.abs(x - y) <= 4 * Number.EPSILON * Math.abs(x);
  const pairByAddr = new Map(pairs.map((p) => [p.address, p]));
  const liqOf = (p) => {
    if (!p) return NaN;
    const raw = p.token0 === wnative ? p.reserve0 : p.reserve1;
    return rawToNumber(raw, wethDecimals) * 2 * ethUsd;
  };
  for (const [addr, a] of jsBy) {
    const b = sqlBy.get(addr);
    if (!b) continue;
    for (const c of cols) {
      if (Object.is(a[c], b[c])) continue;
      if (c === "primaryPool") {
        const pa = pairByAddr.get(a.primaryPool);
        const pb = pairByAddr.get(b.primaryPool);
        if (pa && pb && liqOf(pa) === liqOf(pb) && pa.lastTs === pb.lastTs) {
          tieDivergences++;
          continue;
        }
      }
      if (c === "priceChange24h" && a.primaryPool !== b.primaryPool) continue; // follows the tie
      if (SUM_COLS.has(c) && isUlpLevel(a[c], b[c])) {
        ulpSumDiffs.push({ address: addr, column: c, js: a[c], sql: b[c], pairCount: a.pairCount });
        continue;
      }
      diffs[c].push({ address: addr, js: a[c], sql: b[c] });
    }
  }

  console.log("\n=== PARITY SUMMARY ===");
  console.log({
    jsRows: jsRows.length,
    sqlRows: sqlRows.length,
    onlyJs: onlyJs.length,
    onlySql: onlySql.length,
    primaryPoolTiesResolvedByAddress: tieDivergences,
    ulpLevelSumDiffsOnLastTsTies: ulpSumDiffs.length,
    sqlStatementMs: sqlMs,
    ethUsd,
    wethDecimals,
    candidatePairs: pairs.length,
  });
  let bad = onlyJs.length + onlySql.length;
  for (const c of cols) {
    console.log(`${c}: ${diffs[c].length} mismatches`);
    for (const d of diffs[c].slice(0, 10)) console.log("   ", d);
    bad += diffs[c].length;
  }
  for (const a of onlyJs.slice(0, 10)) console.log("only JS:", a);
  for (const a of onlySql.slice(0, 10)) console.log("only SQL:", a);
  for (const d of ulpSumDiffs.slice(0, 10)) console.log("ulp-level sum diff (incidental):", d);

  // 7. conversion fragment probe (the ELSE branch of the liquidity CASE, verbatim)
  const splice = `(CASE WHEN $2::int = 0 THEN r
                       WHEN length(r) > $2::int
                         THEN left(r, -($2::int)) || '.' || right(r, $2::int)
                       ELSE '0.' || lpad(r, $2::int, '0')
                  END)::float8`;
  let s = 0x9e3779b9;
  const rand = () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const raws = [];
  for (let i = 0; i < PROBE_N; i++) {
    const len = 1 + Math.floor(rand() * 40);
    let r = String(1 + Math.floor(rand() * 9));
    while (r.length < len) r += String(Math.floor(rand() * 10));
    raws.push(r);
  }
  for (let k = 1; k <= 120; k++) {
    const mid = (2n ** BigInt(k) + 2n ** BigInt(Math.max(k - 53, 0))) * 10n ** 18n;
    for (const d of [-1n, 0n, 1n]) raws.push((mid + d).toString());
  }
  let probeBad = 0;
  for (const d of [wethDecimals, 0, 6]) {
    const { rows } = await pg.exec.query(`SELECT r, ${splice} AS v FROM unnest($1::text[]) r`, [raws, d]);
    for (const row of rows) {
      const want = rawToNumber(row.r, d);
      if (!Object.is(Number(row.v), want)) {
        probeBad++;
        if (probeBad <= 10) console.log("fragment mismatch", { raw: row.r, d, sql: row.v, js: want });
      }
    }
  }
  console.log(`conversion fragment probe: ${raws.length} raws × 3 decimals → ${probeBad} mismatches`);
  bad += probeBad;

  console.log(bad === 0 ? "\nPARITY OK" : `\nPARITY FAILED (${bad} mismatches)`);
  process.exitCode = bad === 0 ? 0 : 1;
} finally {
  await pg.pool.end();
  sqlite.close?.();
}
