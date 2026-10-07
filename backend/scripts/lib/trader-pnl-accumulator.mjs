/**
 * The trader_pnl clamp accumulator that scripts/seed-trader-pnl.mjs walks the
 * whole swap_archive into. It lives in its own module so the accounting is
 * tested by import (src/services/SeedTraderPnlAccounting.test.ts) instead of
 * by slicing the script's source text, and the walk's plumbing (pool → token
 * resolution, dirty tracking, counters) is tested with it.
 *
 * Same doctrine as the seed: plain Node ESM, no imports from src/. The rule is
 * MIRRORED from src/services/ClampPnlRollupService.ts (owner oversell ruling
 * 2026-08-23, amended 2026-10-07: an unpriced sell retires the position into
 * retiredQty, which later sells draw on for losses only) and must stay
 * identical to it; the parity tests run the same trades through both. Types
 * live in trader-pnl-accumulator.d.mts, kept in step by hand.
 */

/**
 * An unpriced sell whose USD value is KNOWN and below this is dust: it scores
 * nothing and retires nothing. Mirrors DUST_SELL_USD in ClampPnlRollupService.
 */
export const DUST_SELL_USD = 1;

/** Below half a cent a rule-against-rule difference is float noise, not a move. */
const MOVE_EPS_USD = 0.005;

/**
 * Fresh walk state.
 *
 * `acc` holds one clamp accumulator per `trader|token` and deliberately NO
 * strings per entry: trader and token are recovered from the key at write
 * time, because at millions of keys the duplicated address strings alone cost
 * hundreds of MB. `dirty` stays null until the bulk insert has run; the seed
 * then sets it to a Set, and every key touched after that lands in it.
 *
 * With `compare`, every accumulator also carries the 2026-08-23 rule's own
 * position and realized PnL over the same trades (basePositionQty,
 * baseRealizedPnl), so a dry run can measure the amendment rule against rule
 * (compareRules). It costs two numbers per key, so only the dry run asks.
 *
 * @param {ReadonlyMap<string, string>} poolToken pool address → its traded
 *   (non-quote) token, both lowercase.
 * @param {{ compare?: boolean }} [options]
 */
export function createSeedState(poolToken, { compare = false } = {}) {
  return { poolToken, acc: new Map(), dirty: null, unmappedPools: 0, retirements: 0, compare };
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
      positionQty: 0, retiredQty: 0, realizedPnl: 0, tradeCount: 0, pricedTradeCount: 0,
      lastBlock: 0, firstTs: 0, lastTs: 0,
    };
    if (state.compare) {
      a.basePositionQty = 0;
      a.baseRealizedPnl = 0;
    }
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

  // Number(null) is 0, so whether the USD value is known is read off the raw
  // column, as the live rollup reads it off the swap.
  const usdKnown = row.amount_usd !== null && row.amount_usd !== undefined &&
    Number.isFinite(Number(row.amount_usd));
  const usd = Number(row.amount_usd);
  const price = Number(row.price_usd);
  const qty = usd > 0 && price > 0 ? usd / price : 0;
  if (!(qty > 0) || !Number.isFinite(qty) || !Number.isFinite(usd)) {
    // An unpriced sell retires the tracked position (its size is unknowable)
    // unless its USD value is known to be dust. The 2026-08-23 rule skipped
    // it outright, so the baseline does nothing here. Counted only when it
    // retired something: that count is the rule's reach, which the seed logs.
    if (row.side === "sell" && !(usdKnown && usd < DUST_SELL_USD)) {
      if (a.positionQty > 0) state.retirements += 1;
      a.retiredQty += a.positionQty;
      a.positionQty = 0;
    }
    return;
  }
  a.pricedTradeCount += 1;

  if (row.side === "buy") {
    a.boughtQty += qty;
    a.boughtUsd += usd;
    a.positionQty += qty;
    if (state.compare) a.basePositionQty += qty;
  } else {
    const avg = a.boughtQty > 0 ? a.boughtUsd / a.boughtQty : 0;
    a.soldQty += qty;
    a.soldUsd += usd;
    const covered = Math.min(qty, a.positionQty);
    // What the tracked position cannot cover comes out of retired inventory
    // first, and realizes only if it realizes a loss.
    const fromRetired = Math.min(qty - covered, a.retiredQty);
    if (avg > 0 && covered > 0) a.realizedPnl += (usd * covered) / qty - covered * avg;
    if (avg > 0 && fromRetired > 0) {
      a.realizedPnl += Math.min(0, (usd * fromRetired) / qty - fromRetired * avg);
    }
    a.positionQty = Math.max(0, a.positionQty - qty);
    a.retiredQty -= fromRetired;
    if (state.compare) {
      const baseCovered = Math.min(qty, a.basePositionQty);
      if (avg > 0 && baseCovered > 0) {
        a.baseRealizedPnl += (usd * baseCovered) / qty - baseCovered * avg;
      }
      a.basePositionQty = Math.max(0, a.basePositionQty - qty);
    }
  }
}

/**
 * The amendment's reach, rule against rule over ONE walk: the same archive
 * under the 2026-08-23 rule (the baseline) and under the current one.
 * Comparing a dry run with the live table instead mixes in everything else a
 * reseed changes, such as stale rows restored and rows whose live state
 * drifted from the archive, and on the 2026-10-07 review sample those
 * outweighed the amendment.
 *
 * `rose` counts rows whose realized PnL went UP. The rule never raises it, so
 * anything above zero there is a bug to stop for. `top` holds the biggest
 * realized moves, largest first, as { key, before, after }.
 *
 * @param {ReturnType<typeof createSeedState>} state a state created with `compare`
 * @param {number} [topN]
 */
export function compareRules(state, topN = 50) {
  if (!state.compare) throw new Error("compareRules needs a state created with { compare: true }");
  const out = {
    rows: state.acc.size, changed: 0, fell: 0, rose: 0, closed: 0,
    realized: 0, baseRealized: 0, open: 0, baseOpen: 0, top: [],
  };
  const size = (m) => Math.abs(m.after - m.before);
  for (const [key, a] of state.acc) {
    out.realized += a.realizedPnl;
    out.baseRealized += a.baseRealizedPnl;
    const isOpen = a.positionQty > 0;
    const wasOpen = a.basePositionQty > 0;
    if (isOpen) out.open += 1;
    if (wasOpen) out.baseOpen += 1;
    if (wasOpen && !isOpen) out.closed += 1;
    const delta = a.realizedPnl - a.baseRealizedPnl;
    const moved = Math.abs(delta) > MOVE_EPS_USD;
    if (moved || wasOpen !== isOpen) out.changed += 1;
    if (delta > MOVE_EPS_USD) out.rose += 1;
    else if (delta < -MOVE_EPS_USD) out.fell += 1;
    if (!moved || topN <= 0) continue;
    if (out.top.length === topN && Math.abs(delta) <= size(out.top[topN - 1])) continue;
    out.top.push({ key, before: a.baseRealizedPnl, after: a.realizedPnl });
    out.top.sort((x, y) => size(y) - size(x));
    if (out.top.length > topN) out.top.pop();
  }
  return out;
}
