import { describe, expect, it } from "vitest";

import {
  apply,
  createSeedState,
  type ArchiveSwapRow,
} from "../../scripts/lib/trader-pnl-accumulator.mjs";
import { ClampPnlRollupService } from "./ClampPnlRollupService";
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
function archiveRow(t: Trade, block: number, pair = POOL): ArchiveSwapRow {
  return {
    trader: TRADER,
    pair,
    side: t.side,
    amount_usd: t.usd,
    price_usd: t.price,
    ts: String(1_700_000_000 + block),
    block: String(block),
  };
}

function seed(trades: Trade[]) {
  const state = createSeedState(new Map([[POOL, TOKEN]]));
  trades.forEach((t, i) => apply(state, archiveRow(t, i + 1)));
  return state;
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
      realizedPnl: 0,
      tradeCount: 3,
      pricedTradeCount: 2,
    });
    expect(state.retirements).toBe(1);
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
      { side: "sell", usd: 300, price: 20 }, // 15 @ $20: only the rebuilt 10 are covered → +$100
    ]);
    // Without the retirement the leftover 5 would be covered too: +$200.
    expect(state.acc.get(KEY)).toMatchObject({ realizedPnl: 150, positionQty: 0, pricedTradeCount: 4 });
  });

  it("counts a retirement only when an unpriced sell zeroed a real position", () => {
    const state = seed([
      { side: "sell", usd: null, price: null }, // nothing tracked yet
      { side: "buy", usd: null, price: null }, // unpriced buy: no basis, no retirement
      { side: "buy", usd: 10, price: 1 },
      { side: "sell", usd: 0, price: 1 }, // zero-USD sell is unpriced too
      { side: "sell", usd: null, price: null }, // already zero
    ]);
    expect(state.retirements).toBe(1);
    expect(state.acc.get(KEY)).toMatchObject({ positionQty: 0, tradeCount: 5, pricedTradeCount: 1 });
  });

  it("treats an overflowing derived quantity as unpriced", () => {
    const state = seed([
      { side: "buy", usd: 100, price: 10 },
      { side: "sell", usd: 100, price: Number.MIN_VALUE }, // usd / price = Infinity
    ]);
    expect(state.acc.get(KEY)).toMatchObject({ positionQty: 0, realizedPnl: 0, soldQty: 0, pricedTradeCount: 1 });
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
      { side: "sell", usd: 30, price: 1 }, // nothing covered
      { side: "buy", usd: null, price: 3 }, // unpriced buy: no basis
      { side: "buy", usd: 40, price: 2 },
      { side: "sell", usd: 30, price: 3 }, // 10 of the 20 → realizes
      { side: "sell", usd: 5, price: Number.MIN_VALUE }, // overflow → retires
      { side: "buy", usd: 9, price: 3 },
      { side: "sell", usd: 12, price: 4 },
    ];
    const seeded = seed(trades).acc.get(KEY)!;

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
    const live = trades.map((t, i): { swap: Swap; baseIsToken0: boolean; baseToken: string } => {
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
    await new ClampPnlRollupService().applyMany(live, repo);
    const liveRow = rows.get(KEY)!;

    for (const field of [
      "boughtQty",
      "boughtUsd",
      "soldQty",
      "soldUsd",
      "positionQty",
      "realizedPnl",
      "tradeCount",
      "pricedTradeCount",
      "lastBlock",
      "firstTs",
      "lastTs",
    ] as const) {
      expect(seeded[field], field).toBeCloseTo(liveRow[field], 9);
    }
    expect(liveRow.stale).toBe(false);
    // And the case is not vacuous: it realized something and retired twice.
    expect(seeded.realizedPnl).not.toBe(0);
  });
});
