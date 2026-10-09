import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { beforeAll, describe, expect, it } from "vitest";

import { FINE_CANDLE_INTERVALS, PERSISTED_CANDLE_INTERVALS } from "../database/repositories/CandleRepository";
import {
  DEX_LIVE_LAG_RESUME_BLOCKS,
  DEX_LIVE_LAG_YIELD_BLOCKS,
  META_DEX_LAST_BLOCK,
} from "../indexer/dexLivePriority";
import { EXPLORER_LAG_RESUME_BLOCKS, EXPLORER_LAG_YIELD_BLOCKS } from "../indexer/explorerLagGate";
import { META_EXPLORER_LAST_BLOCK } from "../indexers/core/CoreIndexer";
import { RECONCILE_HIGH_MARGIN_BLOCKS } from "../indexers/v4/V4SwapReconciler";
import type { CandleBucketDelta, PairHourlyDelta } from "../interfaces";
import { CandleRollupService } from "../services/CandleRollupService";
import { TraderRollupService } from "../services/TraderRollupService";
import { VolumeRollupService } from "../services/VolumeRollupService";
import { makeEnv } from "../test/kit";
import type { Pair, Swap, Token } from "../types";
import {
  HISTORICAL_RATE_MAX_AGE_SEC,
  HISTORICAL_RATE_MIN_NATIVE,
  HISTORICAL_RATE_SAMPLE,
  HistoricalNativeUsd,
} from "./HistoricalNativeUsd";
import { KNOWN_NATIVE_USD_V4_POOLS, KNOWN_STABLECOIN_ADDRESSES, PriceService } from "./PriceService";

/*
 * scripts/revalue-null-usd.mjs is a standalone operator script (no imports
 * from src/). It runs its CLI only when executed, so this suite imports it and
 * (a) pins every constant and statement it mirrors against the source it
 * mirrors, (b) checks its pure pieces against the app's own code on the same
 * inputs (PriceService.valueSwap, HistoricalNativeUsd.ratesAt, the three live
 * rollups and the SQLite twin of the guarded candle upsert), and (c) drives
 * run() and runUndo() against an in-memory fake of every statement they issue,
 * with transactions that roll back and a read-only session that refuses
 * writes. No database and no node are within reach. Every SQL statement was
 * also planned on the box with EXPLAIN (no ANALYZE) in a read-only session.
 */
const BACKEND = join(__dirname, "..", "..");
const SCRIPT = join(BACKEND, "scripts", "revalue-null-usd.mjs");

/** The script module (plain ESM, untyped). */
let m: any;
beforeAll(async () => {
  m = await import(pathToFileURL(SCRIPT).href);
});

const WETH = "0x0bd7d308f8e1639fab988df18a8011f41eacad73";
const USDG = "0x5fc5360d0400a0fd4f2af552add042d716f1d168";
const POOL = "0xbac3aa3b91584a53a579b3c999a56756e954e592";
const X = "0x1000000000000000000000000000000000000001";
const Y = "0xf000000000000000000000000000000000000002";
/** A v4 X/WETH pool: WETH is token1, so the base is token0. */
const P_XW = "0xa000000000000000000000000000000000000001";
/** A v4 WETH/Y pool: WETH is token0, so the base is token1. */
const P_WY = "0xa000000000000000000000000000000000000002";
/** X/USDG: no WETH, never a target. */
const P_XU = "0xa000000000000000000000000000000000000003";
const ALICE = "0xa11ce00000000000000000000000000000000001";
const BOB = "0xb0b0000000000000000000000000000000000002";

const sec = (iso: string) => Date.parse(iso) / 1000;
const iso = (ts: number) => new Date(ts * 1000).toISOString();
/** The run's wall clock: 2026-10-08 12:00Z, outside the dump window. */
const NOW_ISO = "2026-10-08T12:00:00Z";
/** The live tail's newest swap, a minute before the clock (on the box, the watermark block's own ts). */
const LIVE_TS = sec(NOW_ISO) - 60;
/** LIVE CANDLES: a target waits until it is a day (the longest bucket) and an hour older than LIVE_TS. */
const LIVE_CUT = 86_400 + 3_600;
/** The store floor: the earliest swap kept (45 days before 2026-10-08 10:36Z). */
const FLOOR_TS = sec("2026-08-24T10:36:09Z");
/** A replayed swap older than the 30-day fine-candle retention. */
const T_OLD = sec("2026-09-05T12:00:00Z");
/** W2, replayed since #115 (review b2r2l1-1: W1's prices were checked against a later pool, like any replay's). */
const T1 = sec("2026-09-27T12:00:00Z");
/** Three hours on, at another rate. */
const T2 = T1 + 3 * 3_600;
/** A day on: no reference trade within 900 s. */
const T3 = T1 + 86_400;
/**
 * The block at FLOOR_TS, placed so the fixture's blocks sit where the chain's
 * do: W1's first block (63,924,933) falls at 09-15 20:07Z, so T_OLD (a 09-05
 * replay) lies below W1, and T1..T3 lie above W2's first block (71,826,487).
 */
const BLOCK0 = 44_574_423;
/** ~10 blocks a second, like the chain. */
const blockAt = (ts: number, k = 0) => BLOCK0 + (ts - FLOOR_TS) * 10 + k;
const HEAD = blockAt(sec(NOW_ISO));

const norm = (sql: string) => sql.trim().replace(/\s+/g, " ");
const notDistinct = (a: unknown, b: unknown) => (a === null && b === null) || a === b;
const eq = (a: unknown, b: unknown) => a !== null && b !== null && a === b;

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
interface ArchiveRow {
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
}
interface CandleRow {
  pair: string;
  interval_sec: number;
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  open_block: number | null;
  open_log_index: number | null;
  close_block: number | null;
  close_log_index: number | null;
}
interface State {
  pairs: Map<string, { version: string; token0: string; token1: string }>;
  swaps: Map<string, SwapRow>;
  archive: Map<string, ArchiveRow>;
  hourly: Map<string, { pair: string; hour: number; volume_usd: number }>;
  traders: Map<string, { pair: string; trader: string; buy_volume_usd: number; sell_volume_usd: number }>;
  candles: Map<string, CandleRow>;
  gaps: Array<{ from_block: number; to_block: number }>;
  dexMeta: Map<string, string>;
  meta: Map<string, string>;
}
type Result = { rows: Record<string, unknown>[]; rowCount: number };

const archiveKey = (tx: string, log: number) => `${tx}|${log}`;
const candleKey = (pair: string, interval: number, time: number) => `${pair}|${interval}|${time}`;

/**
 * Every statement run() and runUndo() issue, answered from memory with
 * node-pg's result shapes (BIGINT columns come back as strings). Writes follow
 * Postgres: an UPDATE ... FROM touches a row once however many input rows
 * match it (a duplicate key in a rollup's input is refused here, since
 * Postgres would silently drop it), ON CONFLICT refuses a key twice, a
 * read-only session refuses every write, and ROLLBACK restores the state at
 * BEGIN.
 */
class FakeDb {
  public state: State = {
    pairs: new Map(),
    swaps: new Map(),
    archive: new Map(),
    hourly: new Map(),
    traders: new Map(),
    candles: new Map(),
    gaps: [],
    dexMeta: new Map(),
    meta: new Map(),
  };
  public readonly statements: string[] = [];
  /** Statement names (the keys of the script's SQL) in issue order, with BEGIN/COMMIT/ROLLBACK. */
  public readonly names: string[] = [];
  /** Runs before a named statement: a concurrent writer, an injected failure, the pruner. */
  public before?: (name: string, params: any[]) => void;
  public readOnly = false;
  /** The server's WAL position: each read finds 1 MB more written. */
  public walMb = 0x10;
  private snapshot: State | null = null;
  private routes: Map<string, string> | null = null;

  async query(text: string, params: any[] = []): Promise<Result> {
    const sql = norm(text);
    this.statements.push(sql);
    const none = { rows: [], rowCount: 0 };
    if (sql.startsWith("SET ")) {
      if (sql === "SET default_transaction_read_only = on") this.readOnly = true;
      return none;
    }
    if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
      this.names.push(sql);
      if (sql === "BEGIN") this.snapshot = structuredClone(this.state);
      else if (sql === "ROLLBACK" && this.snapshot) this.state = this.snapshot;
      if (sql !== "BEGIN") this.snapshot = null;
      return none;
    }
    if (sql === "SELECT value FROM dex_meta WHERE key = $1" || sql === "SELECT value FROM meta WHERE key = $1") {
      const v = (sql.includes("dex_meta") ? this.state.dexMeta : this.state.meta).get(params[0]);
      return { rows: v === undefined ? [] : [{ value: v }], rowCount: v === undefined ? 0 : 1 };
    }
    if (!this.routes) this.routes = new Map(Object.entries(m.SQL as Record<string, string>).map(([k, v]) => [norm(v), k]));
    const name = this.routes.get(sql);
    if (!name) throw new Error(`unexpected statement: ${sql}`);
    this.names.push(name);
    this.before?.(name, params);
    const writes = name.startsWith("UPDATE") || name.startsWith("UPSERT") || name.startsWith("UNDO_") && name !== "UNDO_PROBE" || name.startsWith("REBUILD");
    if (writes && this.readOnly) throw new Error(`cannot execute ${name} in a read-only transaction`);
    const handler = (this as any)[`on_${name}`] as (p: any[]) => Result;
    return handler.call(this, params);
  }

  // ------------------------------- reads -------------------------------

  on_POOL([address]: any[]): Result {
    const p = this.state.pairs.get(address);
    return { rows: p ? [p] : [], rowCount: p ? 1 : 0 };
  }
  on_WAL_LSN(): Result {
    this.walMb += 1;
    return { rows: [{ lsn: `1/${(this.walMb * 0x100000).toString(16).toUpperCase()}` }], rowCount: 1 };
  }
  on_TOP(): Result {
    const blocks = [...this.state.swaps.values()].map((s) => s.block);
    return { rows: [{ hi: blocks.length ? String(Math.max(...blocks)) : null }], rowCount: 1 };
  }
  on_FLOOR(): Result {
    const ts = [...this.state.swaps.values()].map((s) => s.ts);
    return { rows: [{ floor: ts.length ? String(Math.min(...ts)) : null }], rowCount: 1 };
  }
  on_NEWEST(): Result {
    const ts = [...this.state.swaps.values()].map((s) => s.ts);
    return { rows: [{ newest: ts.length ? String(Math.max(...ts)) : null }], rowCount: 1 };
  }
  on_FIRST_BLOCK_AT([atTs]: any[]): Result {
    const at = [...this.state.swaps.values()].filter((s) => s.ts >= atTs);
    if (at.length === 0) return { rows: [{ block: null }], rowCount: 1 };
    const t = Math.min(...at.map((s) => s.ts));
    const block = Math.min(...at.filter((s) => s.ts === t).map((s) => s.block));
    return { rows: [{ block: String(block) }], rowCount: 1 };
  }
  on_TARGETS([lo, hi, weth]: any[]): Result {
    const rows = [];
    for (const s of this.state.swaps.values()) {
      if (s.block < lo || s.block > hi || s.amount_usd !== null) continue;
      const p = this.state.pairs.get(s.pair);
      if (!p || (p.token0 !== weth && p.token1 !== weth)) continue;
      rows.push({ ...s, block: String(s.block), ts: String(s.ts), token0: p.token0, token1: p.token1, version: p.version });
    }
    // Postgres promises no order: hand them back reversed.
    return { rows: rows.reverse(), rowCount: rows.length };
  }
  on_GAPS([lo, hi]: any[]): Result {
    const rows = this.state.gaps
      .filter((g) => g.to_block >= lo && g.from_block <= hi)
      .map((g) => ({ from_block: String(g.from_block), to_block: String(g.to_block) }));
    return { rows, rowCount: rows.length };
  }
  on_TRAIL([pair, lookback, from, to, minNative, before, limit]: any[]): Result {
    const ok = (s: SwapRow) => s.pair === pair && s.price !== null && s.price > 0 && (s.amount_native ?? -1) >= minNative;
    const all = [...this.state.swaps.values()].filter(ok);
    const desc = (a: SwapRow, b: SwapRow) => b.ts - a.ts || b.block - a.block || b.log_index - a.log_index;
    const leg0 = all.filter((s) => s.ts >= lookback && s.ts < from).sort(desc).slice(0, before);
    const leg1 = all.filter((s) => s.ts >= from && s.ts <= to).sort((a, b) => -desc(a, b)).slice(0, limit);
    const out = (s: SwapRow, leg: number) => ({ ts: String(s.ts), block: String(s.block), log_index: s.log_index, price: s.price, leg });
    // UNION ALL promises no order across legs either: the span first.
    const rows = [...leg1.map((s) => out(s, 1)), ...leg0.map((s) => out(s, 0))];
    return { rows, rowCount: rows.length };
  }
  on_UNDO_PROBE([ids, pairs, usd, price, blocks, logs]: any[]): Result {
    let swaps = 0;
    let archive = 0;
    (ids as string[]).forEach((id, i) => {
      const s = this.state.swaps.get(id);
      if (s && s.pair === pairs[i] && notDistinct(s.amount_usd, usd[i]) && notDistinct(s.price_usd, price[i])) swaps++;
      const a = [...this.state.archive.values()].find((r) => r.block === blocks[i] && r.log_index === logs[i] && r.pair === pairs[i]);
      if (a && notDistinct(a.amount_usd, usd[i]) && notDistinct(a.price_usd, price[i])) archive++;
    });
    return { rows: [{ swaps: String(swaps), archive: String(archive) }], rowCount: 1 };
  }

  // ------------------------------- writes ------------------------------

  on_UPDATE_SWAPS([ids, usd, pusd, native, price]: any[]): Result {
    const rows: Record<string, unknown>[] = [];
    const seen = new Set<string>();
    (ids as string[]).forEach((id, i) => {
      const s = this.state.swaps.get(id);
      if (!s || seen.has(id)) return;
      if (s.amount_usd !== null || s.price_usd !== null) return;
      if (!eq(s.amount_native, native[i]) || !notDistinct(s.price, price[i])) return;
      seen.add(id);
      s.amount_usd = usd[i];
      s.price_usd = pusd[i];
      rows.push({ id });
    });
    return { rows, rowCount: rows.length };
  }
  on_UPDATE_ARCHIVE([txs, logs, blocks, pairs, usd, pusd, native]: any[]): Result {
    const rows: Record<string, unknown>[] = [];
    (txs as string[]).forEach((tx, i) => {
      const a = this.state.archive.get(archiveKey(tx, logs[i]));
      if (!a || a.block !== blocks[i] || a.pair !== pairs[i]) return;
      if (a.amount_usd !== null || a.price_usd !== null || !notDistinct(a.amount_native, native[i])) return;
      a.amount_usd = usd[i];
      a.price_usd = pusd[i];
      rows.push({ block: String(a.block) });
    });
    return { rows, rowCount: rows.length };
  }
  private refuseDuplicates(keys: string[], what: string): void {
    if (new Set(keys).size !== keys.length) throw new Error(`duplicate key in ${what}: Postgres would apply it once`);
  }
  on_UPDATE_HOURLY([pairs, hours, deltas]: any[]): Result {
    const keys = (pairs as string[]).map((p, i) => `${p}|${hours[i]}`);
    this.refuseDuplicates(keys, "UPDATE_HOURLY");
    const rows: Record<string, unknown>[] = [];
    keys.forEach((k, i) => {
      const h = this.state.hourly.get(k);
      if (!h) return;
      h.volume_usd += deltas[i];
      rows.push({ pair: h.pair });
    });
    return { rows, rowCount: rows.length };
  }
  on_UPDATE_TRADERS([pairs, traders, buys, sells]: any[]): Result {
    const keys = (pairs as string[]).map((p, i) => `${p}|${traders[i]}`);
    this.refuseDuplicates(keys, "UPDATE_TRADERS");
    const rows: Record<string, unknown>[] = [];
    keys.forEach((k, i) => {
      const t = this.state.traders.get(k);
      if (!t) return;
      t.buy_volume_usd += buys[i];
      t.sell_volume_usd += sells[i];
      rows.push({ pair: t.pair });
    });
    return { rows, rowCount: rows.length };
  }
  /** PgCandleRepository.touchMany's ON CONFLICT clause, in memory. */
  on_UPSERT_CANDLES(p: any[]): Result {
    const [pairs, intervals, times, opens, highs, lows, closes, volumes, ob, ol, cb, cl] = p;
    const keys = (pairs as string[]).map((pair, i) => candleKey(pair, intervals[i], times[i]));
    this.refuseDuplicates(keys, "UPSERT_CANDLES (ON CONFLICT DO UPDATE cannot affect a row twice)");
    keys.forEach((k, i) => {
      const c = this.state.candles.get(k);
      if (!c) {
        this.state.candles.set(k, {
          pair: pairs[i],
          interval_sec: intervals[i],
          time: times[i],
          open: opens[i],
          high: highs[i],
          low: lows[i],
          close: closes[i],
          volume: volumes[i],
          open_block: ob[i],
          open_log_index: ol[i],
          close_block: cb[i],
          close_log_index: cl[i],
        });
        return;
      }
      const openEarlier = c.open_block === null || ob[i] < c.open_block || (ob[i] === c.open_block && ol[i] < (c.open_log_index as number));
      const closeLater = c.close_block === null || cb[i] > c.close_block || (cb[i] === c.close_block && cl[i] > (c.close_log_index as number));
      if (openEarlier) Object.assign(c, { open: opens[i], open_block: ob[i], open_log_index: ol[i] });
      c.high = Math.max(c.high, highs[i]);
      c.low = Math.min(c.low, lows[i]);
      if (closeLater) Object.assign(c, { close: closes[i], close_block: cb[i], close_log_index: cl[i] });
      c.volume += volumes[i];
    });
    return { rows: [], rowCount: keys.length };
  }
  on_UNDO_SWAPS([ids, pairs, newUsd, newPrice, oldUsd, oldPrice]: any[]): Result {
    const rows: Record<string, unknown>[] = [];
    const done = new Set<string>();
    (ids as string[]).forEach((id, i) => {
      const s = this.state.swaps.get(id);
      const p = s ? this.state.pairs.get(s.pair) : undefined;
      if (!s || !p || done.has(id) || s.pair !== pairs[i]) return;
      if (!notDistinct(s.amount_usd, newUsd[i]) || !notDistinct(s.price_usd, newPrice[i])) return;
      done.add(id);
      s.amount_usd = oldUsd[i];
      s.price_usd = oldPrice[i];
      rows.push({ ...s, block: String(s.block), ts: String(s.ts), token0: p.token0, token1: p.token1 });
    });
    return { rows, rowCount: rows.length };
  }
  on_UNDO_ARCHIVE([blocks, logs, pairs, newUsd, newPrice, oldUsd, oldPrice]: any[]): Result {
    const rows: Record<string, unknown>[] = [];
    const done = new Set<ArchiveRow>();
    (blocks as number[]).forEach((block, i) => {
      const a = [...this.state.archive.values()].find((r) => r.block === block && r.log_index === logs[i] && r.pair === pairs[i]);
      if (!a || done.has(a)) return;
      if (!notDistinct(a.amount_usd, newUsd[i]) || !notDistinct(a.price_usd, newPrice[i])) return;
      done.add(a);
      a.amount_usd = oldUsd[i];
      a.price_usd = oldPrice[i];
      rows.push({ block: String(a.block) });
    });
    return { rows, rowCount: rows.length };
  }
  private priced(pair: string, time: number, interval: number): SwapRow[] {
    return [...this.state.swaps.values()].filter(
      (s) => s.pair === pair && s.ts >= time && s.ts < time + interval && s.price_usd !== null && s.price_usd > 0 && Number.isFinite(s.price_usd),
    );
  }
  on_REBUILD_DELETE([pairs, times, interval]: any[]): Result {
    let n = 0;
    new Set((pairs as string[]).map((p, i) => `${p}|${times[i]}`)).forEach((pt) => {
      const [pair, time] = [pt.split("|")[0], Number(pt.split("|")[1])];
      const k = candleKey(pair, interval, time);
      if (this.state.candles.has(k) && this.priced(pair, time, interval).length === 0) {
        this.state.candles.delete(k);
        n++;
      }
    });
    return { rows: [], rowCount: n };
  }
  on_REBUILD_UPSERT([pairs, times, interval]: any[]): Result {
    let n = 0;
    new Set((pairs as string[]).map((p, i) => `${p}|${times[i]}`)).forEach((pt) => {
      const [pair, time] = [pt.split("|")[0], Number(pt.split("|")[1])];
      const pts = this.priced(pair, time, interval).sort((a, b) => a.block - b.block || a.log_index - b.log_index);
      if (pts.length === 0) return;
      const first = pts[0];
      const last = pts[pts.length - 1];
      this.state.candles.set(candleKey(pair, interval, time), {
        pair,
        interval_sec: interval,
        time,
        open: first.price_usd as number,
        high: Math.max(...pts.map((s) => s.price_usd as number)),
        low: Math.min(...pts.map((s) => s.price_usd as number)),
        close: last.price_usd as number,
        volume: pts.reduce((v, s) => v + (s.amount_usd ?? 0), 0),
        open_block: first.block,
        open_log_index: first.log_index,
        close_block: last.block,
        close_log_index: last.log_index,
      });
      n++;
    });
    return { rows: [], rowCount: n };
  }
}

// ------------------------------- the fixture --------------------------------

let logSeq = 0;
/** A swap row; with `archive`, its swap_archive twin as SwapIndexer.toArchive writes it. */
function addSwap(
  db: FakeDb,
  over: Partial<SwapRow> & { pair: string; ts: number },
  opts: { k?: number; archive?: boolean } = {},
): SwapRow {
  const block = over.block ?? blockAt(over.ts, opts.k ?? 0);
  const logIndex = over.log_index ?? logSeq++ % 1000;
  const row: SwapRow = {
    id: `${block}-${logIndex}`,
    block,
    tx_hash: `0x${block.toString(16).padStart(32, "0")}${logIndex.toString(16).padStart(32, "0")}`,
    log_index: logIndex,
    sender: ALICE,
    recipient: ALICE,
    amount0_in: "0",
    amount1_in: "0",
    amount0_out: "0",
    amount1_out: "0",
    price: 0.001,
    price_usd: null,
    amount_native: 1,
    amount_usd: null,
    ...over,
  };
  row.id = `${row.block}-${row.log_index}`;
  db.state.swaps.set(row.id, row);
  if (opts.archive) {
    const p = db.state.pairs.get(row.pair)!;
    const baseIsToken0 = p.token1 === WETH ? true : p.token0 === WETH ? false : true;
    db.state.archive.set(archiveKey(row.tx_hash, row.log_index), {
      tx_hash: row.tx_hash,
      log_index: row.log_index,
      pair: row.pair,
      trader: (row.recipient || row.sender).toLowerCase(),
      side: Number(baseIsToken0 ? row.amount0_out : row.amount1_out) > 0 ? "buy" : "sell",
      amount_usd: row.amount_usd,
      amount_native: row.amount_native,
      price_usd: row.price_usd,
      ts: row.ts,
      block: row.block,
    });
  }
  return row;
}

/** Five qualifying reference trades ending `beforeTs - 10` at these USD-per-ETH rates, plus a dust one. */
function addReferenceTrades(db: FakeDb, beforeTs: number, usd: number[]): void {
  usd.forEach((u, i) => {
    addSwap(db, { pair: POOL, ts: beforeTs - 10 - (usd.length - 1 - i) * 20, price: 1 / u, amount_native: 2, amount_usd: 2 * u, price_usd: 1 }, { k: 1 });
  });
  // Too small to count (HISTORICAL_RATE_MIN_NATIVE): an absurd price the sample must skip.
  addSwap(db, { pair: POOL, ts: beforeTs - 5, price: 1e-9, amount_native: 0.001, amount_usd: 1, price_usd: 1 }, { k: 2 });
}

interface Fixture {
  db: FakeDb;
  /** The targets that get a rate, by name. */
  t: Record<string, SwapRow>;
  /** The rated targets whose stored price was checked against a later pool: USD, but no USD price. */
  withheld: Set<string>;
  /** The targets left as they are. */
  left: { norate: SwapRow; inconsistent: SwapRow; nonative: SwapRow };
  /** A swap priced at ingest, already in candles, in the same buckets as two targets. */
  s0: SwapRow;
}

/** The earliest fine bucket the store keeps on NOW_ISO (CANDLE_FINE_RETENTION_DAYS 30). */
const FINE_FROM = sec(NOW_ISO) - 30 * 86_400 + 3_600;
const isFine = (interval: number) => (FINE_CANDLE_INTERVALS as readonly number[]).includes(interval);

/**
 * A box-shaped store. W2 targets on v4 pools at T1 (rated 2,400..2,440, median
 * 2,420) and T2 (2,500..2,540), whose prices a replay since #115 checked
 * against the pool as each swap left it, a 09-05 replay at T_OLD
 * (2,300..2,340, past the fine-candle retention, its price checked against
 * the pool as the replay found it), a swap at T3 with no reference trade near
 * it, and the set-asides: an inconsistent row, one with no native amount, one
 * above an ingest gap, a priced swap, and a pool without WETH.
 */
async function seeded(): Promise<Fixture> {
  logSeq = 0;
  const db = new FakeDb();
  db.state.pairs.set(POOL, { version: "v4", token0: WETH, token1: USDG });
  db.state.pairs.set(P_XW, { version: "v4", token0: X, token1: WETH });
  db.state.pairs.set(P_WY, { version: "v4", token0: WETH, token1: Y });
  db.state.pairs.set(P_XU, { version: "v2", token0: X, token1: USDG });
  db.state.dexMeta.set(META_DEX_LAST_BLOCK, String(HEAD));
  db.state.meta.set(META_EXPLORER_LAST_BLOCK, String(HEAD));
  // The store floor: an unrelated, priced swap.
  addSwap(db, { pair: P_XU, ts: FLOOR_TS, amount_usd: 1, price_usd: 1 });

  addReferenceTrades(db, T_OLD, [2_300, 2_310, 2_320, 2_330, 2_340]);
  addReferenceTrades(db, T1, [2_400, 2_410, 2_420, 2_430, 2_440]);
  addReferenceTrades(db, T2, [2_500, 2_510, 2_520, 2_530, 2_540]);

  const t: Record<string, SwapRow> = {};
  // X/WETH: a buy (X, token0, leaves the pool) and a sell, same hour, same minute.
  t.buy = addSwap(db, { pair: P_XW, ts: T1, amount0_out: "5000", amount1_in: "1500", amount_native: 1.5, price: 0.0003 }, { k: 3, archive: true });
  t.sell = addSwap(db, { pair: P_XW, ts: T1 + 5, recipient: BOB, sender: BOB, amount0_in: "2000", amount1_out: "500", amount_native: 0.5, price: 0.00025 }, { k: 3, archive: true });
  // WETH/Y: a buy of Y (token1 out) whose price the dust check had nulled: USD, no candle.
  t.dusty = addSwap(db, { pair: P_WY, ts: T1 + 7, amount0_in: "2000", amount1_out: "1", amount_native: 2, price: null }, { k: 4, archive: true });
  // The reference pool's own trade, a target like any other WETH-pool swap.
  t.ref = addSwap(db, { pair: POOL, ts: T1 + 20, amount0_in: "1000", amount1_out: "2420", amount_native: 1, price: 1 / 2_420 }, { k: 5, archive: true });
  // No trader address: rated, but no archive twin and no pair_trader_stats share.
  t.anon = addSwap(db, { pair: P_XW, ts: T2, sender: "", recipient: "", amount0_out: "10", amount_native: 0.25, price: 0.0002 }, { k: 3 });
  // A 09-05 replay, older than 30 days: USD, but no USD price and so no candle.
  t.old = addSwap(db, { pair: P_WY, ts: T_OLD, amount1_out: "7", amount_native: 3, price: 0.0005 }, { k: 3, archive: true });
  // Not rated.
  const norate = addSwap(db, { pair: P_XW, ts: T3, amount0_out: "1", amount_native: 1, price: 0.001 }, { k: 3, archive: true });
  const inconsistent = addSwap(db, { pair: P_XW, ts: T1 + 30, price_usd: 0.7, amount_native: 1 }, { k: 6, archive: true });
  const nonative = addSwap(db, { pair: P_XW, ts: T1 + 40, amount_native: null }, { k: 7, archive: true });
  // Not targets.
  const s0 = addSwap(db, { pair: P_XW, ts: T1 + 50, amount0_out: "100", amount_native: 0.1, price: 0.00028, amount_usd: 242, price_usd: 0.6776 }, { k: 8, archive: true });
  addSwap(db, { pair: P_XU, ts: T1 + 60, amount_native: null }, { k: 8 });
  // The live tail's newest swap: LIVE CANDLES' cut lies a day and an hour before it.
  addSwap(db, { pair: P_XU, ts: LIVE_TS, amount_usd: 1, price_usd: 1 });

  // pair_hourly holds T1's and T2's hours; T_OLD's hour is past the 30-day retention.
  for (const [pair, ts] of [[P_XW, T1], [P_WY, T1], [POOL, T1], [P_XW, T2]] as const) {
    const hour = ts - (ts % 3_600);
    db.state.hourly.set(`${pair}|${hour}`, { pair, hour, volume_usd: 1_000 });
  }
  for (const [pair, trader] of [[P_XW, ALICE], [P_XW, BOB], [P_WY, ALICE], [POOL, ALICE]] as const) {
    db.state.traders.set(`${pair}|${trader}`, { pair, trader, buy_volume_usd: 100, sell_volume_usd: 50 });
  }
  // The candles of every priced swap, as the app's rollup folds them at
  // ingest, minus the fine buckets CandlePruner has deleted since.
  await foldIntoCandles(db, [...db.state.swaps.values()].filter((r) => r.price_usd !== null));
  // The 09-05 replay's price was checked against the pool row as the replay found it.
  return { db, t, withheld: new Set([t.old.id]), left: { norate, inconsistent, nonative }, s0 };
}

/** Priced swaps folded into candles as the app's rollup folds them at ingest, less the fine buckets past FINE_FROM. */
async function foldIntoCandles(db: FakeDb, rows: SwapRow[]): Promise<void> {
  let deltas: CandleBucketDelta[] = [];
  await new CandleRollupService({} as never).applyMany(rows.map(toSwap), { touchMany: async (d: CandleBucketDelta[]) => void (deltas = d) } as never);
  const kept = deltas.filter((d) => !isFine(d.intervalSec) || d.time >= FINE_FROM);
  db.on_UPSERT_CANDLES([
    kept.map((d) => d.pair),
    kept.map((d) => d.intervalSec),
    kept.map((d) => d.time),
    kept.map((d) => d.open),
    kept.map((d) => d.high),
    kept.map((d) => d.low),
    kept.map((d) => d.close),
    kept.map((d) => d.volume),
    kept.map((d) => d.openBlock),
    kept.map((d) => d.openLogIndex),
    kept.map((d) => d.closeBlock),
    kept.map((d) => d.closeLogIndex),
  ]);
}

function harness(db: FakeDb, opts: Record<string, unknown> = {}, startIso = NOW_ISO) {
  let clock = Date.parse(startIso);
  const lines: string[] = [];
  const sleeps: number[] = [];
  const journal: string[] = [];
  const deps: any = {
    opts: { ...m.parseArgs([]), weth: WETH, pauseMs: 0, batchBlocks: 1_000_000, ...opts },
    dex: db,
    explorer: db,
    headBlock: async () => HEAD,
    // Marks its place among the statements, so a test can see it ran first.
    journal: async (entries: string[]) => {
      db.statements.push(`JOURNAL ${entries.length}`);
      db.names.push(`JOURNAL ${entries.length}`);
      journal.push(...entries);
    },
    now: () => new Date(clock),
    sleep: async (ms: number) => {
      sleeps.push(ms);
      clock += ms;
    },
    log: (line: string) => lines.push(line),
  };
  return {
    deps,
    lines,
    sleeps,
    journal,
    advance: (ms: number) => (clock += ms),
    setClock: (iso: string) => (clock = Date.parse(iso)),
  };
}

/**
 * The undo journal's file as fs.writeSync meets it on a disk with `room` bytes
 * left. A write stores what fits and returns that count without throwing:
 * libuv's write loop drops the ENOSPC that stops it once part of the buffer is
 * on disk. A write with no room left throws ENOSPC. `perCall` caps each call,
 * like a write cut short with no error at all.
 */
function journalDisk(room = Number.POSITIVE_INFINITY, perCall = Number.POSITIVE_INFINITY) {
  const stored: Buffer[] = [];
  let left = room;
  const calls = { write: 0, fsync: 0 };
  const io = {
    writeSync: (_fd: number, data: string | Uint8Array, offset?: number, length?: number) => {
      calls.write += 1;
      const all = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
      const from = typeof data === "string" ? 0 : (offset ?? 0);
      const bytes = all.subarray(from, from + (length ?? all.length - from));
      if (bytes.length > 0 && left === 0) {
        throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
      }
      const n = Math.min(left, perCall, bytes.length);
      stored.push(Buffer.from(bytes.subarray(0, n)));
      left -= n;
      return n;
    },
    fsyncSync: () => void (calls.fsync += 1),
  };
  return { io, calls, text: () => Buffer.concat(stored).toString("utf8"), setRoom: (n: number) => (left = n) };
}

/** The undo's journal source: the header the CLI writes, then what a forward run journaled. */
function journalSource(entries: string[]) {
  return () =>
    (async function* () {
      yield m.JOURNAL_HEADER;
      for (const e of entries) yield e;
    })();
}

/** HistoricalNativeUsd over the fake's swaps, through a priceTrail with PgSwapRepository.priceTrail's contract. */
function appRates(db: FakeDb): HistoricalNativeUsd {
  return new HistoricalNativeUsd({
    referencePool: async () => POOL,
    swaps: {
      priceTrail: async (pair, span, o) => {
        const ok = (s: SwapRow) => s.pair === pair && (s.price ?? 0) > 0 && (s.amount_native ?? -1) >= o.minNative;
        const all = [...db.state.swaps.values()].filter(ok);
        const asc = (a: SwapRow, b: SwapRow) => a.ts - b.ts || a.block - b.block || a.log_index - b.log_index;
        const before = all.filter((s) => s.ts >= span.lookbackFromTs && s.ts < span.fromTs).sort(asc).slice(-o.before);
        const inSpan = all.filter((s) => s.ts >= span.fromTs && s.ts <= span.toTs).sort(asc).slice(0, o.limit);
        return [...before, ...inSpan].map((s) => ({ ts: s.ts, price: s.price as number, block: s.block, logIndex: s.log_index }));
      },
    },
  });
}

async function rateAt(db: FakeDb, ts: number): Promise<number> {
  const rate = (await appRates(db).ratesAt([ts])).get(ts);
  if (rate === null || rate === undefined) throw new Error(`no app rate at ${ts}`);
  return rate;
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

const hourOf = (ts: number) => ts - (ts % 3_600);

// ------------------------------------------------------------------------------

describe("scripts/revalue-null-usd.mjs: what it mirrors", () => {
  it("pins every constant against the source it mirrors", () => {
    expect(m.USDG).toBe(USDG);
    expect(KNOWN_STABLECOIN_ADDRESSES).toContain(m.USDG);
    expect(KNOWN_NATIVE_USD_V4_POOLS[0].slice(0, 42)).toBe(m.DEFAULT_REFERENCE_POOL);
    expect(m.RATE_MAX_AGE_SEC).toBe(HISTORICAL_RATE_MAX_AGE_SEC);
    expect(m.RATE_MIN_NATIVE).toBe(HISTORICAL_RATE_MIN_NATIVE);
    expect(m.RATE_SAMPLE).toBe(HISTORICAL_RATE_SAMPLE);
    expect(m.DEX_LAG_YIELD_BLOCKS).toBe(DEX_LIVE_LAG_YIELD_BLOCKS);
    expect(m.DEX_LAG_RESUME_BLOCKS).toBe(DEX_LIVE_LAG_RESUME_BLOCKS);
    expect(m.META_DEX_LAST_BLOCK).toBe(META_DEX_LAST_BLOCK);
    expect(m.EXPLORER_LAG_YIELD_BLOCKS).toBe(EXPLORER_LAG_YIELD_BLOCKS);
    expect(m.EXPLORER_LAG_RESUME_BLOCKS).toBe(EXPLORER_LAG_RESUME_BLOCKS);
    expect(m.META_EXPLORER_LAST_BLOCK).toBe(META_EXPLORER_LAST_BLOCK);
    expect([...m.PERSISTED_CANDLE_INTERVALS]).toEqual([...PERSISTED_CANDLE_INTERVALS]);
    expect([...m.FINE_CANDLE_INTERVALS]).toEqual([...FINE_CANDLE_INTERVALS]);
    expect(m.HIGH_MARGIN_BLOCKS).toBe(RECONCILE_HIGH_MARGIN_BLOCKS);
    // LIVE CANDLES: the longest bucket, and an hour for V4SwapReconciler's trailing sweep (2,000 blocks, ~200 s).
    expect(m.LIVE_CUT_SEC).toBe(LIVE_CUT);
    expect(LIVE_CUT).toBe(Math.max(...PERSISTED_CANDLE_INTERVALS) + 3_600);
  });

  it("writes candles with PgCandleRepository.touchMany's own ON CONFLICT clause", () => {
    // The clause as touchMany builds it, from the source, with its two guards substituted.
    const src = readFileSync(join(BACKEND, "src", "database", "repositories", "PgDexRepositories.ts"), "utf8");
    const body = src.slice(src.indexOf("async touchMany(deltas: CandleBucketDelta[])"));
    const guard = (name: string) => new RegExp(`const ${name} = \`([^\`]+)\`;`).exec(body)![1];
    const clause = /`(ON CONFLICT \(pair, interval_sec, time\) DO UPDATE SET[^`]+)`/.exec(body)![1]
      .replace(/\$\{openEarlier\}/g, guard("openEarlier"))
      .replace(/\$\{closeLater\}/g, guard("closeLater"));
    const ours = norm(m.SQL.UPSERT_CANDLES);
    expect(ours.slice(ours.indexOf("ON CONFLICT"))).toBe(norm(clause));
  });

  it("reads the trail with PgSwapRepository.priceTrail's own legs", () => {
    const src = readFileSync(join(BACKEND, "src", "database", "repositories", "PgDexRepositories.ts"), "utf8");
    const body = src.slice(src.indexOf("async priceTrail("));
    const app = /`(\(SELECT ts, price, block, log_index, 0 AS leg FROM swaps[^`]+)`/.exec(body)![1];
    // Both select block and log_index (the app's since #118); ours lists them before price.
    expect(norm(m.SQL.TRAIL).replace(/, block, log_index, price/g, ", price, block, log_index")).toBe(norm(app));
  });

  it("holds every compare-and-set in the statement, where the store enforces it", () => {
    const swaps = norm(m.SQL.UPDATE_SWAPS);
    expect(swaps).toContain("WHERE s.id = v.id AND s.amount_usd IS NULL AND s.price_usd IS NULL");
    expect(swaps).toContain("AND s.amount_native = v.amount_native AND s.price IS NOT DISTINCT FROM v.price");
    expect(swaps).toContain("RETURNING s.id");
    const archive = norm(m.SQL.UPDATE_ARCHIVE);
    expect(archive).toContain("WHERE a.tx_hash = v.tx_hash AND a.log_index = v.log_index AND a.block = v.block AND a.pair = v.pair");
    expect(archive).toContain("AND a.amount_usd IS NULL AND a.price_usd IS NULL AND a.amount_native IS NOT DISTINCT FROM v.amount_native");
    expect(norm(m.SQL.UNDO_SWAPS)).toContain(
      "AND s.amount_usd IS NOT DISTINCT FROM v.new_amount_usd AND s.price_usd IS NOT DISTINCT FROM v.new_price_usd",
    );
    expect(norm(m.SQL.UNDO_ARCHIVE)).toContain(
      "AND a.amount_usd IS NOT DISTINCT FROM v.new_amount_usd AND a.price_usd IS NOT DISTINCT FROM v.new_price_usd",
    );
    // Rollup rows are moved, never created: a pruned hour stays pruned.
    expect(norm(m.SQL.UPDATE_HOURLY)).toMatch(/^UPDATE pair_hourly/);
    expect(norm(m.SQL.UPDATE_TRADERS)).toMatch(/^UPDATE pair_trader_stats/);
  });
});

describe("scripts/revalue-null-usd.mjs: the math, against the app's own code", () => {
  /** The WETH branch of valueSwap: the stored NULL-USD row (no rate), then the row at `rate`. */
  async function valued(pair: Pair, decimals: Record<string, number>, amounts: [string, string, string, string], rate: number) {
    const tokens = new Map<string, Token>(
      Object.entries(decimals).map(([address, d]) => [address, { address, symbol: "T", name: "T", decimals: d, totalSupply: "0", firstSeenBlock: 1 }]),
    );
    const ps = new PriceService(
      { listByToken: async () => [], listStableCounterparties: async () => [], getMany: async () => new Map() } as never,
      { get: async (a: string) => tokens.get(a) } as never,
      { wrappedNative: WETH, stablecoins: [], trustedFactories: [], minLiquidityNative: 0 } as never,
    );
    const stored = await ps.valueSwap(pair, ...amounts, { ethUsd: null });
    const atRate = await ps.valueSwap(pair, ...amounts, { ethUsd: rate });
    return { stored, atRate };
  }
  const pair = (token0: string, token1: string, reserve0: string, reserve1: string): Pair => ({
    address: P_XW,
    token0,
    token1,
    factory: "0xfac0000000000000000000000000000000000000",
    createdBlock: 1,
    reserve0,
    reserve1,
    version: "v2",
    sqrtPriceX96: null,
    feeTier: 3000,
    lastBlock: 1,
    lastTs: T1,
  });

  it("values a row exactly as PriceService.valueSwap values it at that rate, to the bit", async () => {
    const cases: Array<[Pair, Record<string, number>, [string, string, string, string], number]> = [
      // X (6 decimals) / WETH: a buy of 1,234.567891 X for 0.75 WETH.
      [pair(X, WETH, "50000000000", "30000000000000000000"), { [X]: 6, [WETH]: 18 }, ["0", "750000000000000000", "1234567891", "0"], 2_419.8371],
      // WETH / Y (18 decimals): a sale of Y for 3.3 WETH, an awkward rate.
      [pair(WETH, Y, "40000000000000000000", "9000000000000000000000"), { [WETH]: 18, [Y]: 18 }, ["0", "777000000000000000000", "3300000000000000000", "0"], 2_552.0928276497702],
      // A round trip of WETH on v2: valueSwap sums both legs, and so does the stored amount.
      [pair(X, WETH, "50000000000", "30000000000000000000"), { [X]: 6, [WETH]: 18 }, ["10", "100000000000000000", "0", "90000000000000000"], 1_999.5],
      // A dust print 100x off the reserves: price nulled at ingest, so no price_usd.
      [pair(X, WETH, "1000000000000", "1000000000000000000"), { [X]: 6, [WETH]: 18 }, ["0", "1000000000000000000", "10000", "0"], 2_400],
      // No WETH moved: a zero price, valued at zero.
      [pair(X, WETH, "50000000000", "30000000000000000000"), { [X]: 6, [WETH]: 18 }, ["0", "0", "1000", "0"], 2_400],
    ];
    for (const [p, dec, amounts, rate] of cases) {
      const { stored, atRate } = await valued(p, dec, amounts, rate);
      // The shape of a target: a WETH leg and a ratio, no USD.
      expect(stored.amountUsd).toBeNull();
      expect(stored.priceUsd).toBeNull();
      expect(stored.amountNative).not.toBeNull();
      // Where the price basis holds (a v4 row from W2 on, checked against the pool the swap left): to the bit.
      const d = m.decideRow({ amountNative: stored.amountNative, price: stored.price, block: 72_000_000, version: "v4" }, rate);
      expect(d).toEqual({ action: "rated", amountUsd: atRate.amountUsd, priceUsd: atRate.priceUsd });
      // The same row from a replay checked against a later pool (W1's on any version, an earlier one, a v2 one
      // since #115): the same USD, no USD price.
      for (const [block, version] of [[65_000_000, "v4"], [65_000_000, "v2"], [60_000_000, "v2"], [72_000_000, "v2"]] as const) {
        const replayed = m.decideRow({ amountNative: stored.amountNative, price: stored.price, block, version }, rate);
        expect(replayed, `${block} ${version}`).toEqual({ action: "rated", amountUsd: atRate.amountUsd, priceUsd: null });
      }
    }
    // The dust case really is the one with no price.
    const dust = await valued(cases[3][0], cases[3][1], cases[3][2], 2_400);
    expect(dust.stored.price).toBeNull();
    expect(dust.atRate.priceUsd).toBeNull();
  });

  it("leaves a row without a rate, or without a native amount, as it is", () => {
    expect(m.decideRow({ amountNative: 1, price: 0.001 }, null)).toEqual({ action: "norate", amountUsd: null, priceUsd: null });
    expect(m.decideRow({ amountNative: null, price: 0.001 }, 2_400)).toEqual({ action: "nonative", amountUsd: null, priceUsd: null });
  });

  /** A trail as PgSwapRepository.priceTrail returns it, over raw rows. */
  function priceTrail(rows: Array<{ ts: number; block: number; log: number; price: number; native: number }>, span: { lookbackFromTs: number; fromTs: number; toTs: number }, o: { minNative: number; before: number; limit: number }) {
    const ok = rows.filter((r) => r.price > 0 && r.native >= o.minNative);
    const asc = (a: (typeof rows)[number], b: (typeof rows)[number]) => a.ts - b.ts || a.block - b.block || a.log - b.log;
    const before = ok.filter((r) => r.ts >= span.lookbackFromTs && r.ts < span.fromTs).sort(asc).slice(-o.before);
    const inSpan = ok.filter((r) => r.ts >= span.fromTs && r.ts <= span.toTs).sort(asc).slice(0, o.limit);
    return [...before, ...inSpan].map((r) => ({ ts: r.ts, price: r.price, block: r.block, logIndex: r.log }));
  }

  it("takes the rate HistoricalNativeUsd.ratesAt takes from the same trail, on 300 random trails", async () => {
    let seed = 7;
    const rand = () => ((seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648);
    for (let round = 0; round < 300; round++) {
      const base = 1_789_600_000;
      const rows = Array.from({ length: Math.floor(rand() * 40) }, (_, i) => ({
        // Clusters, ties within a second, and holes longer than 900 s.
        ts: base + Math.floor(rand() * 4_000),
        block: 1_000 + i,
        log: Math.floor(rand() * 3),
        // Mostly 1/2,000..1/3,000; now and then far outside the 50..50,000 band.
        price: rand() < 0.05 ? (rand() < 0.5 ? 1 : 1e-6) : 1 / (2_000 + rand() * 1_000),
        native: rand() < 0.15 ? 0.001 : 1,
      }));
      const wanted = Array.from({ length: 1 + Math.floor(rand() * 12) }, () => base + Math.floor(rand() * 4_500));
      const sorted = [...new Set(wanted)].sort((a, b) => a - b);
      const span = { lookbackFromTs: sorted[0] - 900, fromTs: sorted[0], toTs: sorted[sorted.length - 1] };
      const o = { minNative: 0.01, before: 5, limit: 50_000 };
      const app = new HistoricalNativeUsd({
        referencePool: async () => POOL,
        swaps: { priceTrail: async (_p, s, opt) => priceTrail(rows, s, opt) },
      });
      const expected = await app.ratesAt(wanted);
      expect(m.ratesFromTrail(priceTrail(rows, span, o), wanted), `round ${round}`).toEqual(expected);
    }
  });

  it("prices nothing past a trail cut at TRAIL_LIMIT, as ratesAt does", async () => {
    const base = 1_789_600_000;
    // 60,001 qualifying trades in the span, one a second: the read stops at 50,000 (base + 49,999).
    const rows = Array.from({ length: 60_001 }, (_, i) => ({ ts: base + i, block: i, log: 0, price: 1 / 2_500, native: 1 }));
    const wanted = [base, base + 49_999, base + 50_000, base + 55_000];
    const app = new HistoricalNativeUsd({
      referencePool: async () => POOL,
      swaps: { priceTrail: async (_p, s, opt) => priceTrail(rows, s, opt) },
    });
    const expected = await app.ratesAt(wanted);
    expect(expected.get(base + 49_999)).toBe(2_500);
    expect(expected.get(base + 50_000)).toBeNull();
    const trail = priceTrail(rows, { lookbackFromTs: base - 900, fromTs: base, toTs: base + 55_000 }, { minNative: 0.01, before: 5, limit: m.TRAIL_LIMIT });
    expect(m.ratesFromTrail(trail, wanted)).toEqual(expected);
  });

  it("puts the trail in priceTrail's order whatever order the rows arrive in", () => {
    const rows = [
      { ts: "110", block: "11", log_index: 2, price: 0.3, leg: 1 },
      { ts: "100", block: "9", log_index: 0, price: 0.1, leg: 0 },
      { ts: "110", block: "11", log_index: 1, price: 0.2, leg: 1 },
      { ts: "90", block: "8", log_index: 0, price: 0.05, leg: 0 },
      { ts: "105", block: "10", log_index: 0, price: 0.15, leg: 1 },
    ];
    expect(m.orderTrail(rows)).toEqual([
      { ts: 90, price: 0.05 },
      { ts: 100, price: 0.1 },
      { ts: 105, price: 0.15 },
      { ts: 110, price: 0.2 },
      { ts: 110, price: 0.3 },
    ]);
  });

  it("folds the rollups exactly as the three live rollup services do", async () => {
    // Revalued swaps over both pool orientations, a priceless one, a zero price, a non-address trader.
    const mk = (over: Partial<Swap>): Swap => ({
      id: "x",
      pair: P_XW,
      block: 100,
      ts: T1,
      txHash: "0x01",
      logIndex: 0,
      sender: ALICE,
      recipient: "",
      amount0In: "0",
      amount1In: "0",
      amount0Out: "0",
      amount1Out: "0",
      price: 0.001,
      priceUsd: 2.4,
      amountNative: 1,
      amountUsd: 2_400,
      ...over,
    });
    const swaps = [
      mk({ id: "a", amount0Out: "5", block: 103, logIndex: 4, priceUsd: 2.5, amountUsd: 3_000 }),
      mk({ id: "b", amount1In: "5", block: 101, logIndex: 9, priceUsd: 2.1, amountUsd: 1_000, recipient: BOB }),
      mk({ id: "c", amount0Out: "5", block: 103, logIndex: 2, ts: T1 + 61, priceUsd: 2.9, amountUsd: 500 }),
      mk({ id: "d", pair: P_WY, amount1Out: "8", block: 104, ts: T1 + 3_700, priceUsd: null, amountUsd: 750 }),
      mk({ id: "e", pair: P_WY, amount0Out: "8", block: 105, ts: T1 + 3_701, priceUsd: 0, amountUsd: 0 }),
      mk({ id: "f", pair: P_WY, amount1Out: "8", block: 106, ts: T1 + 3_702, sender: "not-an-address", amountUsd: 10 }),
    ];
    const pairs = new Map<string, Pair>([
      [P_XW, { address: P_XW, token0: X, token1: WETH } as Pair],
      [P_WY, { address: P_WY, token0: WETH, token1: Y } as Pair],
    ]);
    const ours = m.foldRollups(
      swaps.map((s) => {
        const p = pairs.get(s.pair)!;
        const row = { token0: p.token0, token1: p.token1, amount0Out: s.amount0Out, amount1Out: s.amount1Out, recipient: s.recipient, sender: s.sender };
        return { pair: s.pair, block: s.block, logIndex: s.logIndex, ts: s.ts, amountUsd: s.amountUsd, priceUsd: s.priceUsd, trader: m.traderOf(row), buy: m.isBuy(row, WETH) };
      }),
      Number.NEGATIVE_INFINITY,
    );

    let candleDeltas: CandleBucketDelta[] = [];
    await new CandleRollupService({} as never).applyMany(swaps, { touchMany: async (d: CandleBucketDelta[]) => void (candleDeltas = d) } as never);
    const byKey = (a: any, b: any) => (a.pair + a.intervalSec + "|" + a.time < b.pair + b.intervalSec + "|" + b.time ? -1 : 1);
    expect([...ours.candles].sort(byKey)).toEqual([...candleDeltas].sort(byKey));

    let hourDeltas: PairHourlyDelta[] = [];
    await new VolumeRollupService({} as never).applyMany(swaps, { touchMany: async (d: PairHourlyDelta[]) => void (hourDeltas = d) } as never);
    expect(new Map(ours.hourly.map((h: any) => [`${h.pair}|${h.hour}`, h.delta]))).toEqual(
      new Map(hourDeltas.map((h) => [`${h.pair}|${h.hour}`, h.volumeUsd])),
    );

    let traderDeltas: Array<{ pair: string; trader: string; buyVolumeUsd: number; sellVolumeUsd: number }> = [];
    await new TraderRollupService({} as never, { get: async (a: string) => pairs.get(a) } as never, WETH).applyMany(swaps, {
      applyMany: async (d: typeof traderDeltas) => void (traderDeltas = d),
    } as never);
    const sums = new Map<string, { buy: number; sell: number }>();
    for (const d of traderDeltas) {
      const k = `${d.pair}|${d.trader}`;
      const cur = sums.get(k) ?? { buy: 0, sell: 0 };
      sums.set(k, { buy: cur.buy + d.buyVolumeUsd, sell: cur.sell + d.sellVolumeUsd });
    }
    expect(new Map(ours.traders.map((t: any) => [`${t.pair}|${t.trader}`, { buy: t.buy, sell: t.sell }]))).toEqual(sums);
    expect(ours.traders.some((t: any) => t.trader === "not-an-address")).toBe(false);
  });

  it("skips only the fine buckets past the retention, and keeps coarse ones forever", () => {
    const row = { pair: P_XW, block: 1, logIndex: 0, ts: T_OLD, amountUsd: 10, priceUsd: 2, trader: null, buy: true };
    const nowSec = sec(NOW_ISO);
    const cut = m.fineFromTsAt(nowSec, 30);
    expect(cut).toBe(nowSec - 30 * 86_400 + m.FINE_RETENTION_MARGIN_SEC);
    const old = m.foldRollups([row], cut);
    expect(old.candles.map((c: any) => c.intervalSec)).toEqual([3_600, 14_400, 86_400]);
    expect(old.fineSkipped).toBe(3);
    // 0 days: CandlePruner disabled, fine candles kept forever.
    expect(m.foldRollups([row], m.fineFromTsAt(nowSec, 0)).candles).toHaveLength(6);
  });

  it("orients sides and traders as TraderRollupService does", () => {
    const xw = { token0: X, token1: WETH, amount0Out: "5", amount1Out: "0", recipient: "", sender: ALICE.toUpperCase().replace("0X", "0x") };
    expect(m.isBuy(xw, WETH)).toBe(true);
    expect(m.isBuy({ ...xw, amount0Out: "0", amount1Out: "5" }, WETH)).toBe(false);
    expect(m.isBuy({ ...xw, token0: WETH, token1: Y }, WETH)).toBe(false);
    expect(m.traderOf(xw)).toBe(ALICE);
    expect(m.traderOf({ ...xw, recipient: BOB })).toBe(BOB);
    expect(m.traderOf({ ...xw, sender: "", recipient: "" })).toBeNull();
    expect(m.traderOf({ ...xw, sender: "0x1234" })).toBeNull();
  });
});

describe("scripts/revalue-null-usd.mjs: small pieces", () => {
  it("knows the dump window as 00:30 through 05:45 UTC", () => {
    const at = (iso: string) => m.inDumpWindow(new Date(iso));
    expect(at("2026-10-08T00:29:59Z")).toBe(false);
    expect(at("2026-10-08T00:30:00Z")).toBe(true);
    expect(at("2026-10-08T05:45:59Z")).toBe(true);
    expect(at("2026-10-08T05:46:00Z")).toBe(false);
  });

  it("holds its gates with the app's sticky hysteresis", () => {
    const dex = new m.StickyGate(500, 350);
    expect([501, 400, 351, 350, 400, 500, 501].map((lag) => dex.observe(lag))).toEqual([true, true, true, false, false, false, true]);
  });

  it("trusts a stored price only on a v4 pool from W2's first block on, never in W1 (reviews b2r1l2-1, b2r2l1-1)", () => {
    const ok = (block: number, version: string) => m.priceCheckedAtTrade({ block, version });
    // Below W2 every target was stored by a gap replay, W1 (63,924,933-66,641,529) included.
    for (const v of ["v2", "v3", "v4"]) {
      expect([ok(60_000_000, v), ok(63_924_933, v), ok(65_505_888, v), ok(66_641_529, v), ok(71_826_486, v)], v).toEqual([
        false,
        false,
        false,
        false,
        false,
      ]);
    }
    expect([ok(71_826_487, "v4"), ok(80_000_000, "v4")]).toEqual([true, true]);
    expect([ok(71_826_487, "v2"), ok(71_826_487, "v3"), ok(80_000_000, "v3")]).toEqual([false, false, false]);
  });

  it("defers a swap less than 30,000 blocks above an ingest gap, and no other", () => {
    const gaps = [{ from: 1_000_000, to: 1_100_000 }];
    expect(m.nearIngestGap(1_100_001, gaps)).toBe(true);
    expect(m.nearIngestGap(1_100_000 + 30_000, gaps)).toBe(true);
    expect(m.nearIngestGap(1_100_000 + 30_001, gaps)).toBe(false);
    // Inside the gap's range: a chunk replayed but not yet removed from the row.
    expect(m.nearIngestGap(1_050_000, gaps)).toBe(true);
    // The gap's own first block, and anything below the gap, have no gap beneath them.
    expect(m.nearIngestGap(1_000_000, gaps)).toBe(false);
    expect(m.nearIngestGap(900_000, gaps)).toBe(false);
  });

  it("parses its flags and refuses anything else", () => {
    expect(m.parseArgs([])).toMatchObject({ write: false, fromBlock: null, toBlock: null, batchBlocks: 10_000, txRows: 2_000, fineCandleDays: 30, undo: null });
    expect(m.parseArgs(["--write", "--from-block", "5", "--to-block", "9", "--tx-rows", "5000"])).toMatchObject({ write: true, fromBlock: 5, toBlock: 9, txRows: 5_000 });
    expect(m.parseArgs(["--undo", "j.csv", "--write"])).toMatchObject({ undo: "j.csv", write: true });
    for (const bad of [
      ["--bogus"],
      ["--from-block"],
      ["--from-block", "-1"],
      ["--from-block", "9", "--to-block", "5"],
      ["--batch-blocks", "0"],
      ["--tx-rows", "999"],
      ["--tx-rows", "5001"],
      ["--reference-pool", "0x123"],
      ["--statement-timeout-ms", "10"],
      ["--journal", "undo.csv"],
      ["--undo", "j.csv", "--write", "--journal", "k.csv"],
      ["--undo", "j.csv", "--from-block", "5"],
    ]) {
      expect(() => m.parseArgs(bad), bad.join(" ")).toThrow(m.UsageError);
    }
  });

  it("writes journal lines that read back as the exact doubles, and refuses a malformed one", () => {
    const row = { id: "65004972-7", pair: P_XW, ts: T1, amountUsd: null, priceUsd: null };
    const line = m.journalLine(row, { amountUsd: 2419.8371 * 0.8275293697181051, priceUsd: 0.00041402661983515777 * 2419.8371 });
    expect(line.split(",")).toHaveLength(7);
    const back = m.parseJournalLine(line);
    expect(back).toMatchObject({ id: "65004972-7", block: 65_004_972, logIndex: 7, pair: P_XW, ts: T1, oldAmountUsd: null, oldPriceUsd: null });
    expect(back.newAmountUsd).toBe(2419.8371 * 0.8275293697181051);
    expect(back.newPriceUsd).toBe(0.00041402661983515777 * 2419.8371);
    for (const bad of ["1-2,0xab,3,,,1,", "x-1," + P_XW + ",1,,,1,", "1-1," + P_XW + ",1,,,abc,"]) {
      expect(() => m.parseJournalLine(bad), bad).toThrow(m.UsageError);
    }
  });

  it("puts all of a slice's journal lines on disk or throws: a short write never passes for a whole one (review b2r2l1-2)", async () => {
    const lines = Array.from({ length: 20 }, (_, i) => `${74_000_000 + i}-7,${P_XW},${T1},,,2001.5,0.48`);
    const text = `${lines.join("\n")}\n`;
    // Writes cut short with no error are carried on from where each stopped, in order, and flushed once.
    const slow = journalDisk(Number.POSITIVE_INFINITY, 64);
    await m.journalWriter(3, slow.io)(lines);
    expect(slow.text()).toBe(text);
    expect(slow.calls.fsync).toBe(1);
    // A disk that fills mid-append: the first write stores 100 bytes and says so, the next finds no room.
    const full = journalDisk(100);
    await expect(m.journalWriter(3, full.io)(lines)).rejects.toThrow(/ENOSPC/);
    expect(full.text()).toBe(text.slice(0, 100));
    // A write that stores nothing and does not throw is no progress either: it ends the append at once.
    let zeroWrites = 0;
    const stuck = {
      writeSync: () => {
        zeroWrites += 1;
        if (zeroWrites > 3) throw new Error("asked again after storing nothing");
        return 0;
      },
      fsyncSync: () => undefined,
    };
    await expect(m.journalWriter(3, stuck)(lines)).rejects.toThrow(/stored 0 of \d+ bytes, then nothing/);
    expect(zeroWrites).toBe(1);
    // The header the CLI writes first goes the same way.
    expect(() => m.appendToJournal(3, `${m.JOURNAL_HEADER}\n`, journalDisk(10).io)).toThrow(/ENOSPC/);
  });

  it("reads a pg_lsn as a byte position", () => {
    expect(m.lsnToBigInt("16/B374D848")).toBe((0x16n << 32n) + 0xb374d848n);
    expect(m.lsnToBigInt("0/0")).toBe(0n);
    expect(m.lsnToBigInt("garbage")).toBeNull();
    expect(m.lsnToBigInt(null)).toBeNull();
  });

  it("maps every outcome to the documented exit code", () => {
    expect(m.exitCodeFor({ summary: { stopReason: null } })).toBe(0);
    expect(m.exitCodeFor({ summary: { stopReason: "window" } })).toBe(3);
    expect(m.exitCodeFor({ summary: { stopped: true } })).toBe(3);
    expect(m.exitCodeFor({ summary: { stopReason: "floor" } })).toBe(5);
    expect(m.exitCodeFor({ error: new m.RefusedError("x") })).toBe(2);
    expect(m.exitCodeFor({ error: new m.AbortError("x") })).toBe(4);
    expect(m.exitCodeFor({ error: new Error("connection reset") })).toBe(4);
  });
});

describe("scripts/revalue-null-usd.mjs: run()", () => {
  /** What every rated target must hold after a write run, from the app's rate at its ts. */
  async function expectedValues(f: Fixture) {
    const out = new Map<string, { amountUsd: number; priceUsd: number | null }>();
    for (const row of Object.values(f.t)) {
      const rate = await rateAt(f.db, row.ts);
      const priceUsd = row.price === null || f.withheld.has(row.id) ? null : row.price * rate;
      out.set(row.id, { amountUsd: (row.amount_native as number) * rate, priceUsd });
    }
    return out;
  }
  const dump = (db: FakeDb) => JSON.stringify(db.state, (_k, v) => (v instanceof Map ? [...v] : v));
  /** One batch over T1..T2's swaps: buy, sell, dusty, ref and anon, plus two set-asides. */
  const T_RANGE = { fromBlock: blockAt(T1 - 100), toBlock: blockAt(T2 + 100) };

  it("plans every target in a read-only session and writes nothing in a dry run", async () => {
    const f = await seeded();
    const before = dump(f.db);
    const h = harness(f.db);
    const s = await m.run(h.deps);
    expect(dump(f.db)).toBe(before);
    expect(f.db.statements).toContain("SET default_transaction_read_only = on");
    expect(f.db.names.filter((n) => n === "BEGIN" || n.startsWith("UPDATE") || n.startsWith("UPSERT"))).toEqual([]);
    expect(h.journal).toEqual([]);
    expect(s).toMatchObject({
      mode: "DRY-RUN",
      targets: 9,
      actions: { rated: 6, norate: 1, nonative: 1, inconsistent: 1, deferred: 0 },
      pricedRows: 4,
      priceWithheld: 1,
      written: { swaps: 0, archive: 0 },
    });
    const exp = await expectedValues(f);
    expect(s.plannedUsd).toBeCloseTo([...exp.values()].reduce((v, e) => v + e.amountUsd, 0), 9);
    expect(h.lines.some((l) => l.startsWith("DRY-RUN"))).toBe(true);
    const report = m.formatSummary(s);
    expect(report).toContain("2026-09-27  5 / 0 / 0 / 1 / 1");
    expect(report).toContain("2026-09-28  0 / 1 / 0 / 0 / 0");
    expect(report).toMatch(/2026-09-05 {2}1 \/ 0 \/ 0 \/ 0 \/ 0 {2}\$[\d,]+ {2}withheld 1/);

    // The span's cost, for extrapolating a pilot run: the fake's server wrote 1 MB between the reads.
    expect(s.walBytes).toBe(0x100000);
    expect(s.elapsedMs).toBe(0);
    expect(report).toContain("elapsed 0.0 min; WAL the server wrote meanwhile (every session, not only this one): 0.00 GB");

    // The plan counts the rollup writes the write run then makes.
    const w = await seeded();
    const written = await m.run(harness(w.db, { write: true }).deps);
    expect(s.rollups).toMatchObject({
      hourlyKeys: written.rollups.hourlyKeys,
      traderKeys: written.rollups.traderKeys,
      candleKeys: written.rollups.candleKeys,
      fineSkipped: written.rollups.fineSkipped,
      tradersWithoutAddress: 1,
    });
  });

  it("writes the app's values to the swaps and their archive twins, and a second run writes nothing", async () => {
    const f = await seeded();
    const first = await m.run(harness(f.db, { write: true }).deps);
    expect(first).toMatchObject({ written: { swaps: 6, archive: 5 }, casSkipped: { swaps: 0, archive: 1 } });
    for (const [id, e] of await expectedValues(f)) {
      const s = f.db.state.swaps.get(id)!;
      expect([s.amount_usd, s.price_usd], id).toEqual([e.amountUsd, e.priceUsd]);
      const a = f.db.state.archive.get(archiveKey(s.tx_hash, s.log_index));
      if (id === f.t.anon.id) expect(a).toBeUndefined();
      else expect([a!.amount_usd, a!.price_usd], id).toEqual([e.amountUsd, e.priceUsd]);
    }
    // The dust-checked swap gets USD but no USD price, like valueSwap.
    expect(f.db.state.swaps.get(f.t.dusty.id)!.price_usd).toBeNull();
    expect(f.db.state.swaps.get(f.left.norate.id)).toMatchObject({ amount_usd: null, price_usd: null });
    expect(f.db.state.swaps.get(f.left.inconsistent.id)).toMatchObject({ amount_usd: null, price_usd: 0.7 });
    expect(f.db.state.swaps.get(f.left.nonative.id)).toMatchObject({ amount_usd: null, price_usd: null });

    const state = dump(f.db);
    const mark = f.db.names.length;
    const again = await m.run(harness(f.db, { write: true }).deps);
    expect(again).toMatchObject({ written: { swaps: 0, archive: 0 }, actions: { rated: 0, norate: 1, nonative: 1, inconsistent: 1 } });
    expect(f.db.names.slice(mark)).not.toContain("BEGIN");
    expect(dump(f.db)).toBe(state);
  });

  it("adds each swap's new USD to pair_hourly and pair_trader_stats exactly once, and never recreates a pruned hour", async () => {
    const f = await seeded();
    await m.run(harness(f.db, { write: true }).deps);
    const exp = await expectedValues(f);
    const usd = (row: SwapRow) => exp.get(row.id)!.amountUsd;
    const { t } = f;
    const hourly = (pair: string, ts: number) => f.db.state.hourly.get(`${pair}|${hourOf(ts)}`)?.volume_usd;
    expect(hourly(P_XW, T1)).toBe(1_000 + (usd(t.buy) + usd(t.sell)));
    expect(hourly(P_WY, T1)).toBe(1_000 + usd(t.dusty));
    expect(hourly(POOL, T1)).toBe(1_000 + usd(t.ref));
    expect(hourly(P_XW, T2)).toBe(1_000 + usd(t.anon));
    expect(f.db.state.hourly.has(`${P_WY}|${hourOf(T_OLD)}`)).toBe(false);
    // ALICE bought X and BOB sold it; ALICE bought Y twice (the replay first, a batch earlier) and USDG once.
    const stats = (pair: string, trader: string) => f.db.state.traders.get(`${pair}|${trader}`);
    expect(stats(P_XW, ALICE)).toMatchObject({ buy_volume_usd: 100 + usd(t.buy), sell_volume_usd: 50 });
    expect(stats(P_XW, BOB)).toMatchObject({ buy_volume_usd: 100, sell_volume_usd: 50 + usd(t.sell) });
    expect(stats(P_WY, ALICE)).toMatchObject({ buy_volume_usd: 100 + usd(t.old) + usd(t.dusty), sell_volume_usd: 50 });
    expect(stats(POOL, ALICE)).toMatchObject({ buy_volume_usd: 100 + usd(t.ref), sell_volume_usd: 50 });
    // A second run moves nothing.
    const before = JSON.stringify([...f.db.state.hourly, ...f.db.state.traders]);
    await m.run(harness(f.db, { write: true }).deps);
    expect(JSON.stringify([...f.db.state.hourly, ...f.db.state.traders])).toBe(before);
  });

  it("folds the revalued swaps into candles as a later ingest flush would, against the SQLite twin of the upsert", async () => {
    const f = await seeded();
    const priced = [...f.db.state.swaps.values()].filter((r) => r.price_usd !== null).map(toSwap);
    await m.run(harness(f.db, { write: true }).deps);
    const exp = await expectedValues(f);
    // The same history through the app's own rollup and store: the priced swaps at ingest, then the revaluation.
    const env = makeEnv();
    const rollup = new CandleRollupService(env.repos.candles);
    await rollup.applyMany(priced);
    await rollup.applyMany(
      Object.values(f.t).map((r) => ({ ...toSwap(r), amountUsd: exp.get(r.id)!.amountUsd, priceUsd: exp.get(r.id)!.priceUsd })),
    );
    let compared = 0;
    for (const interval of PERSISTED_CANDLE_INTERVALS) {
      for (const pair of [P_XW, P_WY, POOL]) {
        // Fine buckets past the retention: CandlePruner deleted them, and the script writes none.
        const want = (await env.repos.candles.list(pair, interval, 0, 2_000_000_000)).filter(
          (c) => !isFine(interval) || c.time >= FINE_FROM,
        );
        const got = [...f.db.state.candles.values()]
          .filter((c) => c.pair === pair && c.interval_sec === interval)
          .sort((a, b) => a.time - b.time);
        expect(
          got.map((c) => [c.time, c.open, c.high, c.low, c.close]),
          `${pair} ${interval}`,
        ).toEqual(want.map((c) => [c.time, c.open, c.high, c.low, c.close]));
        got.forEach((c, i) => expect(c.volume, `${pair} ${interval} ${c.time}`).toBeCloseTo(want[i].volume, 6));
        compared += got.length;
      }
    }
    expect(compared).toBeGreaterThan(20);
    // The dust-checked swap has USD but no candle, and so has the 09-05 replay, whose price was not checked at its trade.
    const minute = (ts: number) => ts - (ts % 60);
    expect(f.db.state.candles.has(candleKey(P_WY, 60, minute(f.t.dusty.ts)))).toBe(false);
    const oldBuckets = [...f.db.state.candles.values()].filter(
      (c) => c.pair === P_WY && c.time <= T_OLD && c.time + c.interval_sec > T_OLD,
    );
    expect(oldBuckets).toEqual([]);
  });

  it("journals every change's old and new values before the transaction that applies it", async () => {
    const f = await seeded();
    const h = harness(f.db, { write: true });
    await m.run(h.deps);
    expect(m.JOURNAL_HEADER).toBe("id,pair,ts,old_amount_usd,old_price_usd,new_amount_usd,new_price_usd");
    expect(h.journal).toHaveLength(6);
    const exp = await expectedValues(f);
    for (const line of h.journal) {
      const l = m.parseJournalLine(line);
      expect([l.oldAmountUsd, l.oldPriceUsd]).toEqual([null, null]);
      expect([l.newAmountUsd, l.newPriceUsd]).toEqual([exp.get(l.id)!.amountUsd, exp.get(l.id)!.priceUsd]);
    }
    // JOURNAL, BEGIN ... COMMIT, every time: no change is applied before it is on disk.
    const seq = f.db.names
      .filter((n) => n.startsWith("JOURNAL") || n === "BEGIN" || n === "COMMIT")
      .map((n) => n.split(" ")[0]);
    expect(seq.length).toBeGreaterThanOrEqual(6);
    for (let i = 0; i < seq.length; i += 3) expect(seq.slice(i, i + 3)).toEqual(["JOURNAL", "BEGIN", "COMMIT"]);
  });

  it("ends a write run before the transaction of a slice whose undo lines did not all reach the disk (review b2r2l1-2)", async () => {
    const f = await seeded();
    const swapsBefore = JSON.stringify([...f.db.state.swaps]);
    const archiveBefore = JSON.stringify([...f.db.state.archive]);
    const hourlyBefore = new Map([...f.db.state.hourly].map(([k, v]) => [k, v.volume_usd]));
    const candles = (db: FakeDb) => JSON.stringify([...db.state.candles.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    const candlesBefore = candles(f.db);
    // Transactions of two swaps: [buy, sell], [anon, dusty], [ref]. The journal's disk fills during the second
    // slice's append: its write stores 40 bytes, says so, and the write after it finds no room.
    const h = harness(f.db, { write: true, txRows: 2, ...T_RANGE });
    const disk = journalDisk();
    const append = m.journalWriter(3, disk.io);
    let appends = 0;
    h.deps.journal = async (lines: string[]) => {
      appends += 1;
      f.db.names.push(`JOURNAL ${appends}`);
      if (appends === 2) disk.setRoom(40);
      await append(lines);
    };
    const err = await m.run(h.deps).catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/ENOSPC/);
    expect(m.exitCodeFor({ error: err })).toBe(4);
    // The first slice was applied, and the second never began.
    expect(f.db.names.filter((n) => n === "COMMIT")).toHaveLength(1);
    expect(f.db.names.slice(f.db.names.indexOf("JOURNAL 2"))).not.toContain("BEGIN");
    for (const r of [f.t.anon, f.t.dusty, f.t.ref]) expect(f.db.state.swaps.get(r.id), r.id).toMatchObject({ amount_usd: null, price_usd: null });
    // So every swap it changed has its whole line on disk, and the torn tail belongs to a slice it never applied.
    const written = disk.text().split("\n");
    const whole = written.slice(0, -1);
    expect(whole.map((l) => l.split(",")[0])).toEqual([f.t.buy.id, f.t.sell.id]);
    expect(written[written.length - 1]).toHaveLength(40);
    // The undo refuses the torn line and says to remove it; without it, the undo restores the store.
    const torn = harness(f.db, { write: true, undo: "journal.csv" });
    torn.deps.openJournal = journalSource(written);
    await expect(m.runUndo(torn.deps)).rejects.toThrow(/remove that line and rerun/);
    const u = harness(f.db, { write: true, undo: "journal.csv" });
    u.deps.openJournal = journalSource(whole);
    expect(await m.runUndo(u.deps)).toMatchObject({ swaps: 2, archive: 2 });
    expect(JSON.stringify([...f.db.state.swaps])).toBe(swapsBefore);
    expect(JSON.stringify([...f.db.state.archive])).toBe(archiveBefore);
    for (const [k, v] of hourlyBefore) expect(f.db.state.hourly.get(k)!.volume_usd, k).toBeCloseTo(v, 9);
    expect(candles(f.db)).toBe(candlesBefore);
  });

  it("finishes without a WAL figure when the WAL position cannot be read", async () => {
    const f = await seeded();
    f.db.before = (name) => {
      if (name === "WAL_LSN") throw new Error("permission denied for function pg_current_wal_lsn");
    };
    const s = await m.run(harness(f.db, { write: true }).deps);
    expect(s).toMatchObject({ walBytes: null, written: { swaps: 6 } });
    expect(m.formatSummary(s)).toContain("every session, not only this one): n/a");
  });

  it("refuses a write run without its undo journal, before any statement", async () => {
    const f = await seeded();
    const h = harness(f.db, { write: true });
    delete h.deps.journal;
    await expect(m.run(h.deps)).rejects.toThrow(m.RefusedError);
    expect(f.db.statements).toEqual([]);
  });

  it("never overwrites a swap that changed between its read and its write, and rolls up only what it changed", async () => {
    const f = await seeded();
    f.db.before = (name) => {
      if (name !== "UPDATE_SWAPS") return;
      f.db.state.swaps.get(f.t.buy.id)!.amount_usd = 1.23; // another writer got there first
      f.db.before = undefined;
    };
    const s = await m.run(harness(f.db, { write: true, ...T_RANGE }).deps);
    expect(s).toMatchObject({ written: { swaps: 4 }, casSkipped: { swaps: 1 } });
    expect(f.db.state.swaps.get(f.t.buy.id)).toMatchObject({ amount_usd: 1.23, price_usd: null });
    expect(f.db.state.archive.get(archiveKey(f.t.buy.tx_hash, f.t.buy.log_index))!.amount_usd).toBeNull();
    const exp = await expectedValues(f);
    expect(f.db.state.hourly.get(`${P_XW}|${hourOf(T1)}`)!.volume_usd).toBe(1_000 + exp.get(f.t.sell.id)!.amountUsd);
    expect(f.db.state.traders.get(`${P_XW}|${ALICE}`)!.buy_volume_usd).toBe(100);
  });

  it("retries a transaction Postgres aborted for a deadlock, and applies it once", async () => {
    const f = await seeded();
    let failed = 0;
    f.db.before = (name) => {
      if (name === "UPDATE_TRADERS" && failed === 0) {
        failed += 1;
        throw Object.assign(new Error("deadlock detected"), { code: "40P01" });
      }
    };
    const h = harness(f.db, { write: true, ...T_RANGE });
    const s = await m.run(h.deps);
    expect(failed).toBe(1);
    expect(f.db.names.filter((n) => n === "ROLLBACK")).toHaveLength(1);
    expect(s.written.swaps).toBe(5);
    expect(h.journal).toHaveLength(5); // journaled once, before the first attempt
    expect(h.lines.some((l) => l.includes("transaction aborted (40P01), retrying"))).toBe(true);
    const exp = await expectedValues(f);
    expect(f.db.state.hourly.get(`${P_XW}|${hourOf(T1)}`)!.volume_usd).toBe(
      1_000 + (exp.get(f.t.buy.id)!.amountUsd + exp.get(f.t.sell.id)!.amountUsd),
    );
    expect(f.db.state.traders.get(`${P_XW}|${ALICE}`)!.buy_volume_usd).toBe(100 + exp.get(f.t.buy.id)!.amountUsd);
  });

  it("rolls back and aborts on any other database error, leaving the slice unapplied", async () => {
    const f = await seeded();
    f.db.before = (name) => {
      if (name === "UPSERT_CANDLES") {
        throw Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" });
      }
    };
    const before = dump(f.db);
    await expect(m.run(harness(f.db, { write: true, ...T_RANGE }).deps)).rejects.toThrow(/statement timeout/);
    expect(f.db.names.filter((n) => n === "ROLLBACK")).toHaveLength(1);
    expect(dump(f.db)).toBe(before);
  });

  it("slices a batch's changes by pair into transactions of --tx-rows swaps", async () => {
    const f = await seeded();
    const slices: string[][] = [];
    f.db.before = (name, params) => {
      if (name === "UPDATE_SWAPS") slices.push(params[0]);
    };
    const s = await m.run(harness(f.db, { write: true, txRows: 2, ...T_RANGE }).deps);
    expect(s.written.swaps).toBe(5);
    const { t } = f;
    // X/WETH (the lowest address) in chain order, then WETH/Y, then the reference pool.
    expect(slices).toEqual([[t.buy.id, t.sell.id], [t.anon.id, t.dusty.id], [t.ref.id]]);
    expect(f.db.names.filter((n) => n === "COMMIT")).toHaveLength(3);
  });

  it("starts above the store floor without --from-block, and ends below the live tail without --to-block", async () => {
    const f = await seeded();
    // Swaps 75 and 105 minutes above the floor: only the second clears the margin and its slack.
    addSwap(f.db, { pair: P_XU, ts: FLOOR_TS + 4_500, amount_usd: 1, price_usd: 1 });
    addSwap(f.db, { pair: P_XU, ts: FLOOR_TS + 6_300, amount_usd: 1, price_usd: 1 });
    const h = harness(f.db);
    const s = await m.run(h.deps);
    const all = [...f.db.state.swaps.values()];
    // The first swap whose rate needs no reference trade within an hour (plus half an hour's slack) of the floor.
    const firstSafe = all
      .filter((r) => r.ts >= FLOOR_TS + 900 + 3_600 + 1_800)
      .sort((a, b) => a.ts - b.ts || a.block - b.block)[0];
    expect(firstSafe.ts).toBe(FLOOR_TS + 6_300);
    expect(s.fromBlock).toBe(firstSafe.block);
    expect(h.lines.some((l) => l.startsWith(`starting at block ${firstSafe.block}`))).toBe(true);
    // The live tail's newest swap lies inside the margin below the watermark: the margin decides.
    expect(Math.max(...all.map((r) => r.block))).toBeGreaterThan(HEAD - m.HIGH_MARGIN_BLOCKS);
    expect(s.toBlock).toBe(HEAD - m.HIGH_MARGIN_BLOCKS);
    // With the watermark far above the newest swap, the store's top decides.
    const g = await seeded();
    const top = Math.max(...[...g.db.state.swaps.values()].map((r) => r.block));
    g.db.state.dexMeta.set(META_DEX_LAST_BLOCK, String(top + 10_000));
    g.db.state.meta.set(META_EXPLORER_LAST_BLOCK, String(top + 10_000));
    const gh = harness(g.db);
    gh.deps.headBlock = async () => top + 10_000;
    expect((await m.run(gh.deps)).toBlock).toBe(top);
  });

  it("stops at the store floor once the pruner reaches the run, naming a block that is safe again", async () => {
    const f = await seeded();
    // One-day batches; while the run reads T1's day, the pruner jumps to 600 s before T1.
    const h = harness(f.db, { write: true, batchBlocks: 864_000 });
    f.db.before = (name, params) => {
      if (name === "TARGETS" && params[0] <= f.t.buy.block && params[1] >= f.t.buy.block) {
        for (const [id, r] of f.db.state.swaps) if (r.ts < T1 - 600) f.db.state.swaps.delete(id);
      }
    };
    const s = await m.run(h.deps);
    expect(s.stopReason).toBe("floor");
    expect(m.exitCodeFor({ summary: s })).toBe(5);
    const left = [...f.db.state.swaps.values()];
    const floor = Math.min(...left.map((r) => r.ts));
    const safe = left
      .filter((r) => r.ts >= floor + 900 + 3_600 + 1_800)
      .sort((a, b) => a.ts - b.ts || a.block - b.block)[0];
    expect(s.stoppedAtBlock).toBe(safe.block);
    expect(h.lines.some((l) => l.includes(`rerun with --from-block ${safe.block}`))).toBe(true);
    // The batch that met the floor wrote nothing and counted nothing: only the replay of the batch before.
    expect(f.db.state.swaps.get(f.t.buy.id)!.amount_usd).toBeNull();
    expect(s.actions.rated).toBe(1);
    expect(s.written.swaps).toBe(1);
  });

  it("stops at once when --from-block reaches a target within the store floor's margin, and starts above it by default", async () => {
    const f = await seeded();
    // A replayed swap 45 minutes above the floor: its 900 s window starts 30 minutes above it,
    // inside the hour the pruner may be deleting in.
    const early = addSwap(f.db, { pair: P_XW, ts: FLOOR_TS + 2_700, amount0_out: "3", amount_native: 0.4 }, { k: 9, archive: true });
    const s = await m.run(harness(f.db, { write: true, fromBlock: blockAt(FLOOR_TS) }).deps);
    expect(s).toMatchObject({ stopReason: "floor", batches: 1, targets: 0 });
    expect(f.db.names).not.toContain("UPDATE_SWAPS");
    const byDefault = await m.run(harness(f.db).deps);
    expect(byDefault.fromBlock).toBeGreaterThan(early.block);
    expect(byDefault.stopReason).toBeNull();
  });

  it("defers the swaps whose rate window may reach into an ingest gap", async () => {
    const f = await seeded();
    // A gap ending 1,000 s before T1: T1's swaps sit 10,000-10,500 blocks above it.
    f.db.state.gaps.push({ from_block: blockAt(T1 - 3_000), to_block: blockAt(T1 - 1_000) });
    const s = await m.run(harness(f.db, { write: true }).deps);
    // buy, sell, dusty, ref and the one without a native amount wait; the inconsistent row is set aside first.
    expect(s.actions).toMatchObject({ deferred: 5, rated: 2, inconsistent: 1 });
    expect(f.db.state.swaps.get(f.t.buy.id)!.amount_usd).toBeNull();
    expect(f.db.state.swaps.get(f.t.anon.id)!.amount_usd).not.toBeNull(); // T2 is 118,000 blocks up
    // Once the replayer has drained it, a rerun rates them.
    f.db.state.gaps = [];
    expect((await m.run(harness(f.db, { write: true }).deps)).written.swaps).toBe(4);
  });

  /** The live tail moves on: its newest swap at `ts`, the watermark and the head at that swap's block. */
  function liveTailAt(db: FakeDb, h: { deps: any }, ts: number): void {
    const tip = addSwap(db, { pair: P_XU, ts, amount_usd: 1, price_usd: 1 });
    db.state.dexMeta.set(META_DEX_LAST_BLOCK, String(tip.block));
    db.state.meta.set(META_EXPLORER_LAST_BLOCK, String(tip.block));
    h.deps.headBlock = async () => tip.block;
  }

  it("defers a target less than a day and an hour older than the live tail's newest swap, whose buckets the live tail still writes (review b2r3l1-1)", async () => {
    const f = await seeded();
    // A morning skip GapReplayer drained the same day (it replays the newest gaps first): since #115 its WETH
    // swaps are stored without USD. A v4 one 10 minutes before the live tail's newest swap, in the 1h, 4h and 1d
    // buckets the live tail folds into every few seconds; one a second inside the cut; and one on it, whose 1d
    // bucket closed an hour before the live tail's newest swap. All three are rateable: the cut decides.
    const cut = LIVE_TS - LIVE_CUT;
    addReferenceTrades(f.db, cut, [2_450, 2_455, 2_460, 2_465, 2_470]);
    addReferenceTrades(f.db, LIVE_TS - 600, [2_480, 2_485, 2_490, 2_495, 2_500]);
    const onCut = addSwap(f.db, { pair: P_XW, ts: cut, amount0_out: "40", amount_native: 0.2, price: 0.0003 }, { k: 3, archive: true });
    const inside = addSwap(f.db, { pair: P_XW, ts: cut + 1, amount0_out: "41", amount_native: 0.2, price: 0.0003 }, { k: 4, archive: true });
    const young = addSwap(f.db, { pair: P_XW, ts: LIVE_TS - 600, amount0_out: "42", amount_native: 0.3, price: 0.0003 }, { k: 3, archive: true });
    for (const r of [onCut, inside, young]) expect(await rateAt(f.db, r.ts), r.id).toBeGreaterThan(0);
    expect(cut + 86_400 - (cut % 86_400)).toBeLessThanOrEqual(LIVE_TS - 3_600);
    const bucketsOf = (ts: number) => [...f.db.state.candles.values()].filter((c) => c.pair === P_XW && c.time <= ts && c.time + c.interval_sec > ts);
    const h = harness(f.db, { write: true });
    const s = await m.run(h.deps);
    // On the cut: rated, journaled and folded, as any target.
    expect(f.db.state.swaps.get(onCut.id)).toMatchObject({ amount_usd: 0.2 * (await rateAt(f.db, cut)), price_usd: 0.0003 * (await rateAt(f.db, cut)) });
    expect(bucketsOf(onCut.ts)).toHaveLength(6);
    // Inside it: deferred, never journaled, and nothing from the run in the buckets the live tail is writing.
    for (const r of [inside, young]) {
      expect(f.db.state.swaps.get(r.id), r.id).toMatchObject({ amount_usd: null, price_usd: null });
      expect(f.db.state.archive.get(archiveKey(r.tx_hash, r.log_index)), r.id).toMatchObject({ amount_usd: null, price_usd: null });
    }
    const journaled = h.journal.map((l) => l.split(",")[0]);
    expect(journaled).toContain(onCut.id);
    expect(journaled).not.toContain(inside.id);
    expect(journaled).not.toContain(young.id);
    expect(bucketsOf(young.ts)).toEqual([]);
    expect(s.actions).toMatchObject({ rated: 7, deferred: 2 });
    expect(s.liveCutTs).toBe(cut);
    expect(m.formatSummary(s)).toContain(`live cut (newer swaps deferred): ${iso(cut)}`);
    expect(m.formatSummary(s)).toContain(`${iso(LIVE_TS).slice(0, 10)}  0 / 0 / 1 / 0 / 0`);
    // A rerun once the live tail's newest swap is a day and an hour past them rates them.
    const later = harness(f.db, { write: true }, iso(young.ts + LIVE_CUT + 60));
    liveTailAt(f.db, later, young.ts + LIVE_CUT);
    expect(await m.run(later.deps)).toMatchObject({ written: { swaps: 2, archive: 2 }, liveCutTs: young.ts });
    expect(f.db.state.swaps.get(young.id)!.price_usd).toBe(0.0003 * (await rateAt(f.db, young.ts)));
  });

  it("never places the live tail later than the clock, so one swap stored with a future ts opens no bucket (review b2r3l1-1)", async () => {
    const f = await seeded();
    addReferenceTrades(f.db, LIVE_TS - 600, [2_480, 2_485, 2_490, 2_495, 2_500]);
    const young = addSwap(f.db, { pair: P_XW, ts: LIVE_TS - 600, amount0_out: "42", amount_native: 0.3, price: 0.0003 }, { k: 3, archive: true });
    // A row below the watermark stored with a ts a month ahead, as a bad block time from an RPC would leave it.
    addSwap(f.db, { pair: P_XU, block: HEAD - 700, ts: sec(NOW_ISO) + 30 * 86_400, amount_usd: 1, price_usd: 1 });
    const s = await m.run(harness(f.db, { write: true }).deps);
    expect(f.db.state.swaps.get(young.id)).toMatchObject({ amount_usd: null, price_usd: null });
    expect(s.written.swaps).toBe(6);
    expect(s.liveCutTs).toBe(sec(NOW_ISO) - LIVE_CUT);
  });

  it("refuses to start inside the dump window, before any statement", async () => {
    const f = await seeded();
    await expect(m.run(harness(f.db, {}, "2026-10-08T01:00:00Z").deps)).rejects.toThrow(m.RefusedError);
    expect(f.db.statements).toEqual([]);
  });

  it("refuses a reference pool that does not pair WETH with USDG, before reading any swap", async () => {
    const f = await seeded();
    f.db.state.pairs.set(POOL, { version: "v4", token0: WETH, token1: Y });
    await expect(m.run(harness(f.db).deps)).rejects.toThrow(m.RefusedError);
    expect(f.db.names).not.toContain("TARGETS");
  });

  it("stops before the next batch once the dump window opens, naming where to resume", async () => {
    const f = await seeded();
    // One-day batches from T_OLD's day, an hour's pause after each.
    const h = harness(f.db, { write: true, batchBlocks: 864_000, pauseMs: 3_600_000 }, "2026-10-08T00:00:00Z");
    const s = await m.run(h.deps);
    expect(s.stopReason).toBe("window");
    expect(m.exitCodeFor({ summary: s })).toBe(3);
    expect(s.stoppedAtBlock).toBe(s.fromBlock + 864_000);
    expect(h.lines.some((l) => l.includes(`rerun with --from-block ${s.stoppedAtBlock}`))).toBe(true);
    expect(f.db.state.swaps.get(f.t.old.id)!.amount_usd).not.toBeNull();
    expect(f.db.state.swaps.get(f.t.buy.id)!.amount_usd).toBeNull(); // not reached
  });

  it("stops between transactions once the dump window opens, resuming at the batch's start", async () => {
    const f = await seeded();
    const h = harness(f.db, { write: true, txRows: 2, ...T_RANGE }, "2026-10-08T00:29:00Z");
    f.db.before = (name) => {
      if (name === "UPDATE_TRADERS") h.setClock("2026-10-08T00:30:00Z");
    };
    const s = await m.run(h.deps);
    expect(s).toMatchObject({ stopReason: "window", stoppedAtBlock: T_RANGE.fromBlock, written: { swaps: 2 } });
    expect(f.db.names.filter((n) => n === "COMMIT")).toHaveLength(1);
    f.db.before = undefined;
    // The rerun from the printed block picks up the rest, and only the rest.
    expect((await m.run(harness(f.db, { write: true, ...T_RANGE }).deps)).written.swaps).toBe(3);
  });

  it("holds while the DEX live tail is behind and reads nothing until it is back at 350", async () => {
    const f = await seeded();
    f.db.state.dexMeta.set(META_DEX_LAST_BLOCK, String(HEAD - 600));
    const h = harness(f.db, { write: true, ...T_RANGE });
    let held = 0;
    h.deps.sleep = async (ms: number) => {
      h.advance(ms);
      held += 1;
      // Two holds at 400 behind (inside the hysteresis), then the tail catches up.
      f.db.state.dexMeta.set(META_DEX_LAST_BLOCK, String(HEAD - (held < 3 ? 400 : 350)));
    };
    const s = await m.run(h.deps);
    expect(held).toBe(3);
    expect(s.written.swaps).toBe(5);
    const firstRead = f.db.statements.findIndex((x) => x.startsWith("SELECT s.id"));
    expect(f.db.statements.slice(0, firstRead).filter((x) => x.startsWith("SELECT value FROM dex_meta"))).toHaveLength(4);
    expect(h.lines.some((l) => l.includes("gate: holding (dex lag 600"))).toBe(true);
    expect(h.lines.some((l) => l.includes("gate: resuming"))).toBe(true);
  });

  it("holds while the explorer is far behind too", async () => {
    const f = await seeded();
    f.db.state.meta.set(META_EXPLORER_LAST_BLOCK, String(HEAD - 2_500));
    const h = harness(f.db);
    h.deps.sleep = async (ms: number) => {
      h.advance(ms);
      f.db.state.meta.set(META_EXPLORER_LAST_BLOCK, String(HEAD - 500));
    };
    const s = await m.run(h.deps);
    expect(s.targets).toBe(9);
    expect(h.lines.some((l) => l.includes("explorer lag 2500"))).toBe(true);
  });

  it("fails closed when the lag cannot be measured: holds, then aborts", async () => {
    const f = await seeded();
    f.db.state.meta.delete(META_EXPLORER_LAST_BLOCK);
    const h = harness(f.db, { write: true });
    await expect(m.run(h.deps)).rejects.toThrow(m.AbortError);
    expect(h.sleeps).toHaveLength(4);
    expect(f.db.names).not.toContain("TARGETS");
    expect(f.db.names.some((n) => n.startsWith("UPDATE"))).toBe(false);
  });

  it("holds too when the node cannot be reached", async () => {
    const f = await seeded();
    const h = harness(f.db, { write: true });
    h.deps.headBlock = async () => {
      throw new Error("ECONNREFUSED");
    };
    await expect(m.run(h.deps)).rejects.toThrow(m.AbortError);
    expect(h.lines.filter((l) => l.includes("lag unmeasurable (ECONNREFUSED)"))).toHaveLength(5);
    expect(f.db.names).not.toContain("TARGETS");
  });

  it("gives a USD price only where the stored price was checked against the pool the trade met: v4 swaps from W2 on (reviews b2r1l2-1, b2r2l1-1)", async () => {
    const f = await seeded();
    const P_V4 = "0xa000000000000000000000000000000000000004";
    const P_V2 = "0xa000000000000000000000000000000000000005";
    f.db.state.pairs.set(P_V4, { version: "v4", token0: WETH, token1: Y });
    f.db.state.pairs.set(P_V2, { version: "v2", token0: X, token1: WETH });
    // W2, replayed since #115: the v4 swap was checked against the pool as it left it, the v2 one against today's row.
    const T_W2 = sec("2026-09-29T12:00:00Z");
    addReferenceTrades(f.db, T_W2, [2_600, 2_610, 2_620, 2_630, 2_640]);
    const w2v4 = addSwap(f.db, { pair: P_V4, ts: T_W2, amount1_out: "9", amount_native: 0.8, price: 0.0004 }, { k: 3, archive: true });
    const w2v2 = addSwap(f.db, { pair: P_V2, ts: T_W2 + 5, amount0_out: "9", amount_native: 0.6, price: 0.0003 }, { k: 3, archive: true });
    // 09-05 replays, before #115: a v4 swap checked against getKnown's cached row, and a dust print that passed
    // against the pool row as the replay found it, 645,000x below the hour a live-priced swap opened.
    const oldV4 = addSwap(f.db, { pair: P_V4, ts: T_OLD + 30, amount1_out: "9", amount_native: 0.7, price: 0.0005 }, { k: 4, archive: true });
    const live = addSwap(f.db, { pair: P_V2, ts: T_OLD + 60, amount0_out: "10", amount_native: 1, price: 0.0015, amount_usd: 2_320, price_usd: 3.48 }, { k: 5, archive: true });
    await foldIntoCandles(f.db, [live]);
    const dust = addSwap(f.db, { pair: P_V2, ts: T_OLD + 90, amount0_out: "1331700", amount_native: 3e-6, price: 2.3e-12 }, { k: 6, archive: true });
    const oldHour = candleKey(P_V2, 3_600, hourOf(T_OLD));
    const oldHourBefore = JSON.stringify(f.db.state.candles.get(oldHour));

    const s = await m.run(harness(f.db, { write: true }).deps);
    const got = (r: SwapRow) => {
      const a = f.db.state.archive.get(archiveKey(r.tx_hash, r.log_index))!;
      const row = f.db.state.swaps.get(r.id)!;
      return [row.amount_usd, row.price_usd, a.amount_usd, a.price_usd];
    };
    // The v4 replays since #115, the fixture's and this one: USD and a USD price, as ingest gives them.
    for (const r of [f.t.buy, f.t.sell, f.t.ref, w2v4]) {
      const rate = await rateAt(f.db, r.ts);
      const want = [(r.amount_native as number) * rate, (r.price as number) * rate];
      expect(got(r), r.id).toEqual([...want, ...want]);
    }
    // Every other replay: its USD, but no USD price, so no candle.
    for (const r of [w2v2, oldV4, dust, f.t.old]) {
      const usd = (r.amount_native as number) * (await rateAt(f.db, r.ts));
      expect(got(r), r.id).toEqual([usd, null, usd, null]);
    }
    expect(f.db.state.candles.has(candleKey(P_V4, 3_600, hourOf(T_W2)))).toBe(true);
    expect(f.db.state.candles.has(candleKey(P_V2, 3_600, hourOf(T_W2)))).toBe(false);
    expect(f.db.state.candles.has(candleKey(P_V4, 3_600, hourOf(T_OLD)))).toBe(false);
    // The dust print is neither the low nor the close of the hour the live swap opened.
    expect(JSON.stringify(f.db.state.candles.get(oldHour))).toBe(oldHourBefore);
    expect(s).toMatchObject({ written: { swaps: 10, archive: 9 }, pricedRows: 5, priceWithheld: 4 });
    expect(m.formatSummary(s)).toContain("price_usd too: 5; price_usd withheld (stored price not checked against the trade's pool): 4");
  });

  it("gives W1's swaps their USD but no USD price, so a dust print W1's replay kept makes no candle (review b2r2l1-1)", async () => {
    const f = await seeded();
    // Swap 65505888-28 and its neighbours on a v2 WETH pool, 2026-09-17 16:21Z, inside W1. GapReplayer stored
    // them in the frozen week and checked them against the pool row as of 09-25 01:11Z: the middle print,
    // ~400x off both neighbours, passed only because it lay 49.9x off that row's ratio. And a W1 v4 swap,
    // checked then against the row PairService.getKnown caches.
    const P_V2 = "0xa000000000000000000000000000000000000005";
    const P_V4 = "0xa000000000000000000000000000000000000006";
    f.db.state.pairs.set(P_V2, { version: "v2", token0: WETH, token1: Y });
    f.db.state.pairs.set(P_V4, { version: "v4", token0: WETH, token1: Y });
    const T_W1 = sec("2026-09-17T16:21:32Z");
    expect(blockAt(T_W1)).toBeGreaterThan(63_924_933);
    expect(blockAt(T_W1 + 30)).toBeLessThan(66_641_529);
    addReferenceTrades(f.db, T_W1 - 40, [2_454, 2_459, 2_464, 2_469, 2_474]);
    const prev = addSwap(f.db, { pair: P_V2, ts: T_W1 - 32, amount1_out: "53", amount_native: 5.137073934e-9, price: 9.627235683808994e-8 }, { k: 3, archive: true });
    const dust = addSwap(f.db, { pair: P_V2, ts: T_W1, amount1_out: "6", amount_native: 0.000252247349348677, price: 3.903247413658677e-5 }, { k: 3, archive: true });
    const next = addSwap(f.db, { pair: P_V2, ts: T_W1 + 17, amount1_in: "4317", amount_native: 1.767703322842e-6, price: 4.094248520467636e-7 }, { k: 3, archive: true });
    const v4 = addSwap(f.db, { pair: P_V4, ts: T_W1 + 30, amount1_out: "9", amount_native: 0.4, price: 0.0004 }, { k: 4, archive: true });
    const s = await m.run(harness(f.db, { write: true }).deps);
    for (const r of [prev, dust, next, v4]) {
      const usd = (r.amount_native as number) * (await rateAt(f.db, r.ts));
      const row = f.db.state.swaps.get(r.id)!;
      const a = f.db.state.archive.get(archiveKey(r.tx_hash, r.log_index))!;
      expect([row.amount_usd, row.price_usd, a.amount_usd, a.price_usd], r.id).toEqual([usd, null, usd, null]);
      expect(row.price, r.id).toBe(r.price); // kept for a later pass with a trade-time basis
    }
    // Neither pool had a candle in that day, and none is made: the dust print is no 1h, 4h or 1d high.
    for (const pair of [P_V2, P_V4]) {
      expect([...f.db.state.candles.values()].filter((c) => c.pair === pair), pair).toEqual([]);
    }
    expect(m.formatSummary(s)).toMatch(/2026-09-17 {2}4 \/ 0 \/ 0 \/ 0 \/ 0 {2}\$[\d,]+ {2}withheld 4/);
  });

  it("judges the fine-candle retention at each transaction, so a held run does not recreate a bucket CandlePruner deleted (review b2r1l1-2)", async () => {
    const f = await seeded();
    // A live trade on the reference pool in ref's minute, priced and folded at ingest (after ref: no rate moves).
    const live = addSwap(f.db, { pair: POOL, ts: T1 + 30, price: 1 / 2_420, amount_native: 2, amount_usd: 4_840, price_usd: 1 }, { k: 9 });
    await foldIntoCandles(f.db, [live]);
    const minute = (ts: number) => ts - (ts % 60);
    expect(f.db.state.candles.get(candleKey(POOL, 60, minute(T1)))).toMatchObject({ volume: 4_840 });
    // Started 10-27 11:00Z, when T1's fine buckets (09-27 12:00Z) are still kept. Transactions of two swaps:
    // [buy, sell], [anon, dusty], [ref]. After the first, the DEX gate holds the run two hours.
    const startIso = "2026-10-27T11:00:00Z";
    const t0 = Date.parse(startIso);
    const h = harness(f.db, { write: true, txRows: 2, ...T_RANGE }, startIso);
    let held = false;
    f.db.before = (name) => {
      if (name !== "UPSERT_CANDLES" || held) return;
      held = true;
      h.advance(11_000);
    };
    h.deps.headBlock = async () => (held && h.deps.now().getTime() < t0 + 2 * 3_600_000 ? HEAD + 1_000 : HEAD);
    // CandlePruner's hourly pass: every fine bucket older than 30 days, no margin.
    let lastPass = t0;
    const sleep = h.deps.sleep;
    h.deps.sleep = async (ms: number) => {
      await sleep(ms);
      const now = h.deps.now().getTime();
      if (now - lastPass < 3_600_000) return;
      lastPass = now;
      const cutoff = Math.floor(now / 1000) - 30 * 86_400;
      for (const [k, c] of f.db.state.candles) if (isFine(c.interval_sec) && c.time < cutoff) f.db.state.candles.delete(k);
    };
    const s = await m.run(h.deps);
    expect(s.written.swaps).toBe(5);
    // The pruner deleted T1's fine buckets during the hold, the live trade's included; ref's fold leaves them deleted.
    for (const interval of [60, 300, 900]) {
      expect(f.db.state.candles.has(candleKey(POOL, interval, T1 - (T1 % interval))), `${interval}`).toBe(false);
      expect(f.db.state.candles.has(candleKey(P_XW, interval, T1 - (T1 % interval))), `${interval}`).toBe(false);
    }
    // T2's are still inside the retention: anon's fold made them.
    expect(f.db.state.candles.get(candleKey(P_XW, 60, minute(T2)))).toMatchObject({ volume: f.db.state.swaps.get(f.t.anon.id)!.amount_usd });
    // Coarse buckets are kept forever and take the fold.
    expect(f.db.state.candles.get(candleKey(POOL, 3_600, hourOf(T1)))!.volume).toBeGreaterThan(4_840);
    expect(s.rollups.fineSkipped).toBe(3);
  });
});

describe("scripts/revalue-null-usd.mjs: runUndo()", () => {
  async function forward(f: Fixture) {
    const h = harness(f.db, { write: true });
    await m.run(h.deps);
    return h.journal;
  }
  const dump = (db: FakeDb) => JSON.stringify(db.state, (_k, v) => (v instanceof Map ? [...v] : v));
  const sortedCandles = (db: FakeDb) =>
    JSON.stringify([...db.state.candles.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

  it("gives every journaled swap and archive twin its old values back, takes back exactly the rollups' USD, and rebuilds the candles", async () => {
    const f = await seeded();
    const swapsBefore = JSON.stringify([...f.db.state.swaps]);
    const archiveBefore = JSON.stringify([...f.db.state.archive]);
    const hourlyBefore = new Map([...f.db.state.hourly].map(([k, v]) => [k, v.volume_usd]));
    const tradersBefore = new Map([...f.db.state.traders].map(([k, v]) => [k, [v.buy_volume_usd, v.sell_volume_usd]]));
    const candlesBefore = sortedCandles(f.db);
    const journal = await forward(f);
    expect(sortedCandles(f.db)).not.toBe(candlesBefore);

    const h = harness(f.db, { write: true, undo: "journal.csv" });
    h.deps.openJournal = journalSource(journal);
    const s = await m.runUndo(h.deps);
    expect(s).toMatchObject({ lines: 6, swaps: 6, archive: 5, stopped: false });
    expect(JSON.stringify([...f.db.state.swaps])).toBe(swapsBefore);
    expect(JSON.stringify([...f.db.state.archive])).toBe(archiveBefore);
    for (const [k, v] of hourlyBefore) expect(f.db.state.hourly.get(k)!.volume_usd, k).toBeCloseTo(v, 9);
    for (const [k, [b, sl]] of tradersBefore) {
      expect(f.db.state.traders.get(k)!.buy_volume_usd, k).toBeCloseTo(b, 9);
      expect(f.db.state.traders.get(k)!.sell_volume_usd, k).toBeCloseTo(sl, 9);
    }
    // Rebuilt from the swaps as they are again: what ingest left, bucket for bucket.
    expect(sortedCandles(f.db)).toBe(candlesBefore);
    expect(s.rebuilt).toBeGreaterThan(0);
    expect(s.deleted).toBeGreaterThan(0);
    // Six buckets for each of six swaps, less the ones they share (buy/sell all six, anon 4h and 1d with them).
    expect(s.buckets).toBe(28);
    expect(s.fineSkipped).toBe(3); // the replay's fine buckets, past retention
    expect(m.formatUndoSummary(s)).toContain("restored: swaps=6 archive=5");

    // A second undo restores nothing, subtracts nothing, and its rebuild changes nothing.
    const state = dump(f.db);
    const again = harness(f.db, { write: true, undo: "journal.csv" });
    again.deps.openJournal = journalSource(journal);
    expect(await m.runUndo(again.deps)).toMatchObject({ swaps: 0, archive: 0, hourlyMatched: 0, traderMatched: 0 });
    expect(dump(f.db)).toBe(state);
  });

  it("undoes two runs' journals in either order back to where they started", async () => {
    for (const order of ["first-then-second", "second-then-first"]) {
      const f = await seeded();
      const before = { swaps: JSON.stringify([...f.db.state.swaps]), archive: JSON.stringify([...f.db.state.archive]), candles: sortedCandles(f.db) };
      // Two runs, two journals: T1..T2's batch, then the rest (the replay at T_OLD).
      const a = harness(f.db, { write: true, fromBlock: blockAt(T1 - 100), toBlock: blockAt(T2 + 100) });
      await m.run(a.deps);
      const b = harness(f.db, { write: true });
      await m.run(b.deps);
      expect([a.journal.length, b.journal.length]).toEqual([5, 1]);
      for (const journal of order === "first-then-second" ? [a.journal, b.journal] : [b.journal, a.journal]) {
        const u = harness(f.db, { write: true, undo: "journal.csv" });
        u.deps.openJournal = journalSource(journal);
        await m.runUndo(u.deps);
      }
      expect(JSON.stringify([...f.db.state.swaps]), order).toBe(before.swaps);
      expect(JSON.stringify([...f.db.state.archive]), order).toBe(before.archive);
      expect(sortedCandles(f.db), order).toBe(before.candles);
    }
  });

  it("restores an archive twin whose raw swap has been pruned since", async () => {
    const f = await seeded();
    const journal = await forward(f);
    // 45 days on, the replay's raw swap has left the hot store; its archive twin has not.
    f.db.state.swaps.delete(f.t.old.id);
    const h = harness(f.db, { write: true, undo: "journal.csv" });
    h.deps.openJournal = journalSource(journal);
    expect(await m.runUndo(h.deps)).toMatchObject({ swaps: 5, archive: 5 });
    expect(f.db.state.archive.get(archiveKey(f.t.old.tx_hash, f.t.old.log_index))).toMatchObject({
      amount_usd: null,
      price_usd: null,
    });
  });

  it("leaves a bucket that starts below the store floor, or less than an hour above it, as it is", async () => {
    const f = await seeded();
    const journal = await forward(f);
    // The pruner reaches T1's morning: the floor is T1's first reference trade, 90 s before T1's hour.
    for (const [id, r] of f.db.state.swaps) if (r.ts < T1 - 120) f.db.state.swaps.delete(id);
    const folded = (pair: string, interval: number, ts: number) => JSON.stringify(f.db.state.candles.get(candleKey(pair, interval, ts - (ts % interval))));
    const day = folded(P_XW, 86_400, T1);
    const hour = folded(P_XW, 3_600, T1);
    expect(f.db.state.candles.has(candleKey(P_XW, 3_600, hourOf(T2)))).toBe(true); // anon's, from the run
    const h = harness(f.db, { write: true, undo: "journal.csv" });
    h.deps.openJournal = journalSource(journal);
    const s = await m.runUndo(h.deps);
    // T1's day starts below the floor; its hour starts above it, but inside the margin the pruner may be deleting in.
    expect(folded(P_XW, 86_400, T1)).toBe(day);
    expect(folded(P_XW, 3_600, T1)).toBe(hour);
    // T2's hour starts more than an hour above the floor: rebuilt from the swaps, where anon reads NULL again.
    expect(f.db.state.candles.has(candleKey(P_XW, 3_600, hourOf(T2)))).toBe(false);
    // buy/sell, dusty and ref: all six buckets each; the replay: its three coarse ones (its fine ones are past retention).
    expect(s).toMatchObject({ buckets: 28, leftBelowFloor: 21, fineSkipped: 3, storeFloorTs: T1 - 90 });
  });

  it("reads the store floor again after a hold, so step 2 leaves a bucket the pruner passed meanwhile (review b2r1l1-1)", async () => {
    const f = await seeded();
    const journal = await forward(f);
    const t1Hour = candleKey(P_XW, 3_600, hourOf(T1));
    const folded = JSON.stringify(f.db.state.candles.get(t1Hour)); // s0 from ingest, buy and sell from the run
    expect(f.db.state.candles.has(candleKey(P_XW, 3_600, hourOf(T2)))).toBe(true); // anon's, from the run
    const u = harness(f.db, { write: true, undo: "journal.csv" });
    u.deps.openJournal = journalSource(journal);
    // Step 1 takes 11 s, then the DEX gate holds step 2 for two hours, and half an hour in, SwapPruner passes T1's minute.
    const t0 = u.deps.now().getTime();
    let step1Done = false;
    f.db.before = (name) => {
      if (name !== "UNDO_ARCHIVE" || step1Done) return;
      step1Done = true;
      u.advance(11_000);
    };
    u.deps.headBlock = async () => (step1Done && u.deps.now().getTime() < t0 + 2 * 3_600_000 ? HEAD + 1_000 : HEAD);
    let pruned = false;
    const sleep = u.deps.sleep;
    u.deps.sleep = async (ms: number) => {
      await sleep(ms);
      if (pruned || u.deps.now().getTime() < t0 + 1_800_000) return;
      pruned = true;
      for (const [id, r] of f.db.state.swaps) if (r.ts < T1 + 60) f.db.state.swaps.delete(id);
    };
    const s = await m.runUndo(u.deps);
    expect(pruned).toBe(true);
    expect(s.swaps).toBe(6);
    // T1's buckets start below the floor now: left as they were, s0's live-priced USD included.
    expect(JSON.stringify(f.db.state.candles.get(t1Hour))).toBe(folded);
    // T2's start more than an hour above it: rebuilt, so anon's (NULL again) is gone.
    expect(f.db.state.candles.has(candleKey(P_XW, 3_600, hourOf(T2)))).toBe(false);
    expect(s.storeFloorTs).toBe(T1 + 60);
  });

  it("reads its whole journal before writing, so an unreadable line refuses the undo with nothing written (review b2r1l1-3)", async () => {
    const f = await seeded();
    const journal = await forward(f);
    const state = dump(f.db);
    const mark = f.db.names.length;
    // A crash mid-append leaves the journal ending in a torn line, after three full chunks of two.
    const h = harness(f.db, { write: true, undo: "journal.csv", txRows: 2 });
    h.deps.openJournal = journalSource([...journal, journal[0].slice(0, 23)]);
    const err = await m.runUndo(h.deps).catch((e: unknown) => e);
    expect(f.db.names.slice(mark)).not.toContain("BEGIN");
    expect(dump(f.db)).toBe(state);
    expect(err).toBeInstanceOf(m.RefusedError);
    expect((err as Error).message).toMatch(/^journal line 8: expected 7 fields, found 2; nothing was written/);
    expect(m.exitCodeFor({ error: err })).toBe(2);
  });

  it("refuses a journal whose newest swap the live tail's buckets still hold, writing nothing, and undoes it once the live tail has moved on (review b2r3l1-1)", async () => {
    const f = await seeded();
    const settled = await forward(f);
    // What a forward run without the cut journaled too: a same-day replay 10 minutes before the live tail's newest
    // swap, valued and folded into the 1h, 4h and 1d buckets the live tail folds into every few seconds. Step 2
    // would replace them from a snapshot of `swaps`, so a live fold committed during the statement would be lost.
    const ts = LIVE_TS - 600;
    addReferenceTrades(f.db, ts, [2_480, 2_485, 2_490, 2_495, 2_500]);
    const rate = await rateAt(f.db, ts);
    const next = { amountUsd: 0.3 * rate, priceUsd: 0.0003 * rate };
    const young = addSwap(f.db, { pair: P_XW, ts, amount0_out: "42", amount_native: 0.3, price: 0.0003, amount_usd: next.amountUsd, price_usd: next.priceUsd }, { k: 3, archive: true });
    await foldIntoCandles(f.db, [young]);
    const buckets = () => [...f.db.state.candles.values()].filter((c) => c.pair === P_XW && c.time <= ts && c.time + c.interval_sec > ts);
    expect(buckets()).toHaveLength(6);
    // The newest line decides, wherever it sits in the journal.
    const journal = [m.journalLine({ id: young.id, pair: P_XW, ts, amountUsd: null, priceUsd: null }, next), ...settled];
    const state = dump(f.db);
    const mark = f.db.names.length;
    // Refused with nothing written, by a write and by a dry run alike.
    for (const write of [true, false]) {
      const h = harness(f.db, { write, undo: "journal.csv" });
      h.deps.openJournal = journalSource(journal);
      const err = await m.runUndo(h.deps).catch((e: unknown) => e);
      expect(err, `write=${write}`).toBeInstanceOf(m.RefusedError);
      expect((err as Error).message).toMatch(/^the journal's newest swap .* the live tail's newest swap .*; nothing was written/);
      expect((err as Error).message).toContain(`rerun the undo once the live tail has passed ${iso(ts + LIVE_CUT)}`);
      expect(m.exitCodeFor({ error: err })).toBe(2);
    }
    expect(f.db.names.slice(mark).filter((n) => n === "BEGIN" || n.startsWith("UNDO_") || n.startsWith("REBUILD"))).toEqual([]);
    expect(dump(f.db)).toBe(state);
    // Once the live tail's newest swap is a day and an hour past it, the same journal undoes, its buckets included.
    f.db.readOnly = false; // the dry run's session setting
    const later = harness(f.db, { write: true, undo: "journal.csv" }, iso(ts + LIVE_CUT + 60));
    const tip = addSwap(f.db, { pair: P_XU, ts: ts + LIVE_CUT, amount_usd: 1, price_usd: 1 });
    f.db.state.dexMeta.set(META_DEX_LAST_BLOCK, String(tip.block));
    f.db.state.meta.set(META_EXPLORER_LAST_BLOCK, String(tip.block));
    later.deps.headBlock = async () => tip.block;
    later.deps.openJournal = journalSource(journal);
    expect(await m.runUndo(later.deps)).toMatchObject({ lines: 7, swaps: 7, archive: 6, stopped: false });
    expect(f.db.state.swaps.get(young.id)).toMatchObject({ amount_usd: null, price_usd: null });
    expect(buckets()).toEqual([]);
  });

  it("plans an undo in a read-only session and writes nothing in a dry run", async () => {
    const f = await seeded();
    const journal = await forward(f);
    const state = dump(f.db);
    const h = harness(f.db, { undo: "journal.csv" });
    h.deps.openJournal = journalSource(journal);
    expect(await m.runUndo(h.deps)).toMatchObject({ mode: "DRY-RUN", lines: 6, swaps: 6, archive: 5, rebuilt: 0 });
    expect(dump(f.db)).toBe(state);
    expect(f.db.statements).toContain("SET default_transaction_read_only = on");
  });

  it("refuses a file that is not its journal, before writing anything", async () => {
    const f = await seeded();
    const journal = await forward(f);
    const state = dump(f.db);
    const h = harness(f.db, { write: true, undo: "x.csv" });
    h.deps.openJournal = () =>
      (async function* () {
        yield "tx_hash,log_index,fill_index,old_price_native,new_price_native";
        yield* journal;
      })();
    await expect(m.runUndo(h.deps)).rejects.toThrow(m.RefusedError);
    expect(dump(f.db)).toBe(state);
  });

  it("refuses to start inside the dump window, and stops at it mid-undo", async () => {
    const f = await seeded();
    const journal = await forward(f);
    const h = harness(f.db, { write: true, undo: "journal.csv" }, "2026-10-08T03:00:00Z");
    h.deps.openJournal = journalSource(journal);
    await expect(m.runUndo(h.deps)).rejects.toThrow(m.RefusedError);

    const g = harness(f.db, { write: true, undo: "journal.csv", txRows: 2 }, "2026-10-08T00:29:00Z");
    g.deps.openJournal = journalSource(journal);
    f.db.before = (name) => {
      if (name === "UNDO_ARCHIVE") g.setClock("2026-10-08T00:30:00Z");
    };
    const s = await m.runUndo(g.deps);
    expect(s).toMatchObject({ stopped: true, swaps: 2 });
    expect(m.exitCodeFor({ summary: s })).toBe(3);
    expect(f.db.names).not.toContain("REBUILD_UPSERT");
  });
});
