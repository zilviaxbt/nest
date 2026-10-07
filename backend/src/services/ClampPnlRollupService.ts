import type { ITraderPnlRepository } from "../interfaces";
import type { Swap } from "../types";

/**
 * An unpriced sell whose USD value is KNOWN and below this is dust: it scores
 * nothing and retires nothing. Mirrored in scripts/lib/trader-pnl-accumulator.mjs
 * and components/trader/ReplayPlayer.tsx; the parity tests pin them together.
 */
export const DUST_SELL_USD = 1;

/**
 * The verified-PnL rollup: applies each swap to the per-(trader, token)
 * clamp accumulator (owner oversell ruling 2026-08-23) — the persistent,
 * global mirror of the wallet-service rule:
 *
 *   - buys add qty + USD to lifetime totals and raise tracked position;
 *   - sells realize (usd·covered/qty − covered·avgCost) where
 *     covered = min(qty, position) and avgCost = boughtUsd/boughtQty —
 *     the uncovered excess (unseen basis) realizes NOTHING;
 *   - position floors at zero; buys after an oversell rebuild it;
 *   - an unpriced sell moves the tracked position into retiredQty, which a
 *     later sell may draw on for a loss but never for a gain (amendment
 *     2026-10-07, docs/AURORA.md: HostDudes #96, an owner-delegated call).
 *
 * The rule is ORDER-SENSITIVE, so each batch is applied in chain order
 * (block, logIndex) after loading the touched rows; whole rows are then
 * upserted. Correctness leans on one fact: SwapIndexer.flush is the ONLY live
 * writer and is serialized.
 *
 * Accumulators are keyed per (trader, TOKEN), not per pool (owner ruling
 * 2026-08-23). A coin trading across its v2/v3/v4 pools is ONE position:
 * splitting cost basis per pool would let a cheap fill on one pool cover a
 * sell on another at a flattering basis, and would disagree with the wallet
 * pages — two Nest surfaces contradicting each other over the same trader is
 * worse than either convention.
 *
 * Same swap-shape conventions as TraderRollupService: trader is
 * recipient||sender, base is the non-quote side via `baseIsToken0`, a buy is
 * base leaving the pool. Quantity is DERIVED as usd / priceUsd (human token
 * units) — the same derivation the archive seed script must use, so live and
 * seeded state share units; raw amounts are used only for direction. Trades
 * with unusable USD or price are counted (tradeCount) but score nothing.
 *
 * Those trades are NOT rare: swap_archive carries a usable price on roughly
 * 80% of board-relevant trades. A swap is unpriced when valueSwap records no
 * per-token USD price for it, and that is mostly not dust: every swap in a
 * non-WETH pool (the USDG pools tokenized stocks trade in, among others; their
 * USD amount is usually known, their price never is), every swap while ETH/USD
 * is unknown (a catch-up more than a day behind the wall clock fails the
 * reference pool's liveness gate), and dust the reserve-ratio check rejects.
 * An unpriced buy adds no basis, so a later sell realizes nothing against it.
 *
 * An unpriced sell RETIRES the tracked position. swap_archive stores no base
 * quantity, so the sell's size is unrecoverable and nothing can say how much
 * of the position left. Leaving the position in place let a later priced sell
 * spend basis that was already gone, booking profit that never happened.
 * Zeroing it outright hid the next exit's result in BOTH directions, so one
 * dust sell before dumping a losing bag erased the loss. Retirement therefore
 * moves the position into `retiredQty`: a later sell that the tracked position
 * cannot cover draws on it at the lifetime average cost and realizes a LOSS,
 * never a gain. Tracked plus retired always equals the position the 2026-08-23
 * rule would hold over the same trades, so a row's realized PnL is that rule's
 * figure minus any gain it would have booked on retired inventory: retirement
 * can lower realized PnL, never raise it. What no rule can see is the unpriced
 * sell's own result, a gain or a loss. Realized history is kept, and priced
 * buys rebuild the tracked position.
 *
 * A sell whose USD value is known and under DUST_SELL_USD retires nothing. The
 * trader is the swap's recipient, so otherwise anyone could retire anyone's
 * position with a dust swap credited to them, and a sell worth under a dollar
 * took no material value out of the position.
 *
 * `pricedTradeCount` records how many trades scored, so the board publishes
 * that coverage instead of implying it replayed every trade.
 *
 * Retirement never sets `stale`. Stale means one thing, an out-of-order swap
 * was refused (below), and the box's reseed watcher and the board's "a
 * history rebuild restores it" tooltip both act on it; a reseed reproduces a
 * retirement exactly, so marking it would make the stale count unclearable.
 */
export class ClampPnlRollupService {
  public async applyMany(
    entries: ReadonlyArray<{ swap: Swap; baseIsToken0: boolean; baseToken: string }>,
    target: ITraderPnlRepository,
  ): Promise<void> {
    if (entries.length === 0) return;

    // Chain order — the clamp gives different answers for reordered fills.
    const ordered = [...entries].sort(
      (a, b) => a.swap.block - b.swap.block || a.swap.logIndex - b.swap.logIndex,
    );

    // Load current accumulators for every touched key.
    const keySet = new Map<string, { trader: string; token: string }>();
    for (const { swap, baseToken } of ordered) {
      const trader = (swap.recipient || swap.sender || "").toLowerCase();
      if (!trader || !/^0x[a-f0-9]{40}$/.test(trader)) continue;
      const token = baseToken.toLowerCase();
      if (!token) continue;
      keySet.set(`${trader}|${token}`, { trader, token });
    }
    if (keySet.size === 0) return;

    const existing = await target.getMany([...keySet.values()]);
    const acc = new Map<string, (typeof existing)[number]>();
    for (const row of existing) acc.set(`${row.trader}|${row.token}`, { ...row });

    const touched = new Set<string>();
    for (const { swap, baseIsToken0, baseToken } of ordered) {
      const trader = (swap.recipient || swap.sender || "").toLowerCase();
      if (!trader || !/^0x[a-f0-9]{40}$/.test(trader)) continue;
      const token = baseToken.toLowerCase();
      if (!token) continue;
      const key = `${trader}|${token}`;

      let row = acc.get(key);
      if (!row) {
        row = {
          trader,
          token,
          boughtQty: 0,
          boughtUsd: 0,
          soldQty: 0,
          soldUsd: 0,
          positionQty: 0,
          retiredQty: 0,
          realizedPnl: 0,
          tradeCount: 0,
          pricedTradeCount: 0,
          lastBlock: 0,
          stale: false,
          firstTs: swap.ts,
          lastTs: swap.ts,
        };
        acc.set(key, row);
      }

      row.tradeCount += 1;
      row.firstTs = row.firstTs === 0 ? swap.ts : Math.min(row.firstTs, swap.ts);
      row.lastTs = Math.max(row.lastTs, swap.ts);
      touched.add(key);

      // ORDER GUARD. Sorting the batch only orders swaps *within* it, and
      // GapReplayer pushes previously-skipped ranges back through this same
      // pipeline long after newer blocks scored. Applying an old sell now
      // would realize it against inventory bought later — profit that did not
      // exist at that moment. Refuse it and mark the row instead: it then
      // understates, which is the only direction we allow being wrong in. A
      // re-seed replays the archive in true order and clears the flag.
      if (swap.block < row.lastBlock) {
        row.stale = true;
        continue;
      }
      row.lastBlock = swap.block;

      const baseOut = Number(baseIsToken0 ? swap.amount0Out : swap.amount1Out);
      const isBuy = baseOut > 0;
      const usdKnown = Number.isFinite(swap.amountUsd ?? NaN);
      const usd = usdKnown ? (swap.amountUsd as number) : 0;
      const priceUsd = Number.isFinite(swap.priceUsd ?? NaN) ? (swap.priceUsd as number) : 0;
      // Human-unit qty via the swap's own valuation — the ONLY qty derivation
      // (seed + live must share units; see the doc comment).
      const qty = usd > 0 && priceUsd > 0 ? usd / priceUsd : 0;
      if (!(qty > 0) || !Number.isFinite(qty) || !(usd > 0)) {
        if (!isBuy && !(usdKnown && usd < DUST_SELL_USD)) {
          // Its quantity cannot be reconstructed, so the tracked position is
          // retired: later sells may draw on it for losses only. Not stale:
          // that flag is reserved for refused out-of-order swaps.
          row.retiredQty += row.positionQty;
          row.positionQty = 0;
        }
        continue;
      }
      // Past this line the trade scores — that is exactly what coverage means.
      row.pricedTradeCount += 1;

      if (isBuy) {
        row.boughtQty += qty;
        row.boughtUsd += usd;
        row.positionQty += qty;
      } else {
        const avg = row.boughtQty > 0 ? row.boughtUsd / row.boughtQty : 0;
        row.soldQty += qty;
        row.soldUsd += usd;
        const covered = Math.min(qty, row.positionQty);
        // What the tracked position cannot cover comes out of retired
        // inventory first, and realizes only if it realizes a loss.
        const fromRetired = Math.min(qty - covered, row.retiredQty);
        if (avg > 0 && covered > 0) {
          row.realizedPnl += (usd * covered) / qty - covered * avg;
        }
        if (avg > 0 && fromRetired > 0) {
          row.realizedPnl += Math.min(0, (usd * fromRetired) / qty - fromRetired * avg);
        }
        row.positionQty = Math.max(0, row.positionQty - qty);
        row.retiredQty -= fromRetired;
      }
    }

    const rows = [...touched].map((k) => acc.get(k)!);
    await target.upsertMany(rows);
  }
}
