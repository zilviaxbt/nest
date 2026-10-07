/**
 * Types for trader-pnl-accumulator.mjs, a plain-ESM operator module (the seed
 * runs under bare Node, so it cannot be TypeScript). Kept in step by hand.
 */

/** Mirrors DUST_SELL_USD in src/services/ClampPnlRollupService.ts. */
export const DUST_SELL_USD: number;

/** One (trader, token) clamp accumulator: trader_pnl's columns minus the key and `stale`. */
export interface SeedAccumulator {
  boughtQty: number;
  boughtUsd: number;
  soldQty: number;
  soldUsd: number;
  positionQty: number;
  /** Inventory unpriced sells retired that no later sell has drawn down. */
  retiredQty: number;
  realizedPnl: number;
  tradeCount: number;
  pricedTradeCount: number;
  lastBlock: number;
  firstTs: number;
  lastTs: number;
  /** Compare mode only: the 2026-08-23 rule's position over the same trades. */
  basePositionQty?: number;
  /** Compare mode only: the 2026-08-23 rule's realized PnL over the same trades. */
  baseRealizedPnl?: number;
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
  /** Unpriced sells that retired a positive tracked position. */
  retirements: number;
  /** Whether each accumulator also carries the 2026-08-23 rule's figures. */
  readonly compare: boolean;
}

/** One realized move between the two rules, for one `trader|token` key. */
export interface RuleMove {
  key: string;
  /** Realized PnL under the 2026-08-23 rule. */
  before: number;
  /** Realized PnL under the current rule. */
  after: number;
}

export interface RuleComparison {
  rows: number;
  /** Rows whose realized PnL moved or whose open position closed. */
  changed: number;
  fell: number;
  /** Must be 0: the amendment never raises realized PnL. */
  rose: number;
  /** Open under the 2026-08-23 rule, closed under the current one. */
  closed: number;
  realized: number;
  baseRealized: number;
  open: number;
  baseOpen: number;
  /** Biggest realized moves, largest first. */
  top: RuleMove[];
}

export function createSeedState(
  poolToken: ReadonlyMap<string, string>,
  options?: { compare?: boolean },
): SeedState;
export function apply(state: SeedState, row: ArchiveSwapRow): void;
export function compareRules(state: SeedState, topN?: number): RuleComparison;
