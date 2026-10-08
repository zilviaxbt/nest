import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { beforeAll, describe, expect, it } from "vitest";

import { HistoricalNativeUsd } from "../pricing/HistoricalNativeUsd";
import { stableToNative as normalizerStableToNative } from "./NftSaleNormalizer";

/*
 * scripts/repair-nft-usdg-prices.mjs is a standalone operator script (no
 * imports from src/). It runs its CLI only when executed, so this suite
 * imports it and drives its pure pieces and run() directly: run() gets an
 * in-memory fake of the four tables it reads (nft_sales, swaps, pairs, the
 * two meta tables), a fake chain head and a fake clock. No database and no
 * node are within reach.
 */
const SCRIPT = join(__dirname, "..", "..", "scripts", "repair-nft-usdg-prices.mjs");

type Decision = { action: "rated" | "unchanged" | "kept" | "nulled"; next: number | null };
interface RepairModule {
  USDG: string;
  DEFAULT_REFERENCE_POOL: string;
  stableToNative(priceRaw: string, decimals: number, nativeUsd: number): number | null;
  rateFromPrices(prices: number[]): number | null;
  inDumpWindow(date: Date): boolean;
  plausibleStored(priceRaw: string, stored: number | null, anchors?: number[]): boolean;
  rateEvidence(
    t: number,
    rateRow: { prices?: unknown; before_prices?: unknown; after_prices?: unknown },
    floor: number | null,
  ): { rate: number | null; partial: boolean; anchors: number[] };
  decideRow(
    row: { priceRaw: string; priceNative: number | null },
    rate: number | null,
    anchors?: number[],
    partial?: boolean,
  ): Decision;
  parseArgs(argv: string[]): Record<string, unknown>;
  JOURNAL_HEADER: string;
  toNumberArray(v: unknown): number[];
  StickyGate: new (yieldAbove: number, resumeAt: number) => { observe(lag: number): boolean };
  UsageError: new (message: string) => Error;
  RefusedError: new (message: string) => Error;
  AbortError: new (message: string) => Error;
  run(deps: RunDeps): Promise<RunSummary>;
}
interface RunSummary {
  stoppedAtBlock: number | null;
  batches: number;
  rows: number;
  before: { priced: number; sumNative: number };
  after: { priced: number; sumNative: number };
  actions: Record<Decision["action"], number>;
  written: number;
  casSkipped: number;
  keptWithoutAnchor: number;
  keptOnPartialSample: number;
  storeFloorTs: number | null;
  recentContracts: Set<string>;
}
interface RunDeps {
  opts: Record<string, unknown>;
  explorer: FakeDb;
  dex: FakeDb;
  headBlock: () => Promise<number>;
  journal?: (lines: string[]) => Promise<void>;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  log: (line: string) => void;
}

let repair: RepairModule;
beforeAll(async () => {
  repair = (await import(pathToFileURL(SCRIPT).href)) as RepairModule;
});

const WETH = "0x0bd7d308f8e1639fab988df18a8011f41eacad73";
const USDG = "0x5fc5360d0400a0fd4f2af552add042d716f1d168";
const POOL = "0xbac3aa3b91584a53a579b3c999a56756e954e592";
const NFT_A = "0x4444444444444444444444444444444444444444";
const NFT_B = "0x6666666666666666666666666666666666666666";
/** The rate in force at the 2026-10-07 13:39:32Z sample (median of its five reference trades). */
const SAMPLE_RATE = 2552.0928276497702;
/** That sample's five qualifying reference-pool prices, WETH per USDG, as stored. */
const SAMPLE_PRICES = [
  0.00039226611320834943, 0.0003902422135449699, 0.0003902422587258034, 0.00039226440597274633,
  0.00039183527697967904,
];

interface SaleRow {
  tx_hash: string;
  log_index: number;
  fill_index: number;
  block_number: number;
  ts: number;
  contract: string;
  currency: string | null;
  price_raw: string;
  price_native: number | null;
}
interface SwapRow {
  pair: string;
  ts: number;
  block: number;
  log_index: number;
  price: number;
  amount_native: number;
}

/** The statements run() issues, answered from memory with node-pg's result shapes. */
class FakeDb {
  public readonly statements: string[] = [];
  public sales: SaleRow[] = [];
  public swaps: SwapRow[] = [];
  public readonly meta = new Map<string, string>();
  public readonly dexMeta = new Map<string, string>();
  public readonly pairs = new Map<string, { version: string; token0: string; token1: string }>();
  /** Runs just before an UPDATE applies: a concurrent writer. */
  public beforeUpdate?: () => void;

  async query(text: string, params: unknown[] = []): Promise<{ rows: Record<string, unknown>[]; rowCount: number }> {
    const sql = text.trim().replace(/\s+/g, " ");
    this.statements.push(sql);
    const none = { rows: [], rowCount: 0 };
    if (sql.startsWith("SET ") || sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return none;
    if (sql.startsWith("SELECT version, token0, token1 FROM pairs")) {
      const p = this.pairs.get(params[0] as string);
      return { rows: p ? [p] : [], rowCount: p ? 1 : 0 };
    }
    if (sql.startsWith("SELECT (SELECT min(block_number) FROM nft_sales)")) {
      const blocks = this.sales.map((s) => s.block_number);
      const lo = blocks.length ? String(Math.min(...blocks)) : null;
      const hi = blocks.length ? String(Math.max(...blocks)) : null;
      return { rows: [{ lo, hi }], rowCount: 1 };
    }
    if (sql.startsWith("SELECT value FROM dex_meta") || sql.startsWith("SELECT value FROM meta")) {
      const table = sql.includes("dex_meta") ? this.dexMeta : this.meta;
      const v = table.get(params[0] as string);
      return { rows: v === undefined ? [] : [{ value: v }], rowCount: v === undefined ? 0 : 1 };
    }
    if (sql.startsWith("SELECT tx_hash, log_index, fill_index, block_number, ts, contract, price_raw, price_native")) {
      const [lo, hi, currency] = params as [number, number, string];
      const rows = this.sales
        .filter((s) => s.block_number >= lo && s.block_number <= hi && s.currency === currency)
        // node-pg hands BIGINT columns back as strings.
        .map((s) => ({ ...s, block_number: String(s.block_number), ts: String(s.ts) }));
      return { rows, rowCount: rows.length };
    }
    if (sql.startsWith("SELECT t.ts, s.prices, CASE WHEN cardinality(s.prices) = 0")) {
      const [pair, tsList, maxAge, minNative, sample, anchorWindow] = params as [
        string,
        number[],
        number,
        number,
        number,
        number,
      ];
      const ok = (w: SwapRow) => w.pair === pair && w.price > 0 && w.amount_native >= minNative;
      const latest = (lo: number, hi: number) =>
        this.swaps
          .filter((w) => ok(w) && w.ts >= lo && w.ts <= hi)
          .sort((x, y) => y.ts - x.ts || y.block - x.block || y.log_index - x.log_index)
          .slice(0, sample)
          .map((w) => w.price);
      const earliest = (lo: number, hi: number) =>
        this.swaps
          .filter((w) => ok(w) && w.ts > lo && w.ts <= hi)
          .sort((x, y) => x.ts - y.ts || x.block - y.block || x.log_index - y.log_index)
          .slice(0, sample)
          .map((w) => w.price);
      const rows = tsList.map((t) => {
        const prices = latest(t - maxAge, t);
        const anchored = prices.length === 0;
        return {
          ts: String(t),
          prices,
          // Postgres CASE without ELSE: NULL when the sample was found.
          before_prices: anchored ? latest(t - anchorWindow, t) : null,
          after_prices: anchored ? earliest(t, t + anchorWindow) : null,
        };
      });
      return { rows, rowCount: rows.length };
    }
    if (sql === "SELECT min(ts) AS floor FROM swaps") {
      // Any pair's swaps; Postgres answers one row, NULL over an empty table.
      const floor = this.swaps.length ? String(Math.min(...this.swaps.map((w) => w.ts))) : null;
      return { rows: [{ floor }], rowCount: 1 };
    }
    if (sql.startsWith("UPDATE nft_sales AS s SET price_native = v.next")) {
      this.beforeUpdate?.();
      const [hashes, logs, fills, next, prev, currency] = params as [
        string[],
        number[],
        number[],
        (number | null)[],
        (number | null)[],
        string,
      ];
      let rowCount = 0;
      hashes.forEach((h, i) => {
        const row = this.sales.find(
          (s) => s.tx_hash === h && s.log_index === logs[i] && s.fill_index === fills[i] && s.currency === currency,
        );
        if (row && row.price_native === prev[i]) {
          row.price_native = next[i];
          rowCount += 1;
        }
      });
      return { rows: [], rowCount };
    }
    throw new Error(`unexpected statement: ${sql}`);
  }
}

const DAY = 86_400;
/** 2026-10-07 13:39:32Z, the sample's block time. */
const T1 = 1_791_380_372;
/** A sale a minute later. */
const T2 = T1 + 60;
/** A sale from 2026-08-15, before any stored reference trade. */
const T_OLD = 1_786_752_000;

function sale(over: Partial<SaleRow>): SaleRow {
  return {
    tx_hash: "0xa1",
    log_index: 0,
    fill_index: 0,
    block_number: 1_000,
    ts: T1,
    contract: NFT_A,
    currency: USDG,
    price_raw: "17000000",
    price_native: null,
    ...over,
  };
}

/** A box-shaped store: the five sample trades before T1 and T2, and five kinds of USDG rows. */
function seededDb(): FakeDb {
  const db = new FakeDb();
  db.pairs.set(POOL, { version: "v4", token0: WETH, token1: USDG });
  db.meta.set("explorerLastBlock", "10000");
  db.dexMeta.set("lastProcessedBlock", "10000");
  SAMPLE_PRICES.forEach((price, i) => {
    db.swaps.push({ pair: POOL, ts: T1 - 50 + i * 10, block: 990 + i, log_index: 0, price, amount_native: 1 });
  });
  // A dust trade the sample must skip, and another pool's absurd price.
  db.swaps.push({ pair: POOL, ts: T1, block: 999, log_index: 1, price: 1e-9, amount_native: 0.001 });
  db.swaps.push({ pair: "0x9999999999999999999999999999999999999999", ts: T1, block: 999, log_index: 2, price: 1e-9, amount_native: 50 });
  db.sales = [
    // The 0x0045…dec9 sample: 17 USDG stored by the route walk as 6,463,786.30 native.
    sale({ tx_hash: "0x0045", price_native: 6_463_786.304956382 }),
    // Left unpriced at the time; a rate is known now.
    sale({ tx_hash: "0xa2", block_number: 1_006, ts: T2, contract: NFT_B, price_raw: "26000000" }),
    // Older than every stored reference trade: plausible (17 USDG at 2,500), absurd, and unpriced.
    sale({ tx_hash: "0xb1", block_number: 10, ts: T_OLD, price_native: 0.0068 }),
    sale({ tx_hash: "0xb2", block_number: 11, ts: T_OLD, price_native: 415.79 }),
    sale({ tx_hash: "0xb3", block_number: 12, ts: T_OLD, price_native: null }),
    // Another currency: never read or touched.
    sale({ tx_hash: "0xc1", block_number: 1_001, currency: WETH, price_raw: "1000000000000000000", price_native: 1 }),
  ];
  return db;
}

function harness(db: FakeDb, opts: Record<string, unknown> = {}, startIso = "2026-10-07T20:00:00Z") {
  let clock = Date.parse(startIso);
  const lines: string[] = [];
  const sleeps: number[] = [];
  const journal: string[] = [];
  const deps: RunDeps = {
    opts: { ...repair.parseArgs([]), weth: WETH, pauseMs: 0, ...opts },
    explorer: db,
    dex: db,
    headBlock: async () => 10_000,
    // Marks its place among the statements, so a test can see it ran first.
    journal: async (entries) => {
      db.statements.push(`JOURNAL ${entries.length}`);
      journal.push(...entries);
    },
    now: () => new Date(clock),
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    log: (line) => lines.push(line),
  };
  return { deps, lines, sleeps, journal, advance: (ms: number) => (clock += ms) };
}

const byHash = (db: FakeDb) => new Map(db.sales.map((s) => [s.tx_hash, s.price_native]));

describe("scripts/repair-nft-usdg-prices.mjs: the math it mirrors", () => {
  it("values USDG exactly as NftSaleNormalizer does, to the bit", () => {
    for (const [raw, rate] of [
      ["17000000", SAMPLE_RATE],
      ["16830000", SAMPLE_RATE],
      ["1", 2_500],
      ["123456789012", 1_999.5],
      ["0", 2_500],
    ] as const) {
      expect(repair.stableToNative(raw, 6, rate)).toBe(normalizerStableToNative(raw, 6, rate));
    }
    expect(repair.stableToNative("17000000", 6, 0)).toBeNull();
  });

  it("takes the rate HistoricalNativeUsd takes from the same sample", async () => {
    // A trail of seven trades; at T1 the app's sample is the latest five within 900 s.
    const trail = [
      { ts: T1 - 1_000, price: 0.0005, block: 1, logIndex: 0 }, // older than 900 s: never sampled
      { ts: T1 - 100, price: 0.0004, block: 2, logIndex: 0 },
      ...SAMPLE_PRICES.map((price, i) => ({ ts: T1 - 50 + i * 10, price, block: 3 + i, logIndex: 0 })),
    ];
    const app = new HistoricalNativeUsd({
      referencePool: async () => POOL,
      swaps: { priceTrail: async () => trail },
    });
    const appRate = (await app.ratesAt([T1])).get(T1);
    expect(appRate).toBe(SAMPLE_RATE);
    expect(repair.rateFromPrices(SAMPLE_PRICES)).toBe(appRate);
    // An even sample takes the midpoint, as the app's median does.
    expect(repair.rateFromPrices([0.0005, 0.0004])).toBe(1 / ((0.0004 + 0.0005) / 2));
    // Empty or implausible samples have no rate (the app's 50..50,000 band).
    expect(repair.rateFromPrices([])).toBeNull();
    expect(repair.rateFromPrices([1])).toBeNull(); // 1 USD per native
    expect(repair.rateFromPrices([1e-6])).toBeNull(); // 1,000,000 USD per native
  });

  it("reads Postgres float8[] in either node-pg's parsed form or its text form", () => {
    expect(repair.toNumberArray([0.1, 0.2])).toEqual([0.1, 0.2]);
    expect(repair.toNumberArray("{0.1,0.2}")).toEqual([0.1, 0.2]);
    expect(repair.toNumberArray("{}")).toEqual([]);
    expect(repair.toNumberArray(null)).toEqual([]);
  });

  it("decides each row: rated at a known rate, else kept only when plausible, else nulled", () => {
    const sample = { priceRaw: "17000000", priceNative: 6_463_786.304956382 };
    expect(repair.decideRow(sample, SAMPLE_RATE)).toEqual({ action: "rated", next: 17 / SAMPLE_RATE });
    expect(repair.decideRow({ priceRaw: "17000000", priceNative: 17 / SAMPLE_RATE }, SAMPLE_RATE)).toEqual({
      action: "unchanged",
      next: 17 / SAMPLE_RATE,
    });
    // A rate fills an unpriced row.
    expect(repair.decideRow({ priceRaw: "17000000", priceNative: null }, SAMPLE_RATE).action).toBe("rated");
    // No rate: an unpriced row stays unpriced, a plausible one is kept, an absurd one is nulled.
    expect(repair.decideRow({ priceRaw: "17000000", priceNative: null }, null)).toEqual({ action: "unchanged", next: null });
    expect(repair.decideRow({ priceRaw: "17000000", priceNative: 0.0068 }, null)).toEqual({ action: "kept", next: 0.0068 });
    expect(repair.decideRow(sample, null)).toEqual({ action: "nulled", next: null });
    // Zero dollars is zero native at any rate; a zero price on a paid sale is not plausible.
    expect(repair.decideRow({ priceRaw: "0", priceNative: 0 }, null).action).toBe("kept");
    expect(repair.decideRow({ priceRaw: "17000000", priceNative: 0 }, null).action).toBe("nulled");
  });

  it("judges a rateless stored value against the anchors around it, within 10%", () => {
    // The reference pool's rates either side of its 2026-08-25..09-05 gap.
    const anchors = [2_507, 2_454];
    const at = (implied: number) => repair.plausibleStored("17000000", 17 / implied, anchors);
    expect(at(2_350)).toBe(true); // the market inside the gap
    expect(at(2_454 * 0.9 + 1)).toBe(true);
    expect(at(2_454 * 0.9 - 1)).toBe(false);
    expect(at(2_507 * 1.1 - 1)).toBe(true);
    expect(at(3_054)).toBe(false); // the wrong-route cluster, 22% off
    expect(at(191)).toBe(false); // 13x inflated, which the wide band alone would keep
    expect(repair.plausibleStored("17000000", 17 / 191)).toBe(true);
    // Anchors only judge: a kept value is the stored one, never re-priced.
    expect(repair.decideRow({ priceRaw: "17000000", priceNative: 17 / 2_350 }, null, anchors)).toEqual({
      action: "kept",
      next: 17 / 2_350,
    });
    expect(repair.decideRow({ priceRaw: "17000000", priceNative: 17 / 191 }, null, anchors).action).toBe("nulled");
  });

  it("never keeps a value outside the band, whatever its anchors, so a later run with the band alone keeps it too", () => {
    expect(repair.plausibleStored("17000000", 17 / 52_000, [49_000])).toBe(false);
    expect(repair.plausibleStored("17000000", 17 / 49_999, [49_000])).toBe(true);
    expect(repair.plausibleStored("17000000", 17 / 48, [52])).toBe(false);
    expect(repair.plausibleStored("17000000", 17 / 51, [52])).toBe(true);
  });

  it("reads which evidence the store floor leaves whole", () => {
    const at = (prices: number[], before: number[] = [], after: number[] = []) => ({
      prices: `{${prices.join(",")}}`,
      before_prices: before.length ? `{${before.join(",")}}` : null,
      after_prices: after.length ? `{${after.join(",")}}` : null,
    });
    const p = (usd: number) => 1 / usd;
    const five = [p(2_500), p(2_500), p(2_500), p(2_500), p(2_500)];
    // A sample is whole with five trades, or when its 900 s window starts at or after the floor.
    expect(repair.rateEvidence(T1, at(five), T1 - 10).partial).toBe(false);
    expect(repair.rateEvidence(T1, at([p(2_500)]), T1 - 900).partial).toBe(false);
    expect(repair.rateEvidence(T1, at([p(2_500)]), T1 - 899).partial).toBe(true);
    expect(repair.rateEvidence(T1, at([p(2_500)]), null).partial).toBe(true);
    expect(repair.rateEvidence(T1, at([p(2_500)]), T1 - 899).rate).toBe(repair.rateFromPrices([p(2_500)]));
    // Anchors only when trades on both sides bracket the sale and the ones before are whole.
    const b = [p(2_507), p(2_507), p(2_507), p(2_507), p(2_507)];
    const a = [p(2_454)];
    const bothSides = repair.rateEvidence(T1, at([], b, a), T1 - 20 * DAY);
    expect(bothSides).toMatchObject({ rate: null, anchors: [repair.rateFromPrices(b), repair.rateFromPrices(a)] });
    expect(repair.rateEvidence(T1, at([], b), T1 - 20 * DAY).anchors).toEqual([]);
    expect(repair.rateEvidence(T1, at([], [], a), T1 - 20 * DAY).anchors).toEqual([]);
    // Two trades before the sale, and the floor inside their 14-day window: maybe cut short.
    expect(repair.rateEvidence(T1, at([], b.slice(0, 2), a), T1 - DAY).anchors).toEqual([]);
    expect(repair.rateEvidence(T1, at([], b.slice(0, 2), a), T1 - 14 * DAY).anchors).toHaveLength(2);
    // An implausible side brackets nothing either.
    expect(repair.rateEvidence(T1, at([], [1], a), T1 - 20 * DAY).anchors).toEqual([]);
  });

  it("prices from a sample the pruner may have cut short only what the band rejects", () => {
    const rate = 2_400;
    expect(repair.decideRow({ priceRaw: "17000000", priceNative: 17 / 2_600 }, rate, [], true)).toEqual({
      action: "kept",
      next: 17 / 2_600,
    });
    expect(repair.decideRow({ priceRaw: "17000000", priceNative: null }, rate, [], true)).toEqual({
      action: "rated",
      next: 17 / rate,
    });
    expect(repair.decideRow({ priceRaw: "17000000", priceNative: 415.79 }, rate, [], true).action).toBe("rated");
    // A whole sample re-prices any other value.
    expect(repair.decideRow({ priceRaw: "17000000", priceNative: 17 / 2_600 }, rate, [], false).action).toBe("rated");
  });

  it("calls a stored value plausible only inside the 50..50,000 USD-per-native band", () => {
    // 17 USDG: the band runs from 0.34 native (50 USD per native) down to 0.00034 (50,000).
    expect(repair.plausibleStored("17000000", 17 / 50.01)).toBe(true);
    expect(repair.plausibleStored("17000000", 17 / 49.99)).toBe(false);
    expect(repair.plausibleStored("17000000", 17 / 49_999)).toBe(true);
    expect(repair.plausibleStored("17000000", 17 / 50_001)).toBe(false);
    expect(repair.plausibleStored("17000000", Number.NaN)).toBe(false);
    expect(repair.plausibleStored("17000000", null)).toBe(false);
  });

  it("knows the dump window as 00:30 through 05:45 UTC", () => {
    const at = (iso: string) => repair.inDumpWindow(new Date(iso));
    expect(at("2026-10-07T00:29:59Z")).toBe(false);
    expect(at("2026-10-07T00:30:00Z")).toBe(true);
    expect(at("2026-10-07T03:00:00Z")).toBe(true);
    expect(at("2026-10-07T05:45:59Z")).toBe(true);
    expect(at("2026-10-07T05:46:00Z")).toBe(false);
    expect(at("2026-10-07T20:00:00Z")).toBe(false);
  });

  it("holds its gates with the app's sticky hysteresis", () => {
    const dex = new repair.StickyGate(500, 350);
    expect([501, 400, 351, 350, 400, 500, 501].map((lag) => dex.observe(lag))).toEqual([
      true, true, true, false, false, false, true,
    ]);
    const explorer = new repair.StickyGate(2_000, 500);
    expect([2_001, 600, 500].map((lag) => explorer.observe(lag))).toEqual([true, true, false]);
  });

  it("parses its flags and refuses anything else", () => {
    expect(repair.parseArgs([])).toMatchObject({
      write: false,
      fromBlock: null,
      toBlock: null,
      batchBlocks: 20_000,
      referencePool: repair.DEFAULT_REFERENCE_POOL,
    });
    expect(repair.parseArgs(["--write", "--from-block", "5", "--to-block", "9"])).toMatchObject({
      write: true,
      fromBlock: 5,
      toBlock: 9,
    });
    expect(repair.parseArgs(["--write", "--journal", "undo.csv"])).toMatchObject({ journal: "undo.csv" });
    for (const bad of [
      ["--bogus"],
      ["--from-block"],
      ["--from-block", "-1"],
      ["--from-block", "9", "--to-block", "5"],
      ["--batch-blocks", "0"],
      ["--reference-pool", "0x123"],
      ["--statement-timeout-ms", "10"],
      ["--journal", "undo.csv"], // a dry run writes no journal
    ]) {
      expect(() => repair.parseArgs(bad), bad.join(" ")).toThrow(repair.UsageError);
    }
  });
});

describe("scripts/repair-nft-usdg-prices.mjs: run()", () => {
  it("plans every USDG row in a read-only session and writes nothing in a dry run", async () => {
    const db = seededDb();
    const before = JSON.stringify(db.sales);
    const { deps, lines } = harness(db);
    const summary = await repair.run(deps);
    expect(JSON.stringify(db.sales)).toBe(before);
    expect(db.statements).toContain("SET default_transaction_read_only = on");
    expect(db.statements.some((s) => s.startsWith("UPDATE") || s === "BEGIN")).toBe(false);
    expect(summary).toMatchObject({
      rows: 5,
      actions: { rated: 2, kept: 1, nulled: 1, unchanged: 1 },
      before: { priced: 3 },
      after: { priced: 3 },
      written: 0,
    });
    expect(summary.before.sumNative).toBeCloseTo(6_463_786.304956382 + 0.0068 + 415.79, 6);
    expect(summary.after.sumNative).toBeCloseTo(17 / SAMPLE_RATE + 26 / SAMPLE_RATE + 0.0068, 12);
    expect(lines.some((l) => l.startsWith("DRY-RUN"))).toBe(true);
  });

  it("writes the planned values, touches no other currency, and a second run writes nothing", async () => {
    const db = seededDb();
    const first = await repair.run(harness(db, { write: true }).deps);
    expect(first).toMatchObject({ written: 3, casSkipped: 0 });
    const values = byHash(db);
    expect(values.get("0x0045")).toBe(17 / SAMPLE_RATE);
    expect(values.get("0xa2")).toBe(26 / SAMPLE_RATE);
    expect(values.get("0xb1")).toBe(0.0068);
    expect(values.get("0xb2")).toBeNull();
    expect(values.get("0xb3")).toBeNull();
    expect(values.get("0xc1")).toBe(1);
    // Inside the 30-day stats window: both collections the rated rows belong to.
    expect([...first.recentContracts].sort()).toEqual([NFT_A, NFT_B].sort());

    const again = await repair.run(harness(db, { write: true }).deps);
    expect(again).toMatchObject({ written: 0, actions: { rated: 0, nulled: 0, kept: 1, unchanged: 4 } });

    // Once the swaps pruner has deleted the reference trades, a third run keeps the repaired values.
    db.swaps = [];
    const pruned = await repair.run(harness(db, { write: true }).deps);
    expect(pruned).toMatchObject({ written: 0, actions: { rated: 0, nulled: 0, kept: 3 } });
    expect(byHash(db).get("0x0045")).toBe(17 / SAMPLE_RATE);
  });

  it("journals every change's old and new value before the UPDATE that applies it", async () => {
    const db = seededDb();
    const h = harness(db, { write: true });
    await repair.run(h.deps);
    expect(repair.JOURNAL_HEADER).toBe("tx_hash,log_index,fill_index,old_price_native,new_price_native");
    expect(h.journal.sort()).toEqual(
      [
        `0x0045,0,0,6463786.304956382,${17 / SAMPLE_RATE}`,
        `0xa2,0,0,,${26 / SAMPLE_RATE}`,
        "0xb2,0,0,415.79,",
      ].sort(),
    );
    const journaled = db.statements.indexOf("JOURNAL 3");
    const updated = db.statements.findIndex((s) => s.startsWith("UPDATE nft_sales"));
    expect(journaled).toBeGreaterThanOrEqual(0);
    expect(journaled).toBeLessThan(updated);
    // Each old value reads back as the exact double that was stored.
    const old = Number(h.journal.find((l) => l.startsWith("0x0045"))!.split(",")[3]);
    expect(old).toBe(6_463_786.304956382);
  });

  it("refuses a write run without its undo journal, before any statement", async () => {
    const db = seededDb();
    const h = harness(db, { write: true });
    delete h.deps.journal;
    await expect(repair.run(h.deps)).rejects.toThrow(repair.RefusedError);
    expect(db.statements).toEqual([]);
  });

  it("keeps a rateless row only near its anchors when stored trades bracket it within 14 days", async () => {
    const db = seededDb();
    // The shape of the 2026-08-25..09-05 gap: the sample's trades at T1
    // (2,552), none for eleven days, then trades at 2,454.
    const resumeTs = T1 + 11 * DAY;
    for (let i = 0; i < 5; i++) {
      db.swaps.push({ pair: POOL, ts: resumeTs + i * 10, block: 3_000 + i, log_index: 0, price: 1 / 2_454, amount_native: 1 });
    }
    const gapTs = T1 + 10 * DAY;
    // Two days after the resumed trades and none after them: one side only.
    const lateTs = resumeTs + 2 * DAY;
    db.sales.push(
      sale({ tx_hash: "0xd1", block_number: 2_000, ts: gapTs, price_native: 17 / 2_400 }),
      sale({ tx_hash: "0xd2", block_number: 2_001, ts: gapTs, price_native: 17 / 3_054 }),
      sale({ tx_hash: "0xd3", block_number: 2_002, ts: gapTs, price_native: 17 / 191 }),
      sale({ tx_hash: "0xe1", block_number: 4_000, ts: lateTs, price_native: 17 / 3_054 }),
    );
    const summary = await repair.run(harness(db, { write: true }).deps);
    const values = byHash(db);
    expect(values.get("0xd1")).toBe(17 / 2_400);
    expect(values.get("0xd2")).toBeNull();
    expect(values.get("0xd3")).toBeNull();
    // Trades on one side do not bracket a sale: the wide band judges it, as it
    // does 0xb1 (2026-08-15), with no reference trade within 14 days.
    expect(values.get("0xe1")).toBe(17 / 3_054);
    expect(values.get("0xb1")).toBe(0.0068);
    expect(summary.keptWithoutAnchor).toBe(2);
  });

  it("keeps what an earlier run wrote once the pruner deletes the trades before it, though ETH moved 12% since", async () => {
    // Review finding valuation-1: the first stored trades after a pruned sale
    // are where the pruner stopped, not the market after the sale.
    const db = new FakeDb();
    db.pairs.set(POOL, { version: "v4", token0: WETH, token1: USDG });
    db.meta.set("explorerLastBlock", "10000");
    db.dexMeta.set("lastProcessedBlock", "10000");
    // A reference trade a minute from a day before T1 to fifteen days after:
    // ETH at 2,500, and at 2,200 from five days after T1.
    let block = 1;
    for (let ts = T1 - DAY; ts <= T1 + 15 * DAY; ts += 60) {
      const price = 1 / (ts < T1 + 5 * DAY ? 2_500 : 2_200);
      db.swaps.push({ pair: POOL, ts, block: block++, log_index: 0, price, amount_native: 1 });
    }
    const rate = repair.rateFromPrices([1 / 2_500])!;
    db.sales = [
      // The route walk's value, which the first run rates.
      sale({ tx_hash: "0x0045", price_native: 6_463_786.304956382 }),
      // What the fixed normalizer wrote an hour later.
      sale({ tx_hash: "0xa2", block_number: 1_006, ts: T1 + 3_600, price_raw: "26000000", price_native: 26 / rate }),
    ];
    expect(await repair.run(harness(db, { write: true }).deps)).toMatchObject({
      written: 1,
      actions: { rated: 1, unchanged: 1 },
    });
    expect(byHash(db).get("0x0045")).toBe(17 / rate);

    // Thirteen days on, the pruner has deleted everything before T1 + 13 days:
    // the trades before both sales, and their samples.
    db.swaps = db.swaps.filter((w) => w.ts >= T1 + 13 * DAY);
    const again = await repair.run(harness(db, { write: true }).deps);
    expect(again).toMatchObject({ written: 0, actions: { rated: 0, nulled: 0, kept: 2 }, keptWithoutAnchor: 2 });
    expect(again.storeFloorTs).toBe(db.swaps[0].ts);
    expect(byHash(db)).toEqual(new Map([["0x0045", 17 / rate], ["0xa2", 26 / rate]]));
  });

  it("keeps a gap's row an earlier run kept against both anchors once the pruner breaks the bracket", async () => {
    // The floor inside the gap: the trades before the sale are gone, the ones
    // after it are whole, and they alone would put 2,740 outside 2,454 +10%.
    const db = new FakeDb();
    db.pairs.set(POOL, { version: "v4", token0: WETH, token1: USDG });
    db.meta.set("explorerLastBlock", "10000");
    db.dexMeta.set("lastProcessedBlock", "10000");
    const G0 = T1;
    const G1 = T1 + 11 * DAY;
    for (let i = 0; i < 5; i++) {
      db.swaps.push({ pair: POOL, ts: G0 - 40 + i * 10, block: 10 + i, log_index: 0, price: 1 / 2_507, amount_native: 1 });
      db.swaps.push({ pair: POOL, ts: G1 + i * 10, block: 900 + i, log_index: 0, price: 1 / 2_454, amount_native: 1 });
    }
    // Another pair traded inside the gap: the store floor lands there once the pruner passes G0.
    db.swaps.push({ pair: "0x9999999999999999999999999999999999999999", ts: G0 + 2 * DAY, block: 300, log_index: 0, price: 1, amount_native: 1 });
    const gapTs = G0 + 5 * DAY;
    db.sales = [
      sale({ tx_hash: "0xd1", block_number: 500, ts: gapTs, price_native: 17 / 2_740 }),
      sale({ tx_hash: "0xd2", block_number: 501, ts: gapTs, price_native: 17 / 3_054 }),
      sale({ tx_hash: "0xd3", block_number: 502, ts: gapTs, price_native: 17 / 2_350 }),
    ];
    const first = await repair.run(harness(db, { write: true }).deps);
    expect(first).toMatchObject({ written: 1, actions: { kept: 2, nulled: 1 }, keptWithoutAnchor: 0 });
    expect(byHash(db).get("0xd2")).toBeNull();

    db.swaps = db.swaps.filter((w) => w.ts >= G0 + DAY);
    const again = await repair.run(harness(db, { write: true }).deps);
    expect(again).toMatchObject({ written: 0, actions: { kept: 2, nulled: 0, unchanged: 1 }, keptWithoutAnchor: 2 });
    expect(again.storeFloorTs).toBe(G0 + 2 * DAY);
    expect(byHash(db).get("0xd1")).toBe(17 / 2_740);
  });

  it("keeps a value rated from a whole sample once the pruner cuts that sample short", async () => {
    const db = new FakeDb();
    db.pairs.set(POOL, { version: "v4", token0: WETH, token1: USDG });
    db.meta.set("explorerLastBlock", "10000");
    db.dexMeta.set("lastProcessedBlock", "10000");
    // The sale's five trades: three at 2,600, then two at 2,400 (median 2,600).
    [2_600, 2_600, 2_600, 2_400, 2_400].forEach((usd, i) => {
      db.swaps.push({ pair: POOL, ts: T1 - 200 + i * 45, block: 990 + i, log_index: 0, price: 1 / usd, amount_native: 1 });
    });
    db.sales = [sale({ tx_hash: "0x0045", price_native: 6_463_786.304956382 })];
    await repair.run(harness(db, { write: true }).deps);
    const whole = byHash(db).get("0x0045")!;
    expect(whole).toBe(17 / repair.rateFromPrices([1 / 2_600])!);

    // The pruner reaches into the sample: two trades at 2,400 are left. Rows
    // written meanwhile, unpriced or absurd, are still priced from them.
    db.swaps = db.swaps.filter((w) => w.ts >= T1 - 200 + 3 * 45);
    db.sales.push(
      sale({ tx_hash: "0xb3", block_number: 1_001 }),
      sale({ tx_hash: "0xb2", block_number: 1_002, price_native: 415.79 }),
    );
    const partialRate = repair.rateFromPrices([1 / 2_400, 1 / 2_400])!;
    const again = await repair.run(harness(db, { write: true }).deps);
    expect(again).toMatchObject({ written: 2, actions: { rated: 2, kept: 1 }, keptOnPartialSample: 1 });
    expect(byHash(db)).toEqual(
      new Map([["0x0045", whole], ["0xb3", 17 / partialRate], ["0xb2", 17 / partialRate]]),
    );
  });

  it("never overwrites a row that changed between its read and its write", async () => {
    const db = seededDb();
    db.beforeUpdate = () => {
      const row = db.sales.find((s) => s.tx_hash === "0xa2");
      if (row) row.price_native = 0.0101; // another writer got there first
      db.beforeUpdate = undefined;
    };
    const summary = await repair.run(harness(db, { write: true }).deps);
    expect(summary).toMatchObject({ written: 2, casSkipped: 1 });
    expect(byHash(db).get("0xa2")).toBe(0.0101);
    // The store enforces it, not this fake: the UPDATE matches only the value read.
    const update = db.statements.find((s) => s.startsWith("UPDATE nft_sales"));
    expect(update).toContain("AND s.currency = $6 AND s.price_native IS NOT DISTINCT FROM v.prev");
  });

  it("refuses to start inside the dump window, before any statement", async () => {
    const db = seededDb();
    await expect(repair.run(harness(db, {}, "2026-10-07T01:00:00Z").deps)).rejects.toThrow(repair.RefusedError);
    expect(db.statements).toEqual([]);
  });

  it("refuses a reference pool that does not pair WETH with USDG, before reading any sale", async () => {
    const db = seededDb();
    db.pairs.set(POOL, { version: "v4", token0: WETH, token1: "0x9999999999999999999999999999999999999999" });
    await expect(repair.run(harness(db).deps)).rejects.toThrow(repair.RefusedError);
    expect(db.statements.some((s) => s.includes("FROM nft_sales"))).toBe(false);
  });

  it("holds while the DEX live tail is behind and reads nothing until it is back at 350", async () => {
    const db = seededDb();
    db.dexMeta.set("lastProcessedBlock", String(10_000 - 600));
    const h = harness(db, { write: true });
    let held = 0;
    h.deps.sleep = async (ms) => {
      h.advance(ms);
      held += 1;
      // Two holds at 400 behind (inside the hysteresis), then the tail catches up.
      db.dexMeta.set("lastProcessedBlock", String(10_000 - (held < 3 ? 400 : 350)));
    };
    const summary = await repair.run(h.deps);
    expect(held).toBe(3);
    expect(summary.written).toBe(3);
    const firstRead = db.statements.findIndex((s) => s.startsWith("SELECT tx_hash"));
    const probes = db.statements.slice(0, firstRead).filter((s) => s.startsWith("SELECT value FROM dex_meta"));
    expect(probes).toHaveLength(4);
    expect(h.lines.some((l) => l.includes("gate: holding"))).toBe(true);
    expect(h.lines.some((l) => l.includes("gate: resuming"))).toBe(true);
  });

  it("holds while the explorer is far behind too", async () => {
    const db = seededDb();
    db.meta.set("explorerLastBlock", String(10_000 - 2_500));
    const h = harness(db);
    h.deps.sleep = async (ms) => {
      h.advance(ms);
      db.meta.set("explorerLastBlock", String(10_000 - 500));
    };
    const summary = await repair.run(h.deps);
    expect(summary.rows).toBe(5);
    expect(h.lines.some((l) => l.includes("explorer lag 2500"))).toBe(true);
  });

  it("fails closed when the lag cannot be measured: holds, then aborts", async () => {
    const db = seededDb();
    db.dexMeta.delete("lastProcessedBlock");
    const h = harness(db, { write: true });
    await expect(repair.run(h.deps)).rejects.toThrow(repair.AbortError);
    expect(h.sleeps).toHaveLength(4);
    expect(db.statements.some((s) => s.includes("FROM nft_sales WHERE"))).toBe(false);
    expect(db.statements.some((s) => s.startsWith("UPDATE"))).toBe(false);
  });

  it("stops before the next batch once the dump window opens, naming where to resume", async () => {
    const db = seededDb();
    // Batches of 500 blocks: [10, 509] holds the three old rows, [1010, …] the rest.
    const h = harness(db, { write: true, batchBlocks: 500, pauseMs: 60_000 }, "2026-10-07T00:29:00Z");
    const summary = await repair.run(h.deps);
    expect(summary.stoppedAtBlock).toBe(510);
    expect(summary.batches).toBe(1);
    expect(byHash(db).get("0x0045")).toBe(6_463_786.304956382); // not reached
    expect(h.lines.some((l) => l.includes("--from-block 510"))).toBe(true);
  });
});
