/**
 * The trader_pnl clamp accumulator that scripts/seed-trader-pnl.mjs walks the
 * whole swap_archive into. It lives in its own module so the accounting is
 * tested by import (src/services/SeedTraderPnlAccounting.test.ts) instead of
 * by slicing the script's source text, and the walk's plumbing (pool → token
 * resolution, dirty tracking, counters) is tested with it.
 *
 * Same doctrine as the seed: plain Node ESM, no imports from src/. The rule is
 * MIRRORED from src/services/ClampPnlRollupService.ts (owner oversell ruling
 * 2026-08-23, amended 2026-10-07: an unpriced sell retires the position) and
 * must stay identical to it; the parity test runs one trade list through
 * both. Types live in trader-pnl-accumulator.d.mts, kept in step by hand.
 */

/**
 * Fresh walk state.
 *
 * `acc` holds one clamp accumulator per `trader|token` and deliberately NO
 * strings per entry: trader and token are recovered from the key at write
 * time, because at millions of keys the duplicated address strings alone cost
 * hundreds of MB. `dirty` stays null until the bulk insert has run; the seed
 * then sets it to a Set, and every key touched after that lands in it.
 *
 * @param {ReadonlyMap<string, string>} poolToken pool address → its traded
 *   (non-quote) token, both lowercase.
 */
export function createSeedState(poolToken) {
  return { poolToken, acc: new Map(), dirty: null, unmappedPools: 0, retirements: 0 };
}

/**
 * Apply one swap_archive row to its accumulator. Rows MUST arrive in chain
 * order (block, log_index): the clamp is order-sensitive, and unlike the live
 * rollup this walk needs no out-of-order guard because it IS chain order.
 */
export function apply(state, row) {
  const token = state.poolToken.get(row.pair);
  if (!token) {
    // A pool the pairs table never learned about. Keying it by pool address
    // would invent a fake token, so drop it and report the count rather than
    // silently mixing two units in one table.
    state.unmappedPools += 1;
    return;
  }
  const key = `${row.trader}|${token}`;
  let a = state.acc.get(key);
  if (a === undefined) {
    a = {
      boughtQty: 0, boughtUsd: 0, soldQty: 0, soldUsd: 0,
      positionQty: 0, realizedPnl: 0, tradeCount: 0, pricedTradeCount: 0,
      lastBlock: 0, firstTs: 0, lastTs: 0,
    };
    state.acc.set(key, a);
  }
  if (state.dirty !== null) state.dirty.add(key);

  const ts = Number(row.ts);
  a.tradeCount += 1;
  a.firstTs = a.firstTs === 0 ? ts : Math.min(a.firstTs, ts);
  a.lastTs = Math.max(a.lastTs, ts);
  // This walk IS chain order, so the watermark simply advances. Seeded rows
  // are never stale: the archive was replayed in true order.
  a.lastBlock = Math.max(a.lastBlock, Number(row.block));

  const usd = Number(row.amount_usd);
  const price = Number(row.price_usd);
  const qty = usd > 0 && price > 0 ? usd / price : 0;
  if (!(qty > 0) || !Number.isFinite(qty) || !Number.isFinite(usd)) {
    // An unpriced sell retires the tracked position (its size is unknowable).
    // Counted only when it zeroed something: that count is the rule's reach,
    // which the seed logs so a dry run can measure it.
    if (row.side === "sell") {
      if (a.positionQty > 0) state.retirements += 1;
      a.positionQty = 0;
    }
    return;
  }
  a.pricedTradeCount += 1;

  if (row.side === "buy") {
    a.boughtQty += qty;
    a.boughtUsd += usd;
    a.positionQty += qty;
  } else {
    const avg = a.boughtQty > 0 ? a.boughtUsd / a.boughtQty : 0;
    a.soldQty += qty;
    a.soldUsd += usd;
    const covered = Math.min(qty, a.positionQty);
    if (avg > 0 && covered > 0) a.realizedPnl += (usd * covered) / qty - covered * avg;
    a.positionQty = Math.max(0, a.positionQty - qty);
  }
}
