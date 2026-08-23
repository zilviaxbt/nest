import type { IEventHandler, ILogger, IMetrics, IRepositories } from "../interfaces";
import type { PriceService } from "../pricing";
import type {
  PairService,
  CandleRollupService,
  ClampPnlRollupService,
  VolumeRollupService,
  TraderRollupService,
} from "../services";
import { HolderIndexer } from "./holders/HolderIndexer";
import { LaunchBackfiller } from "./launches/LaunchBackfiller";
import { LaunchIndexer } from "./launches/LaunchIndexer";
import { LiquidityIndexer } from "./liquidity/LiquidityIndexer";
import { PairIndexer } from "./pairs/PairIndexer";
import { SwapIndexer } from "./swaps/SwapIndexer";
import { TokenIndexer } from "./tokens/TokenIndexer";
import { WalletIndexer } from "./wallets/WalletIndexer";

export {
  HolderIndexer,
  LaunchBackfiller,
  LaunchIndexer,
  LiquidityIndexer,
  PairIndexer,
  SwapIndexer,
  TokenIndexer,
  WalletIndexer,
};

/** An indexer that is both an event handler and has a lifecycle. */
export type FeatureIndexer = IEventHandler & {
  start(): Promise<void>;
  stop(): Promise<void>;
};

/** Everything the active feature indexers need to do real work. */
export interface IndexerDeps {
  readonly repositories: IRepositories;
  readonly pairService: PairService;
  readonly priceService: PriceService;
  readonly candleRollup: CandleRollupService;
  readonly volumeRollup: VolumeRollupService;
  readonly traderRollup: TraderRollupService;
  /**
   * Wrapped native address. SwapIndexer needs it to decide which side of a pair
   * is the base token, which is what makes an archived swap a buy or a sell.
   */
  readonly wrappedNative: string;
  /** V4 PoolManager allowlist (empty = v4 swaps dropped). */
  readonly v4PoolManagers?: string[];
  /** Verified-PnL clamp rollup (Top Traders) — rides the swap transaction. */
  readonly clampPnl?: ClampPnlRollupService;
  readonly metrics?: IMetrics;
  readonly logger: ILogger;
}

/**
 * Instantiate the active feature indexers. Adding a new one is a single line here;
 * the dispatcher wires it up automatically based on its declared events.
 *
 * Token/Holder/Wallet indexers exist as scaffolding for the next stage (they need
 * ERC-20 Transfer ingestion) and are intentionally not activated yet.
 */
export function createFeatureIndexers(deps: IndexerDeps): FeatureIndexer[] {
  const {
    repositories,
    pairService,
    priceService,
    candleRollup,
    volumeRollup,
    traderRollup,
    wrappedNative,
    v4PoolManagers,
    clampPnl,
    metrics,
    logger,
  } = deps;
  return [
    new PairIndexer(pairService, logger),
    new LiquidityIndexer(pairService, repositories.pairs, logger),
    new SwapIndexer(
      pairService,
      priceService,
      // The whole set — flush runs insert + rollups through repositories.transaction.
      repositories,
      candleRollup,
      volumeRollup,
      traderRollup,
      metrics,
      logger,
      wrappedNative,
      v4PoolManagers ?? [],
      clampPnl,
    ),
  ];
}
