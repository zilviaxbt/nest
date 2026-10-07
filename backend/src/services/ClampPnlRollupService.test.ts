import { describe, expect, it } from "vitest";

import { ClampPnlRollupService, DUST_SELL_USD } from "./ClampPnlRollupService";
import type { ITraderPnlRepository } from "../interfaces";
import type { Swap, TraderPnlRow } from "../types";

const TRADER = "0x00000000000000000000000000000000000000aa";
const PAIR = "0x00000000000000000000000000000000000000pp";
const TOKEN = "0x00000000000000000000000000000000000000bb";

/** In-memory ITraderPnlRepository — whole-row semantics like the real ones. */
function fakeRepo() {
  const rows = new Map<string, TraderPnlRow>();
  const repo = {
    async getMany(keys: Array<{ trader: string; token: string }>) {
      const out: TraderPnlRow[] = [];
      for (const k of keys) {
        const row = rows.get(`${k.trader}|${k.token}`);
        if (row) out.push({ ...row });
      }
      return out;
    },
    async upsertMany(input: TraderPnlRow[]) {
      for (const r of input) rows.set(`${r.trader}|${r.token}`, { ...r });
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
  /** Which pool the fill happened in — must NOT affect the accounting. */
  pair?: string;
  token?: string;
}): { swap: Swap; baseIsToken0: boolean; baseToken: string } {
  seq += 1;
  const block = over.block ?? seq;
  const logIndex = over.logIndex ?? 0;
  return {
    baseIsToken0: true,
    baseToken: over.token ?? TOKEN,
    swap: {
      id: `${block}-${logIndex}`,
      pair: over.pair ?? PAIR,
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
  return rows.get(`${TRADER}|${TOKEN}`)!;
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

  it("counts unpriceable trades without inventing realized PnL", async () => {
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

  it("retires inventory after an unpriced sell across batches", async () => {
    // Retirement is the rule, not a refusal: it never sets `stale`, which the
    // box's reseed watcher counts and only an out-of-order swap may raise.
    const { repo, rows } = fakeRepo();
    const svc = new ClampPnlRollupService();
    await svc.applyMany([swap({ side: "buy", qty: 10, usd: 100, block: 1 })], repo);
    await svc.applyMany([swap({ side: "sell", qty: 10, usd: null, block: 2 })], repo);
    expect(row(rows)).toMatchObject({ positionQty: 0, realizedPnl: 0, stale: false, pricedTradeCount: 1 });
    await svc.applyMany([swap({ side: "sell", qty: 10, usd: 1000, block: 3 })], repo);
    expect(row(rows).realizedPnl).toBe(0);
    // A newly observed buy restores covered inventory; the lifetime-average
    // cost convention remains unchanged.
    await svc.applyMany([swap({ side: "buy", qty: 10, usd: 100, block: 4 }),
      swap({ side: "sell", qty: 10, usd: 200, block: 5 })], repo);
    expect(row(rows).realizedPnl).toBe(100);
    expect(row(rows).stale).toBe(false);
  });

  it("leaves `stale` exactly as the order guard set it when an unpriced sell retires", async () => {
    // The flag keeps its one meaning both ways: retirement neither raises it
    // nor clears a real refusal, so `count(*) where stale` stays the number
    // of rows a reseed would restore.
    const { repo, rows } = fakeRepo();
    const svc = new ClampPnlRollupService();
    await svc.applyMany([swap({ side: "buy", qty: 10, usd: 100, block: 50 })], repo);
    await svc.applyMany([swap({ side: "sell", qty: 10, usd: 900, block: 10 })], repo); // refused
    expect(row(rows).stale).toBe(true);
    await svc.applyMany([swap({ side: "sell", qty: 10, usd: null, block: 60 })], repo); // retires
    expect(row(rows)).toMatchObject({ positionQty: 0, realizedPnl: 0, stale: true });
  });

  it("preserves realized history but refuses overflowing valuation quantities", async () => {
    const { repo, rows } = fakeRepo();
    const svc = new ClampPnlRollupService();
    await svc.applyMany([swap({ side: "buy", qty: 10, usd: 100, block: 1 }),
      swap({ side: "sell", qty: 5, usd: 100, block: 2 })], repo);
    const overflow = swap({ side: "sell", qty: 5, usd: 100, block: 3 });
    overflow.swap = { ...overflow.swap, priceUsd: Number.MIN_VALUE };
    await svc.applyMany([overflow], repo);
    expect(row(rows)).toMatchObject({ realizedPnl: 50, positionQty: 0, stale: false, pricedTradeCount: 2 });
  });

  it("realizes a LOSS on retired inventory but never a gain (review 96b-1)", async () => {
    // Buy 100 @ $1, the token dumps, one unpriced sell (a USDG pool, the
    // dust check, an ETH/USD outage), then the other 99 sold priced. Zeroing
    // the position outright realized $0 here and hid the loss; the 2026-08-23
    // rule realized −$89.10, and so must the amendment.
    const losing = fakeRepo();
    const svc = new ClampPnlRollupService();
    await svc.applyMany([swap({ side: "buy", qty: 100, usd: 100, block: 1 })], losing.repo);
    await svc.applyMany([swap({ side: "sell", qty: 1, usd: null, block: 2 })], losing.repo);
    expect(row(losing.rows)).toMatchObject({ positionQty: 0, retiredQty: 100 });
    await svc.applyMany([swap({ side: "sell", qty: 99, usd: 9.9, block: 3 })], losing.repo);
    expect(row(losing.rows).realizedPnl).toBeCloseTo(-89.1, 9);
    expect(row(losing.rows).retiredQty).toBeCloseTo(1, 9);
    expect(row(losing.rows).stale).toBe(false);

    // The profitable twin books nothing: a gain on inventory whose disposal
    // was lost could be basis spent twice (#96's bug, +$891 here).
    const winning = fakeRepo();
    await svc.applyMany([
      swap({ side: "buy", qty: 100, usd: 100, block: 1 }),
      swap({ side: "sell", qty: 1, usd: null, block: 2 }),
      swap({ side: "sell", qty: 99, usd: 990, block: 3 }),
    ], winning.repo);
    expect(row(winning.rows)).toMatchObject({ realizedPnl: 0, positionQty: 0 });
    expect(row(winning.rows).retiredQty).toBeCloseTo(1, 9);
  });

  it("draws retired inventory down once, after the tracked position", async () => {
    const { repo, rows } = fakeRepo();
    const svc = new ClampPnlRollupService();
    await svc.applyMany([
      swap({ side: "buy", qty: 10, usd: 100 }), // 10 @ $10
      swap({ side: "sell", qty: 10, usd: null }), // retires all 10
      swap({ side: "buy", qty: 5, usd: 50 }), // 5 tracked @ $10 (avg stays $10)
      swap({ side: "sell", qty: 8, usd: 40 }), // 8 @ $5: 5 tracked −$25, 3 retired −$15
      swap({ side: "sell", qty: 10, usd: 50 }), // 7 retired left −$35; the other 3 have no basis
      swap({ side: "sell", qty: 10, usd: 20 }), // nothing left to draw on: realizes nothing
    ], repo);
    expect(row(rows)).toMatchObject({ positionQty: 0, retiredQty: 0 });
    expect(row(rows).realizedPnl).toBeCloseTo(-75, 9);
  });

  it("retires nothing on an unpriced sell whose known USD value is dust (review 96b-5)", async () => {
    // Trader is the swap's recipient, so anyone can credit a victim with a
    // dust sell that fails the reserve-ratio check: USD known, price nulled.
    // That must not retire the victim's position.
    const { repo, rows } = fakeRepo();
    const svc = new ClampPnlRollupService();
    const dust = swap({ side: "sell", qty: 1, usd: DUST_SELL_USD - 0.01, block: 2 });
    dust.swap = { ...dust.swap, priceUsd: null };
    await svc.applyMany([swap({ side: "buy", qty: 10, usd: 100, block: 1 }), dust], repo);
    expect(row(rows)).toMatchObject({ positionQty: 10, retiredQty: 0, pricedTradeCount: 1, tradeCount: 2 });
    await svc.applyMany([swap({ side: "sell", qty: 10, usd: 1000, block: 3 })], repo);
    expect(row(rows).realizedPnl).toBeCloseTo(900, 9);

    // At the floor, or with the USD value unknown, the sell retires.
    for (const usd of [DUST_SELL_USD, null]) {
      const t = fakeRepo();
      const unpriced = swap({ side: "sell", qty: 1, usd: usd ?? 5, block: 2 });
      unpriced.swap = { ...unpriced.swap, priceUsd: null, amountUsd: usd };
      await svc.applyMany([swap({ side: "buy", qty: 10, usd: 100, block: 1 }), unpriced], t.repo);
      expect(row(t.rows), String(usd)).toMatchObject({ positionQty: 0, retiredQty: 10 });
    }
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

  it("accounts a coin as ONE position across all of its pools", async () => {
    // Owner ruling 2026-08-23. Buy cheap on one pool, sell on another: per-POOL
    // the sell would find no basis there (or, worse, a flattering one), and the
    // leaderboard would disagree with the wallet page over the same trader.
    // Per TOKEN the two fills are one position: $200 proceeds − $10 basis.
    const { repo, rows } = fakeRepo();
    const svc = new ClampPnlRollupService();
    const V3 = "0x00000000000000000000000000000000000000v3";
    const V2 = "0x00000000000000000000000000000000000000v2";
    await svc.applyMany(
      [
        swap({ side: "buy", qty: 10, usd: 10, block: 1, pair: V3 }),
        swap({ side: "sell", qty: 10, usd: 200, block: 2, pair: V2 }),
      ],
      repo,
    );
    // One row, not two.
    expect(rows.size).toBe(1);
    const r = row(rows);
    expect(r.token).toBe(TOKEN);
    expect(r.realizedPnl).toBeCloseTo(190, 10);
    expect(r.positionQty).toBe(0);
    expect(r.tradeCount).toBe(2);
  });

  it("keeps different tokens in different positions", async () => {
    const OTHER = "0x00000000000000000000000000000000000000cc";
    const { repo, rows } = fakeRepo();
    const svc = new ClampPnlRollupService();
    await svc.applyMany(
      [
        swap({ side: "buy", qty: 10, usd: 10, block: 1 }),
        swap({ side: "sell", qty: 10, usd: 50, block: 2, token: OTHER }),
      ],
      repo,
    );
    expect(rows.size).toBe(2);
    // The other token's sell has no basis of its own and must score nothing —
    // it must NOT reach across into this token's inventory.
    expect(rows.get(`${TRADER}|${OTHER}`)!.realizedPnl).toBe(0);
    expect(row(rows).realizedPnl).toBe(0);
    expect(row(rows).positionQty).toBe(10);
  });

  it("REFUSES an out-of-order swap rather than inventing profit from it", async () => {
    // GapReplayer pushes previously-skipped ranges back through the live
    // pipeline, so an OLD sell can arrive after newer buys already scored.
    // Applied naively it realizes against inventory bought later — profit that
    // did not exist at that moment, which is precisely the thing we accuse the
    // competition of. The row must refuse it and admit it is short instead.
    const { repo, rows } = fakeRepo();
    const svc = new ClampPnlRollupService();
    await svc.applyMany([swap({ side: "buy", qty: 100, usd: 100, block: 5000 })], repo);
    await svc.applyMany([swap({ side: "sell", qty: 100, usd: 900, block: 1000 })], repo);
    const r = row(rows);
    expect(r.realizedPnl).toBe(0); // NOT +800
    expect(r.positionQty).toBe(100);
    expect(r.soldQty).toBe(0);
    expect(r.stale).toBe(true);
    expect(r.tradeCount).toBe(2); // the trade happened; it just did not score
    expect(r.pricedTradeCount).toBe(1);
  });

  it("keeps the watermark at the batch high-water mark, not the last row seen", async () => {
    const { repo, rows } = fakeRepo();
    const svc = new ClampPnlRollupService();
    await svc.applyMany(
      [
        swap({ side: "buy", qty: 1, usd: 1, block: 100 }),
        swap({ side: "buy", qty: 1, usd: 1, block: 300 }),
      ],
      repo,
    );
    expect(row(rows).lastBlock).toBe(300);
    // A later batch at block 200 is behind the watermark: refused.
    await svc.applyMany([swap({ side: "sell", qty: 2, usd: 50, block: 200 })], repo);
    expect(row(rows).realizedPnl).toBe(0);
    expect(row(rows).stale).toBe(true);
  });

  it("still accepts same-block swaps — equal is not out of order", async () => {
    // Two fills in one block are contemporaneous; the batch sort already puts
    // them in logIndex order, so refusing them would drop honest trades.
    const { repo, rows } = fakeRepo();
    const svc = new ClampPnlRollupService();
    await svc.applyMany(
      [
        swap({ side: "buy", qty: 10, usd: 10, block: 42, logIndex: 1 }),
        swap({ side: "sell", qty: 10, usd: 30, block: 42, logIndex: 2 }),
      ],
      repo,
    );
    const r = row(rows);
    expect(r.realizedPnl).toBeCloseTo(20, 10);
    expect(r.stale).toBe(false);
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
