/**
 * Types for trader-pnl-accumulator.mjs, a plain-ESM operator module (the seed
 * runs under bare Node, so it cannot be TypeScript). Kept in step by hand.
 */

/** One (trader, token) clamp accumulator: trader_pnl's columns minus the key and `stale`. */
export interface SeedAccumulator {
  boughtQty: number;
  boughtUsd: number;
  soldQty: number;
  soldUsd: number;
  positionQty: number;
  realizedPnl: number;
  tradeCount: number;
  pricedTradeCount: number;
  lastBlock: number;
  firstTs: number;
  lastTs: number;
}

/** A swap_archive row as the seed's walk selects it; pg returns BIGINT columns as strings. */
export interface ArchiveSwapRow {
  trader: string;
  pair: string;
  side: string;
  amount_usd: number | string | null;
  price_usd: number | string | null;
  ts: number | string;
  block: number | string;
}

export interface SeedState {
  readonly poolToken: ReadonlyMap<string, string>;
  readonly acc: Map<string, SeedAccumulator>;
  /** Keys touched since the last write; null until the bulk insert has run. */
  dirty: Set<string> | null;
  /** Archived swaps whose pool the pairs table never learned about. */
  unmappedPools: number;
  /** Unpriced sells that zeroed a positive tracked position. */
  retirements: number;
}

export function createSeedState(poolToken: ReadonlyMap<string, string>): SeedState;
export function apply(state: SeedState, row: ArchiveSwapRow): void;
