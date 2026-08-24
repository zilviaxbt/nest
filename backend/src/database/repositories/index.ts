import type { Database } from "../Database";
import { CandleRepository } from "./CandleRepository";
import { IngestGapRepository } from "./IngestGapRepository";
import { LaunchRepository } from "./LaunchRepository";
import { LaunchOutcomeRepository } from "./LaunchOutcomeRepository";
import { MetaRepository } from "./MetaRepository";
import { PairHourlyRepository } from "./PairHourlyRepository";
import { PairRepository } from "./PairRepository";
import { SwapArchiveRepository } from "./SwapArchiveRepository";
import { SwapRepository } from "./SwapRepository";
import { TokenListingRepository } from "./TokenListingRepository";
import { TokenRepository } from "./TokenRepository";
import { TraderPnlRepository } from "./TraderPnlRepository";
import { TraderStatsRepository } from "./TraderStatsRepository";

export {
  CandleRepository,
  IngestGapRepository,
  LaunchRepository,
  LaunchOutcomeRepository,
  MetaRepository,
  PairHourlyRepository,
  PairRepository,
  SwapArchiveRepository,
  SwapRepository,
  TokenListingRepository,
  TokenRepository,
  TraderPnlRepository,
  TraderStatsRepository,
};

export { createSqliteDexAdapter } from "./SqliteDexAdapter";
export {
  createPgDexRepositories,
  migrateDexMetaToPg,
  DEX_META_BACKEND,
  DEX_META_MIGRATED_KEY,
} from "./PgDexRepositories";

/**
 * The concrete synchronous (better-sqlite3) DEX repositories. This is the
 * building block wrapped by {@link createSqliteDexAdapter} into the async
 * {@link IRepositories} contract; the raw better-sqlite3 statements never escape
 * the repository layer.
 */
export interface SyncDexRepositories {
  readonly tokens: TokenRepository;
  readonly pairs: PairRepository;
  readonly swaps: SwapRepository;
  readonly candles: CandleRepository;
  readonly pairHourly: PairHourlyRepository;
  readonly tokenListings: TokenListingRepository;
  readonly traderStats: TraderStatsRepository;
  readonly traderPnl: TraderPnlRepository;
  readonly swapArchive: SwapArchiveRepository;
  readonly ingestGaps: IngestGapRepository;
  readonly launches: LaunchRepository;
  readonly launchOutcomes: LaunchOutcomeRepository;
  readonly meta: MetaRepository;
}

/** Construct the synchronous SQLite DEX repository set from a Database. */
export function createSyncDexRepositories(database: Database): SyncDexRepositories {
  return {
    tokens: new TokenRepository(database.db),
    pairs: new PairRepository(database.db),
    swaps: new SwapRepository(database.db),
    candles: new CandleRepository(database.db),
    pairHourly: new PairHourlyRepository(database.db),
    tokenListings: new TokenListingRepository(database.db),
    traderStats: new TraderStatsRepository(database.db),
    traderPnl: new TraderPnlRepository(database.db),
    swapArchive: new SwapArchiveRepository(database.db),
    ingestGaps: new IngestGapRepository(database.db),
    launches: new LaunchRepository(database.db),
    launchOutcomes: new LaunchOutcomeRepository(database.db),
    meta: new MetaRepository(database.db),
  };
}
