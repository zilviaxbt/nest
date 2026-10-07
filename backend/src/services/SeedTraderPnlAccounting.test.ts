import { describe, expect, it } from "vitest";

import {
  apply,
  compareRules,
  createSeedState,
  DUST_SELL_USD as SEED_DUST_SELL_USD,
  type ArchiveSwapRow,
} from "../../scripts/lib/trader-pnl-accumulator.mjs";
import { ClampPnlRollupService, DUST_SELL_USD } from "./ClampPnlRollupService";
import type { ITraderPnlRepository } from "../interfaces";
import type { Swap, TraderPnlRow } from "../types";

/**
 * The reseed's clamp rule (scripts/lib/trader-pnl-accumulator.mjs, the module
 * scripts/seed-trader-pnl.mjs imports), tested by import rather than by
 * executing the database script.
 */

const TRADER = "0x00000000000000000000000000000000000000aa";
const POOL = "0x00000000000000000000000000000000000000pp";
const TOKEN = "0x00000000000000000000000000000000000000bb";
const KEY = `${TRADER}|${TOKEN}`;

interface Trade {
  side: "buy" | "sell";
  usd: number | null;
  price: number | null;
}

/** swap_archive rows exactly as the walk reads them: BIGINTs arrive as strings. */
function archiveRow(t: Trade, block: number, pair = POOL, trader = TRADER): ArchiveSwapRow {
  return {
    trader,
    pair,
    side: t.side,
    amount_usd: t.usd,
    price_usd: t.price,
    ts: String(1_700_000_000 + block),
    block: String(block),
  };
}

function seed(trades: Trade[], compare = false) {
  const state = createSeedState(new Map([[POOL, TOKEN]]), { compare });
  trades.forEach((t, i) => apply(state, archiveRow(t, i + 1)));
  return state;
}

/** The same chain-ordered trades through the live rollup, one block each. */
async function live(trades: Trade[]): Promise<TraderPnlRow> {
  const rows = new Map<string, TraderPnlRow>();
  const repo = {
    async getMany(keys: Array<{ trader: string; token: string }>) {
      return keys.flatMap((k) => {
        const r = rows.get(`${k.trader}|${k.token}`);
        return r ? [{ ...r }] : [];
      });
    },
    async upsertMany(input: TraderPnlRow[]) {
      for (const r of input) rows.set(`${r.trader}|${r.token}`, { ...r });
    },
  } as unknown as ITraderPnlRepository;
  const entries = trades.map((t, i): { swap: Swap; baseIsToken0: boolean; baseToken: string } => {
    const block = i + 1;
    return {
      baseIsToken0: true,
      baseToken: TOKEN,
      swap: {
        id: `${block}-0`,
        pair: POOL,
        block,
        ts: 1_700_000_000 + block,
        txHash: `0xtx${block}`,
        logIndex: 0,
        sender: TRADER,
        recipient: TRADER,
        // Direction only: a buy moves base OUT of the pool.
        amount0In: t.side === "sell" ? "1" : "0",
        amount1In: t.side === "buy" ? "1" : "0",
        amount0Out: t.side === "buy" ? "1" : "0",
        amount1Out: t.side === "sell" ? "1" : "0",
        price: null,
        priceUsd: t.price,
        amountNative: null,
        amountUsd: t.usd,
      },
    };
  });
  await new ClampPnlRollupService().applyMany(entries, repo);
  return rows.get(KEY)!;
}

const FIELDS = [
  "boughtQty",
  "boughtUsd",
  "soldQty",
  "soldUsd",
  "positionQty",
  "retiredQty",
  "realizedPnl",
  "tradeCount",
  "pricedTradeCount",
  "lastBlock",
  "firstTs",
  "lastTs",
] as const;

/** Deterministic PRNG (mulberry32), so a failing sequence reproduces. */
function rng(seedValue: number): () => number {
  let a = seedValue >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A random history mixing every branch: priced, unknown-USD, dust, overflow. */
function randomTrades(next: () => number, n: number): Trade[] {
  const cents = (lo: number, hi: number) => Math.round((lo + next() * (hi - lo)) * 100) / 100;
  return Array.from({ length: n }, (): Trade => {
    const side = next() < 0.5 ? "buy" : "sell";
    const kind = next();
    if (kind < 0.6) return { side, usd: cents(1, 1_000), price: cents(0.01, 50) };
    if (kind < 0.75) return { side, usd: null, price: null };
    if (kind < 0.85) return { side, usd: cents(0, 0.99), price: null };
    if (kind < 0.95) return { side, usd: cents(1, 1_000), price: null };
    return { side, usd: cents(1, 1_000), price: Number.MIN_VALUE };
  });
}

describe("seed-trader-pnl accounting (scripts/lib/trader-pnl-accumulator.mjs)", () => {
  it("retires inventory on an unpriced sell so a later priced sell cannot reuse its basis", () => {
    // HostDudes' case: buy 10 @ $10, an unpriced sell, then sell 10 @ $100.
    // Before the 2026-10-07 amendment the last sell realized +$900 against
    // inventory that had already left the wallet.
    const state = seed([
      { side: "buy", usd: 100, price: 10 },
      { side: "sell", usd: null, price: null },
      { side: "sell", usd: 1000, price: 100 },
    ]);
    expect(state.acc.get(KEY)).toMatchObject({
      positionQty: 0,
      retiredQty: 0,
      realizedPnl: 0,
      tradeCount: 3,
      pricedTradeCount: 2,
    });
    expect(state.retirements).toBe(1);
  });

  it("realizes a LOSS on retired inventory but never a gain (review 96b-1)", () => {
    // Buy 100 @ $1, one unpriced sell, the other 99 sold priced at $0.10:
    // −$89.10, as the 2026-08-23 rule booked it. Zeroing the position outright
    // realized $0 here, so one dust sell before a dump erased the loss.
    const losing = seed([
      { side: "buy", usd: 100, price: 1 },
      { side: "sell", usd: null, price: null },
      { side: "sell", usd: 9.9, price: 0.1 },
    ]).acc.get(KEY)!;
    expect(losing.realizedPnl).toBeCloseTo(-89.1, 9);
    expect(losing.positionQty).toBe(0);
    expect(losing.retiredQty).toBeCloseTo(1, 9);

    // The profitable twin realizes nothing: that gain could be basis spent twice.
    const winning = seed([
      { side: "buy", usd: 100, price: 1 },
      { side: "sell", usd: null, price: null },
      { side: "sell", usd: 990, price: 10 },
    ]).acc.get(KEY)!;
    expect(winning.realizedPnl).toBe(0);
  });

  it("retires nothing on an unpriced sell whose known USD value is dust (review 96b-5)", () => {
    expect(SEED_DUST_SELL_USD).toBe(DUST_SELL_USD);
    const dust = seed([
      { side: "buy", usd: 100, price: 10 },
      { side: "sell", usd: 0.5, price: null }, // USD known, price nulled by the dust check
      { side: "sell", usd: 0, price: 1 }, // known zero is dust too
      { side: "sell", usd: 1000, price: 100 },
    ]);
    expect(dust.retirements).toBe(0);
    expect(dust.acc.get(KEY)).toMatchObject({ realizedPnl: 900, retiredQty: 0, pricedTradeCount: 2 });

    // At the floor the sell retires; so does one whose USD value is unknown.
    for (const usd of [DUST_SELL_USD, null]) {
      const state = seed([
        { side: "buy", usd: 100, price: 10 },
        { side: "sell", usd, price: null },
      ]);
      expect(state.acc.get(KEY), String(usd)).toMatchObject({ positionQty: 0, retiredQty: 10 });
      expect(state.retirements).toBe(1);
    }
  });

  it("never carries a stale flag: seeded rows are written stale = false", () => {
    const state = seed([
      { side: "buy", usd: 100, price: 10 },
      { side: "sell", usd: null, price: null },
    ]);
    expect(state.acc.get(KEY)).not.toHaveProperty("stale");
  });

  it("keeps realized history and rebuilds from later priced buys", () => {
    const state = seed([
      { side: "buy", usd: 100, price: 10 }, // 10 @ $10
      { side: "sell", usd: 100, price: 20 }, // 5 @ $20 → +$50
      { side: "sell", usd: null, price: null }, // retires the other 5
      { side: "buy", usd: 100, price: 10 }, // 10 @ $10 rebuilds
      { side: "sell", usd: 300, price: 20 }, // 15 @ $20: the rebuilt 10 → +$100; the retired 5 would gain, so 0
    ]);
    // Without the retirement the leftover 5 would be covered too: +$200.
    expect(state.acc.get(KEY)).toMatchObject({ realizedPnl: 150, positionQty: 0, retiredQty: 0, pricedTradeCount: 4 });
  });

  it("counts a retirement only when an unpriced sell retired a real position", () => {
    const state = seed([
      { side: "sell", usd: null, price: null }, // nothing tracked yet
      { side: "buy", usd: null, price: null }, // unpriced buy: no basis, no retirement
      { side: "buy", usd: 10, price: 1 },
      { side: "sell", usd: 0, price: 1 }, // zero-USD sell: unpriced, and dust
      { side: "sell", usd: null, price: null }, // retires the 10
      { side: "sell", usd: null, price: null }, // already zero
    ]);
    expect(state.retirements).toBe(1);
    expect(state.acc.get(KEY)).toMatchObject({ positionQty: 0, retiredQty: 10, tradeCount: 6, pricedTradeCount: 1 });
  });

  it("treats an overflowing derived quantity as unpriced", () => {
    const state = seed([
      { side: "buy", usd: 100, price: 10 },
      { side: "sell", usd: 100, price: Number.MIN_VALUE }, // usd / price = Infinity
    ]);
    expect(state.acc.get(KEY)).toMatchObject({
      positionQty: 0,
      retiredQty: 10,
      realizedPnl: 0,
      soldQty: 0,
      pricedTradeCount: 1,
    });
  });

  it("drops swaps on pools the pairs table never learned about, and counts them", () => {
    const state = createSeedState(new Map([[POOL, TOKEN]]));
    apply(state, archiveRow({ side: "buy", usd: 10, price: 1 }, 1, "0x00000000000000000000000000000000000000zz"));
    expect(state.acc.size).toBe(0);
    expect(state.unmappedPools).toBe(1);
  });

  it("tracks dirtied keys only once the bulk insert has armed the set", () => {
    const state = createSeedState(new Map([[POOL, TOKEN]]));
    apply(state, archiveRow({ side: "buy", usd: 10, price: 1 }, 1));
    expect(state.dirty).toBeNull();
    state.dirty = new Set();
    apply(state, archiveRow({ side: "sell", usd: 20, price: 2 }, 2));
    expect([...state.dirty]).toEqual([KEY]);
  });

  it("matches the live rollup (ClampPnlRollupService) on the same chain-ordered trades", async () => {
    // seed + live must share units and rule (the seed's DOCTRINE); one list
    // covering every branch runs through both and must land on the same row.
    const trades: Trade[] = [
      { side: "buy", usd: 10, price: 1 },
      { side: "sell", usd: 200, price: 2 }, // oversell: only 10 covered
      { side: "buy", usd: 50, price: 0.5 },
      { side: "sell", usd: null, price: null }, // retires the 100
      { side: "sell", usd: 30, price: 1 }, // 30 retired at a gain: realizes nothing
      { side: "buy", usd: null, price: 3 }, // unpriced buy: no basis
      { side: "buy", usd: 40, price: 2 },
      { side: "sell", usd: 30, price: 3 }, // 10 of the 20 → realizes
      { side: "sell", usd: 0.4, price: null }, // known dust: retires nothing
      { side: "sell", usd: 5, price: Number.MIN_VALUE }, // overflow → retires the other 10
      { side: "buy", usd: 9, price: 3 },
      { side: "sell", usd: 12, price: 4 },
      { side: "sell", usd: 8, price: 0.1 }, // 80 out of retired inventory at a loss
    ];
    const state = seed(trades);
    const seeded = state.acc.get(KEY)!;
    const liveRow = await live(trades);

    for (const field of FIELDS) expect(seeded[field], field).toBeCloseTo(liveRow[field], 9);
    expect(liveRow.stale).toBe(false);
    // And the case is not vacuous: it retired twice, realized something, and
    // the last sell's loss came out of retired inventory.
    expect(state.retirements).toBe(2);
    expect(seeded.realizedPnl).not.toBe(0);
    expect(seeded.realizedPnl).toBeLessThan(seed(trades.slice(0, -1)).acc.get(KEY)!.realizedPnl);
  });

  it("keeps seed and live identical, and never realizes above the 2026-08-23 rule, on random histories", async () => {
    const next = rng(0x96b);
    for (let n = 0; n < 150; n++) {
      const trades = randomTrades(next, 1 + Math.floor(next() * 30));
      const a = seed(trades, true).acc.get(KEY)!;
      const label = JSON.stringify(trades);
      // Retirement only moves inventory between the two buckets, and it can
      // only take gains away, never add them.
      expect(a.positionQty + a.retiredQty, label).toBeCloseTo(a.basePositionQty!, 6);
      expect(a.realizedPnl, label).toBeLessThanOrEqual(a.baseRealizedPnl! + 1e-6);
      const liveRow = await live(trades);
      for (const field of FIELDS) expect(a[field], `${field} ${label}`).toBeCloseTo(liveRow[field], 9);
    }
  });
});

describe("compareRules (the dry run's amendment-vs-2026-08-23 report, review 96b-3)", () => {
  /** Three traders in one walk: a hidden gain, a closed open position, an untouched row. */
  function walk() {
    const traders = {
      gain: "0x00000000000000000000000000000000000000a1",
      held: "0x00000000000000000000000000000000000000a2",
      plain: "0x00000000000000000000000000000000000000a3",
    };
    const state = createSeedState(new Map([[POOL, TOKEN]]), { compare: true });
    let block = 0;
    const put = (trader: string, t: Trade) => apply(state, archiveRow(t, ++block, POOL, trader));
    // gain: buy 10 @ $10, unpriced sell, sell 10 @ $100. Old rule +$900, now $0.
    put(traders.gain, { side: "buy", usd: 100, price: 10 });
    put(traders.gain, { side: "sell", usd: null, price: null });
    put(traders.gain, { side: "sell", usd: 1000, price: 100 });
    // held: buy 5, unpriced sell. Realized unchanged, but the open position closes.
    put(traders.held, { side: "buy", usd: 50, price: 10 });
    put(traders.held, { side: "sell", usd: null, price: null });
    // plain: a priced round trip, identical under both rules.
    put(traders.plain, { side: "buy", usd: 10, price: 1 });
    put(traders.plain, { side: "sell", usd: 20, price: 2 });
    return { state, traders };
  }

  it("counts rows changed, which way realized moved, closed positions and the biggest moves", () => {
    const { state, traders } = walk();
    const cmp = compareRules(state, 50);
    expect(cmp).toMatchObject({
      rows: 3,
      changed: 2,
      fell: 1,
      rose: 0,
      closed: 1,
      baseOpen: 1,
      open: 0,
    });
    expect(cmp.baseRealized).toBeCloseTo(910, 9);
    expect(cmp.realized).toBeCloseTo(10, 9);
    expect(cmp.top).toEqual([{ key: `${traders.gain}|${TOKEN}`, before: 900, after: 0 }]);
  });

  it("keeps only the topN biggest moves, largest first", () => {
    const state = createSeedState(new Map([[POOL, TOKEN]]), { compare: true });
    let block = 0;
    for (const [i, size] of [3, 1, 4, 2].entries()) {
      const trader = `0x${String(i + 1).padStart(40, "b")}`;
      apply(state, archiveRow({ side: "buy", usd: 10, price: 1 }, ++block, POOL, trader));
      apply(state, archiveRow({ side: "sell", usd: null, price: null }, ++block, POOL, trader));
      apply(state, archiveRow({ side: "sell", usd: 10 + size * 10, price: 1 + size }, ++block, POOL, trader));
    }
    const cmp = compareRules(state, 2);
    expect(cmp.top.map((m) => m.before - m.after)).toEqual([40, 30]);
    expect(cmp.fell).toBe(4);
  });

  it("refuses a state that was not walked in compare mode", () => {
    expect(() => compareRules(createSeedState(new Map()))).toThrow(/compare/);
  });
});
