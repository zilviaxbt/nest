import { describe, expect, it } from "vitest";

import { ClampPnlRollupService } from "./ClampPnlRollupService";
import type { ITraderPnlRepository } from "../interfaces";
import type { Swap, TraderPnlRow } from "../types";

const TRADER = "0x00000000000000000000000000000000000000aa";
const PAIR = "0x00000000000000000000000000000000000000pp";

/** In-memory ITraderPnlRepository — whole-row semantics like the real ones. */
function fakeRepo() {
  const rows = new Map<string, TraderPnlRow>();
  const repo = {
    async getMany(keys: Array<{ trader: string; pair: string }>) {
      const out: TraderPnlRow[] = [];
      for (const k of keys) {
        const row = rows.get(`${k.trader}|${k.pair}`);
        if (row) out.push({ ...row });
      }
      return out;
    },
    async upsertMany(input: TraderPnlRow[]) {
      for (const r of input) rows.set(`${r.trader}|${r.pair}`, { ...r });
    },
  } as unknown as ITraderPnlRepository;
  return { repo, rows };
}

let seq = 0;
/** A base-is-token0 swap: buys move base OUT of the pool, sells move base IN. */
function swap(over: {
  side: "buy" | "sell";
  qty: number;
  usd: number | null;
  block?: number;
  logIndex?: number;
  trader?: string;
}): { swap: Swap; baseIsToken0: boolean } {
  seq += 1;
  const block = over.block ?? seq;
  const logIndex = over.logIndex ?? 0;
  return {
    baseIsToken0: true,
    swap: {
      id: `${block}-${logIndex}`,
      pair: PAIR,
      block,
      ts: 1_700_000_000 + block,
      txHash: `0xtx${block}`,
      logIndex,
      sender: "0x00000000000000000000000000000000000000ff",
      recipient: over.trader ?? TRADER,
      amount0In: over.side === "sell" ? String(over.qty) : "0",
      amount1In: over.side === "buy" ? "1" : "0",
      amount0Out: over.side === "buy" ? String(over.qty) : "0",
      amount1Out: over.side === "sell" ? "1" : "0",
      price: null,
      // Qty is DERIVED as usd/priceUsd — set the price so the derived qty
      // equals the intended one (null usd → null price → skip path).
      priceUsd: over.usd != null && over.usd > 0 && over.qty > 0 ? over.usd / over.qty : null,
      amountNative: null,
      amountUsd: over.usd,
    },
  };
}

function row(rows: Map<string, TraderPnlRow>) {
  return rows.get(`${TRADER}|${PAIR.toLowerCase()}`)!;
}

describe("ClampPnlRollupService — the wallet-service ruling, made global", () => {
  it("pins the canonical oversell: buy 10@$10, sell 100 for $200 → realized $10", async () => {
    // The EXACT scenario pinned in blockchain/services/wallet-service.test.ts:
    // covered = 10 of 100, pro-rata proceeds $20 minus $10 basis = $10; the
    // other $180 has unseen basis and realizes NOTHING.
    const { repo, rows } = fakeRepo();
    const svc = new ClampPnlRollupService();
    await svc.applyMany(
      [swap({ side: "buy", qty: 10, usd: 10 }), swap({ side: "sell", qty: 100, usd: 200 })],
      repo,
    );
    const r = row(rows);
    expect(r.realizedPnl).toBeCloseTo(10, 10);
    expect(r.positionQty).toBe(0);
    expect(r.boughtQty).toBe(10);
    expect(r.soldQty).toBe(100);
    expect(r.tradeCount).toBe(2);
  });

  it("buys after an oversell rebuild inventory — later round-trips score", async () => {
    // Continues the wallet-service companion case: +$70 on the clean
    // round-trip (avg = (10+50)/(10+50) = $1; $120 − 50×$1).
    const { repo, rows } = fakeRepo();
    const svc = new ClampPnlRollupService();
    await svc.applyMany(
      [
        swap({ side: "buy", qty: 10, usd: 10 }),
        swap({ side: "sell", qty: 100, usd: 200 }),
        swap({ side: "buy", qty: 50, usd: 50 }),
        swap({ side: "sell", qty: 50, usd: 120 }),
      ],
      repo,
    );
    expect(row(rows).realizedPnl).toBeCloseTo(80, 10);
  });

  it("applies in CHAIN order regardless of input order", async () => {
    const { repo, rows } = fakeRepo();
    const svc = new ClampPnlRollupService();
    // Input arrives sell-first, but the buy has the earlier block: the clamp
    // must see buy → sell (realizing $10), not sell → buy (realizing $0).
    await svc.applyMany(
      [
        swap({ side: "sell", qty: 100, usd: 200, block: 2000 }),
        swap({ side: "buy", qty: 10, usd: 10, block: 1000 }),
      ],
      repo,
    );
    expect(row(rows).realizedPnl).toBeCloseTo(10, 10);
  });

  it("carries state across batches — split application equals one batch", async () => {
    const one = fakeRepo();
    const split = fakeRepo();
    const svc = new ClampPnlRollupService();
    const trades = [
      swap({ side: "buy", qty: 10, usd: 10, block: 1 }),
      swap({ side: "sell", qty: 100, usd: 200, block: 2 }),
      swap({ side: "buy", qty: 50, usd: 50, block: 3 }),
      swap({ side: "sell", qty: 50, usd: 120, block: 4 }),
    ];
    await svc.applyMany(trades, one.repo);
    await svc.applyMany(trades.slice(0, 2), split.repo);
    await svc.applyMany(trades.slice(2), split.repo);
    expect(row(split.rows)).toEqual(row(one.rows));
  });

  it("counts unpriceable trades but moves no PnL state (the wallet-service skip)", async () => {
    const { repo, rows } = fakeRepo();
    const svc = new ClampPnlRollupService();
    await svc.applyMany(
      [swap({ side: "buy", qty: 10, usd: null }), swap({ side: "sell", qty: 5, usd: 0 })],
      repo,
    );
    const r = row(rows);
    expect(r.tradeCount).toBe(2);
    expect(r.boughtQty).toBe(0);
    expect(r.realizedPnl).toBe(0);
    expect(r.positionQty).toBe(0);
    // ...and the board must be able to say so: neither trade scored.
    expect(r.pricedTradeCount).toBe(0);
  });

  it("reports coverage: pricedTradeCount counts only trades that scored", async () => {
    // Roughly half of archived swaps carry no usable price, so a row that
    // claims "all-time realized PnL" over N trades is claiming too much. The
    // board publishes this ratio; it has to be exact.
    const { repo, rows } = fakeRepo();
    const svc = new ClampPnlRollupService();
    await svc.applyMany(
      [
        swap({ side: "buy", qty: 10, usd: 10, block: 1 }),
        swap({ side: "buy", qty: 999, usd: null, block: 2 }),
        swap({ side: "sell", qty: 10, usd: 30, block: 3 }),
      ],
      repo,
    );
    const r = row(rows);
    expect(r.tradeCount).toBe(3);
    expect(r.pricedTradeCount).toBe(2);
    // The unpriced buy contributed no basis, so it cannot inflate the result:
    // $30 proceeds − $10 basis = $20, exactly as if it had never existed.
    expect(r.realizedPnl).toBeCloseTo(20, 10);
  });

  it("accumulates coverage across batches like every other field", async () => {
    const { repo, rows } = fakeRepo();
    const svc = new ClampPnlRollupService();
    await svc.applyMany([swap({ side: "buy", qty: 1, usd: 5, block: 1 })], repo);
    await svc.applyMany([swap({ side: "buy", qty: 1, usd: null, block: 2 })], repo);
    await svc.applyMany([swap({ side: "buy", qty: 1, usd: 7, block: 3 })], repo);
    const r = row(rows);
    expect(r.tradeCount).toBe(3);
    expect(r.pricedTradeCount).toBe(2);
  });

  it("drops swaps without a valid trader address entirely", async () => {
    const { repo, rows } = fakeRepo();
    const svc = new ClampPnlRollupService();
    const bad = swap({ side: "buy", qty: 10, usd: 10 });
    bad.swap = { ...bad.swap, recipient: "", sender: "not-an-address" };
    await svc.applyMany([bad], repo);
    expect(rows.size).toBe(0);
  });
});
