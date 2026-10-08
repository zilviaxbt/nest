/**
 * Strongly-typed application configuration.
 *
 * Produced once at startup by `config/env.ts` and injected into every component
 * that needs it. Nothing in the codebase should read `process.env` directly.
 */

export type LogLevel = "debug" | "info" | "warn" | "error";

/**
 * Which subsystems this process runs. Lets us split the sync-SQLite-heavy work
 * across separate OS processes that share one WAL database file, so no subsystem
 * blocks another's event loop (e.g. a multi-million-row prune, or full-block
 * explorer ingestion, never stalls the API).
 *   - "indexer":  DEX ingestion + rollups + pruners + backfillers + monitor. No API, no explorer core.
 *   - "explorer": full-block explorer core indexer + receipt enricher + relationship aggregator only.
 *   - "api":      REST API + read services only. No indexers/pruners/monitor.
 *   - "all":      everything in one process (legacy single-process behaviour).
 *
 * The explorer core indexer is split off the DEX "indexer" because on this
 * sub-second-block chain it can't keep pace when it shares an event loop with the
 * DEX poller, rollups, and the relationship-aggregator's chunk scans — it steadily
 * loses ground to the head. Its own process lets it track the tip.
 */
export type NestRole = "all" | "indexer" | "api" | "explorer";

export interface ReconnectConfig {
  /** Initial backoff delay before the first reconnect attempt (ms). */
  readonly baseDelayMs: number;
  /** Maximum backoff delay between reconnect attempts (ms). */
  readonly maxDelayMs: number;
  /** Maximum number of attempts; 0 means retry forever. */
  readonly maxRetries: number;
  /** How long to wait for a fresh socket to become ready (ms). */
  readonly readyTimeoutMs: number;
}

/** How the ingestion pipeline pulls data from the chain. */
export interface IndexerConfig {
  /** How often to poll for new blocks/logs in live mode (ms). */
  readonly pollIntervalMs: number;
  /** Max block span per `getLogs` request (nodes cap this; we chunk to it). */
  readonly logChunkSize: number;
  /** Replay chunk for GapReplayer — see env.ts; must stay well under logChunkSize. */
  readonly gapReplayChunkSize: number;
  /** How many blocks back to scan on first run to seed the database. */
  readonly backfillBlocks: number;
  /** Blocks to stay behind the head to avoid reorgs. */
  readonly confirmations: number;
  /** Concurrent block-timestamp fetches. */
  readonly timestampConcurrency: number;
  /** Max concurrent in-flight RPC requests (protects rate-limited endpoints). */
  readonly rpcMaxConcurrency: number;
  /**
   * Sustained average RPC calls/sec, evenly paced across every indexer. This is
   * the primary throttle for token-bucket-limited endpoints: even pacing avoids
   * 429s, while bursts (which the concurrency cap alone allows) get penalised.
   *
   * 0 disables pacing entirely (self-hosted node): rate is the wrong knob
   * against a local node — `rpcMaxConcurrency` is then the only governor.
   */
  readonly rpcMaxRps: number;
  /**
   * Burst ceiling: calls that may fire back-to-back after an idle gap before
   * even pacing resumes. 24 (the default) is Dwellir's tolerance in practice;
   * raise for endpoints with real burst headroom. Ignored when rpcMaxRps is 0.
   */
  readonly rpcMaxBurst: number;
  /**
   * ethers `batchMaxCount`: JSON-RPC calls allowed to share one HTTP request.
   * 1 (the default) keeps batching OFF — geth-lineage servers execute a batch's
   * items sequentially in one handler, so batching can REDUCE parallelism.
   * Purely a benchmark knob for the self-hosted archive node.
   */
  readonly rpcBatchMaxCount: number;
  /**
   * Provider's monthly RPC/response cap (e.g. Dwellir Developer = 25M/mo). Used
   * only to project self-tracked usage against the plan on the dashboard; 0
   * means "uncapped" (self-hosted node) and disables the budget projection.
   */
  readonly rpcMonthlyCap: number;
  /**
   * Per-request HTTP timeout (ms) for RPC calls. Replaces ethers' 300s default,
   * which turns a silently-dead WireGuard tunnel into a 5-minute stall of every
   * in-flight request. See HttpChainClientOptions.requestTimeoutMs.
   */
  readonly rpcRequestTimeoutMs: number;
  /**
   * How many hours of swaps to retain. On a fast chain (sub-second blocks) raw
   * swap volume is enormous, so older rows are pruned to keep the DB bounded
   * while still covering rolling stat windows (24h volume, etc.). 0 disables.
   */
  readonly swapRetentionHours: number;
  /**
   * Legacy flat candle retention (unused for coarse intervals — those are kept
   * forever). Kept for backwards-compatible env parsing.
   */
  readonly candleRetentionDays: number;
  /**
   * Days of fine OHLC candles (1m/5m/15m) to retain. Coarse intervals (1h/4h/1d)
   * are never pruned. 0 disables fine pruning.
   */
  readonly candleFineRetentionDays: number;
  /** Days of hourly pair stats to retain for rolling 24h volume. */
  readonly hourlyStatsRetentionDays: number;
  /** Max concurrent event handlers during history backfill batches. */
  readonly backfillDispatchConcurrency: number;
  /** Max concurrent event handlers during live tail batches. */
  readonly liveDispatchConcurrency: number;
  /** How often to refresh pre-aggregated token screener rows (ms). */
  readonly tokenListingRefreshMs: number;
}

/**
 * Secondary RPC endpoint + failover breaker tuning. When `url` is unset the
 * whole subsystem is inert and the process behaves exactly as before (single
 * client, no breaker, no probes). Intended shape for the archive-node cutover:
 * primary = the self-hosted node (unpaced), fallback = the hosted provider we
 * keep on retainer (paced with its own budget, since it still rate-limits).
 */
export interface RpcFallbackConfig {
  /** Secondary endpoint. Unset = failover disabled. */
  readonly url: string | undefined;
  /** Fallback endpoint's TOTAL rps budget (role-share-split like the primary's). */
  readonly maxRps: number;
  /** Fallback endpoint's TOTAL concurrency budget (role-share-split). */
  readonly maxConcurrency: number;
  /** Burst ceiling for the fallback's pacer (endpoint property, not split). */
  readonly maxBurst: number;
  /** Consecutive primary failures that trip the breaker into fallback mode. */
  readonly failureThreshold: number;
  /** Cadence of primary-recovery probes while in fallback mode (ms). */
  readonly probeIntervalMs: number;
  /** Consecutive healthy probes required before traffic returns to primary. */
  readonly recoveryProbes: number;
  /**
   * Trip bound (RPC_FAILOVER_MAX_HEAD_LAG): a primary that answers but sits
   * more than this many blocks behind the fallback's head trips the breaker
   * after `lagTripProbes` consecutive probes, and at boot after one reading.
   * 0 disables every lag comparison (no lag trip, no boot check, recovery on
   * probe success alone, though never before the primary has reached every
   * log range the fallback handed out).
   */
  readonly maxHeadLagBlocks: number;
  /**
   * Recovery bound (RPC_FAILOVER_RECOVERY_MAX_HEAD_LAG): a recovery probe only
   * counts with the primary at most this many blocks behind the fallback. At
   * most `maxHeadLagBlocks`; the gap between the two is the hysteresis that
   * keeps a node hovering near either bound from flapping.
   */
  readonly recoveryMaxHeadLagBlocks: number;
  /** Consecutive probes beyond the trip bound that trip the breaker (RPC_FAILOVER_LAG_TRIP_PROBES). */
  readonly lagTripProbes: number;
  /**
   * Retry budget for the PRIMARY client when a fallback exists. The standalone
   * default (8 retries, exponential backoff) makes a dead primary a minutes-long
   * stall per call before the wrapper can even try the fallback; with a second
   * endpoint waiting, failing over fast beats retrying long.
   */
  readonly primaryMaxRetries: number;
}

/** Launchpad (e.g. NOXA Fun) indexing configuration. */
export interface LaunchConfig {
  /** Launch factories that emit `TokenLaunched` (lowercased). Empty disables launches. */
  readonly factories: string[];
  /** Public launchpad base URL (used to build per-token links). */
  readonly launchpadUrl: string;
  /** Native (ETH) amount a launch must accumulate to "graduate". */
  readonly graduationTargetNative: number;
  /** How far back to scan once, on startup, for historical launches. */
  readonly lookbackBlocks: number;
  /**
   * Kill switch (LAUNCHPAD_SYNTH_DISABLED=1) for synthesizing launches rows
   * from instant-pool pad pair discovery. TokenLaunched ingestion is unaffected.
   */
  readonly synthDisabled: boolean;
}

/** Operations dashboard (health & usage) served on a separate, private port. */
export interface MonitorConfig {
  /** Whether to start the monitoring dashboard at all. */
  readonly enabled: boolean;
  /** Port for the dashboard + metrics feed (kept off the API/frontend ports). */
  readonly port: number;
  /**
   * Interface to bind to. Defaults to `127.0.0.1` so the dashboard is only
   * reachable from the machine itself (use an SSH tunnel to view it remotely).
   */
  readonly host: string;
  /**
   * Shared secret required on the swap-events ingest endpoint. When set, the
   * web app must send it as `x-nest-ops-token`. Leave empty only when the
   * monitor is loopback-bound and the web app runs on the same host.
   */
  readonly ingestToken: string | undefined;
  /**
   * Operator-friendly name for the machine this process runs on ("box B",
   * "node VM"), shown on the fleet roster. Hostname when unset. Per-box: set
   * it in each box's .env, never in the shared ecosystem file.
   */
  readonly boxLabel: string | undefined;
  /**
   * Uniswap Trading API rate-limit budget (requests/sec) for the ops dashboard
   * gauge. Match whatever your Uniswap developer-key plan allows (e.g. 6).
   * Set 0 to hide the budget %.
   */
  readonly uniswapApiRpsLimit: number;
  /**
   * Optional Postgres URL of a SELECT-only login for the SQL console's DEX
   * source (MONITOR_DEX_PG_URL). Unset, console statements run on a client of
   * the writer's own pool, read-only, rolled back and destroyed afterwards.
   * Never required, never logged.
   */
  readonly dexPgUrl: string | undefined;
  /** The same for the console's explorer source (MONITOR_EXPLORER_PG_URL). */
  readonly explorerPgUrl: string | undefined;
}

/** Treasury wallet tracking for the ops dashboard. */
export interface TreasuryConfig {
  /** Public treasury wallet address (lowercased), or undefined to disable tracking. */
  readonly address: string | undefined;
  /** $NEST token contract (lowercased) to value the treasury's holding. */
  readonly nestTokenAddress: string | undefined;
  /** How often to re-read balances from chain (ms). */
  readonly pollIntervalMs: number;
}

/**
 * V4SwapReconciler (indexer role, v4 ingestion on): re-reads the node's v4
 * Swap logs inside the swap-retention window and refills every swap missing
 * from swap_archive whose pool is now registered.
 */
export interface V4SwapReconcileConfig {
  /** V4_SWAP_RECONCILE_ENABLED (default true). */
  readonly enabled: boolean;
  /** Blocks per unfiltered sweep chunk: one getLogs + one swap_archive block-range read each. */
  readonly chunkBlocks: number;
  /** Pause between trailing passes once the first full sweep is done (ms). */
  readonly intervalMs: number;
  /**
   * Extra re-verification depth (blocks below the frontier) re-swept on every
   * trailing pass. 0 = frontier + deferred-gap + late-pool refill only, which
   * already covers every known drop path; each block here costs a getLogs
   * share and a swap_archive read on every pass.
   */
  readonly trailingBlocks: number;
}

/**
 * DEX_POOL_PROVENANCE: what V2/V3 pool discovery does with a pool whose
 * provenance it cannot establish (see PairService). `observe` stores the pool
 * as before and counts it; `enforce` drops it. A pool that is proven
 * inconsistent is dropped in both modes.
 */
export type PoolProvenanceMode = "observe" | "enforce";

/** DEX / token addresses discovered for the chain. Never hardcoded in logic. */
export interface DexConfig {
  /** Uniswap-V2-compatible factory addresses (lowercased). Part of {@link trustedFactories}. */
  readonly factories: string[];
  /** Uniswap-V3-compatible factory addresses (lowercased). Part of {@link trustedFactories}. */
  readonly v3Factories: string[];
  /**
   * Every factory whose pool registrations discovery trusts, lowercased and
   * de-duplicated: DEX_FACTORY_ADDRESSES, DEX_V3_FACTORY_ADDRESSES, the
   * launchpad registry's pool factories and DEX_TRUSTED_FACTORY_ADDRESSES.
   * A PairCreated log emitted by one of these registers a pool on its own; a
   * pool found any other way must name one of these as its factory and be
   * registered there before it counts as trusted (a pool with no factory()
   * counts once one of them has registered it).
   */
  readonly trustedFactories: string[];
  /** DEX_POOL_PROVENANCE (default `observe`). */
  readonly poolProvenance: PoolProvenanceMode;
  /** How often to refresh V3 pool TVL/price from chain (ms). */
  readonly v3RefreshIntervalMs: number;
  /** Max V3 pools (most-recently-active first) to refresh each cycle. */
  readonly v3RefreshMaxPools: number;
  /**
   * Uniswap-V4-style singleton PoolManager addresses (lowercased). Unlike
   * v2/v3, EVERY v4 pool lives inside one of these contracts, keyed by
   * PoolId — so this list is both the discovery source and the trust
   * boundary: v4 handlers drop events from any other emitter (a v4 log
   * carries no other proof it belongs to a real pool). Empty = the entire
   * v4 subsystem is not constructed (the dark-deploy default).
   */
  readonly v4PoolManagers: string[];
  /** Kill switch: true disables v4 ingestion without unsetting the
   * documented manager address (precedent: LAUNCHPAD_SYNTH_DISABLED). */
  readonly v4Disabled: boolean;
  /**
   * V4_INIT_PREPASS_ENABLED (default true): register v4 pools whose Initialize
   * sits in a still-unreplayed ingest_gaps row ahead of the replay (indexer
   * role, see V4InitializePrepass). Inert while v4 ingestion is off.
   */
  readonly v4InitPrepassEnabled: boolean;
  /**
   * V4SwapReconciler knobs. Optional only so DexConfig fixtures keep
   * compiling: loadConfig always sets it, and absent means "off".
   */
  readonly v4SwapReconcile?: V4SwapReconcileConfig;
  /** Wrapped native token (WETH) address — the primary pricing base. */
  readonly wrappedNative: string;
  /**
   * Stablecoin addresses used to derive the native/USD price on-chain.
   * If empty, USD pricing is disabled and prices are reported in native only.
   */
  readonly stablecoins: string[];
  /**
   * Minimum native-denominated liquidity a pool must hold to be trusted as a
   * price source. Guards against dust/empty pools (e.g. 1 wei reserves) whose
   * reserve ratio yields astronomically wrong prices and market caps.
   */
  readonly minLiquidityNative: number;
  /**
   * Minimum USD liquidity in a token's deepest pool for its market cap to be
   * reported. Thinly-traded tokens can show huge but meaningless FDV from a
   * near-empty pool, so we suppress the cap below this floor.
   */
  readonly minMarketCapLiquidityUsd: number;
  /**
   * Ceiling above which a reported market cap is treated as unrepresentable and
   * suppressed. The liquidity floor above catches empty pools, but not a token
   * that honestly declares an absurd supply: ETHZILLA has `decimals() = 0` and
   * `totalSupply() = 6.9e76` (~60% of max uint256), which against a real, funded
   * pool yields an arithmetically-correct FDV of ~$3.8e50. Left alone it sorts
   * above every genuine token on the screener's default market-cap ordering.
   * The default of 1e15 sits far above any real asset — total global wealth is
   * on the order of $500 trillion — so nothing legitimate is suppressed. Set to
   * 0 to disable the ceiling.
   */
  readonly maxMarketCapUsd: number;
  /**
   * Quote tokens allowed to appear in screener listings (lowercased). Defaults
   * to just the wrapped native token, so only TOKEN/WETH markets are listed.
   * Pricing still routes through any pool regardless of this whitelist.
   */
  readonly listedQuotes: string[];
  /** Whether to hide pairs whose base token is a stablecoin from listings. */
  readonly excludeStableBases: boolean;
  /** Minimum USD liquidity a pair must hold to appear in screener listings. */
  readonly minListingLiquidityUsd: number;
}

/** Nest Explorer + shared graph/normalized-data pipeline configuration. */
export interface ExplorerConfig {
  /** Master switch — mounts the explorer read API. */
  readonly enabled: boolean;
  /** Runs the full-block/receipt CoreIndexer + relationship aggregator. */
  readonly coreIndexerEnabled: boolean;
  /** Internal/trace-based native transfers (requires trace-capable RPC). */
  readonly internalTracesEnabled: boolean;
  /** NFT (ERC-721/1155) transfer indexing. */
  readonly nftEnabled: boolean;
  /**
   * NFT market Stage A (sales normalizer + collection stats + market API).
   * Default FALSE — everything behind it (writers, jobs, endpoints) stays off
   * until the flag is flipped. Requires nftEnabled (the tape derives from the
   * nft_transfers tables the NFT indexing path maintains).
   */
  readonly nftMarketEnabled: boolean;
  /** Contract "Read" tab (requires verified ABI). */
  readonly readContractEnabled: boolean;
  /** Contract "Write" tab (requires wallet + verified ABI). */
  readonly writeContractEnabled: boolean;
  /** Human-readable native currency symbol for display. */
  readonly nativeSymbol: string;
  /** How far back to start indexing on a cold start. */
  readonly backfillBlocks: number;
  /**
   * Bounded one-shot history backfill depth (blocks behind head). Walks backward
   * from the lowest already-indexed block down to `head - N`, then stops.
   * 0 disables. Raise later (e.g. to ~16.8M) for a genesis pass.
   */
  readonly historyBackfillBlocks: number;
  /** Blocks processed per CoreIndexer tick (RPC-heavy → keep small). */
  readonly maxBlocksPerTick: number;
  /** Concurrent receipt fetches per block (per-tx fallback path). */
  readonly receiptConcurrency: number;
  /** Blocks fetched/decoded in parallel per CoreIndexer tick. */
  readonly blockConcurrency: number;
  /**
   * Fast-forward the watermark when more than this many blocks behind the head
   * (keeps live fresh; leaves a history gap). 0 disables it.
   */
  readonly maxLagBlocks: number;
  /** Resolve bytecode hash / proxy status for new contracts. */
  readonly resolveBytecode: boolean;
  /** Max nodes returned by any single graph query. */
  readonly maxGraphNodes: number;
  /** Relationship aggregation interval (ms). */
  readonly relIntervalMs: number;
  /** Blocks aggregated per relationship pass. */
  readonly relChunkBlocks: number;
  /**
   * Fetch REAL per-block receipts (status / gas used / fee) on the window
   * ingest paths (live + history) instead of synthesizing them from range logs.
   * Off by default: per-block receipts capped hosted-RPC ingestion at ~5 blk/s,
   * below the ~10 blk/s head rate — flip it on the self-hosted archive node.
   * A block whose receipts fail falls back to synthesized rows (never stalls
   * ingestion); the receipt backfill enricher fills those in later.
   */
  readonly liveReceipts: boolean;
  /**
   * Second RPC endpoint the gap healer may read from, only for blocks the node
   * cannot serve (they are otherwise set aside in explorer_blocked_blocks).
   */
  readonly healFallbackRpcUrl: string | undefined;
  /** Backfill receipt fields (gas used / fee / status) left null by the fast path. */
  readonly receiptBackfillEnabled: boolean;
  /** Blocks enriched per receipt-backfill pass (each = one getBlockReceipts call). */
  readonly receiptBackfillBatchBlocks: number;
  /** Concurrent receipt calls within a backfill pass (kept low behind live ingest). */
  readonly receiptBackfillConcurrency: number;
  /** Pause between receipt-backfill passes when work remains (ms). */
  readonly receiptBackfillIntervalMs: number;
  /**
   * The enricher yields all RPC budget to live ingestion while the explorer is
   * further than this many blocks behind head (so catch-up wins), and runs at
   * full rate once within it. Hysteresis (3x) prevents flapping at the boundary.
   */
  readonly receiptBackfillMaxLagBlocks: number;
  /** On-demand per-address history ingest when users open empty address pages. */
  readonly addressBackfillEnabled: boolean;
  /** Blockscout (or compatible) API base for discovering historical tx blocks. */
  readonly explorerApiUrl: string | undefined;
  readonly explorerApiKey: string | undefined;
  /** Max Blockscout tx rows scanned per address backfill job. */
  readonly addressBackfillMaxTxs: number;
  /** Max unique blocks ingested per address backfill job. */
  readonly addressBackfillMaxBlocks: number;
  /** Parallel ingestBlock calls per address backfill job. */
  readonly addressBackfillConcurrency: number;
  /**
   * Which datastore backs the explorer's normalized-chain tables (blocks, txs,
   * logs, transfers, balances, relationships, …). The DEX analytics tables always
   * stay on SQLite; only the write-heavy explorer dataset can move to Postgres to
   * escape SQLite's single-writer contention. "sqlite" (default) = shared nest.db.
   */
  readonly dbBackend: "sqlite" | "postgres";
  /**
   * Postgres connection string for the explorer tables (used only when
   * `dbBackend === "postgres"`). e.g. postgres://nest:nest@localhost:5432/nest.
   */
  readonly databaseUrl: string | undefined;
  /**
   * Retention window (days) for the explorer's append-only history tables:
   * logs, token_transfers and native_transfers keep this many days;
   * transactions keep {@link txRetentionMultiplier}x it. 0 (the default)
   * disables the pruner entirely — today's grow-forever behavior. Everything
   * pruned is re-derivable from the self-hosted archive node (full history to
   * genesis), so this is a disk knob, not a data-loss decision.
   */
  readonly retentionDays: number;
  /**
   * Transactions keep `retentionDays` x this (min 1). They are the most
   * user-visible rows (address history, tx pages), so they outlive the
   * logs/transfers derived from them by default.
   */
  readonly txRetentionMultiplier: number;
  /** Rows deleted per bounded prune statement (chunk of the drain loop). */
  readonly pruneBatchRows: number;
  /** Prune pass cadence (ms). Each pass drains to done in chunks, then sleeps. */
  readonly pruneIntervalMs: number;
  /**
   * EXPLORER_ALLOW_BALANCE_RESEED (default false). On Postgres the boot-time
   * token_balances reseed is refused once the ERC-20 delta floor is set or
   * retention is on, because it sums only the transfer rows that survive;
   * true lets an operator who restored full transfer history force it.
   */
  readonly allowBalanceReseed: boolean;
  /** Explorer Plan A partition manager (design §5.1); Postgres explorer role only. */
  readonly partitionManager: ExplorerPartitionManagerSettings;
}

/** EXPLORER_PARTITION_* settings (design §5.1). */
export interface ExplorerPartitionManagerSettings {
  /** EXPLORER_PARTITION_MANAGER_ENABLED (default true): false = observe and report only, no DDL. */
  readonly enabled: boolean;
  /** EXPLORER_PARTITION_AHEAD (default 3, 1-12): leaves kept above the head's. */
  readonly ahead: number;
  /** EXPLORER_PARTITION_TICK_MS (default 300000, min 30000). */
  readonly tickMs: number;
  /** EXPLORER_PARTITION_RETIRE_WINDOW_UTC (default 12-20): retirement band, UTC hours [start, end). */
  readonly retireWindowUtc: { readonly startHour: number; readonly endHour: number };
  /** EXPLORER_PARTITION_CONSUMER_HOLD_HOURS (default 72): longest a lagging consumer holds a leaf. */
  readonly consumerHoldHours: number;
  /** EXPLORER_PARTITION_TEST_BLOCKS: a test-only leaf width, honoured only on a *_rehearsal database. */
  readonly testBlocks: number | undefined;
}

/**
 * Backend alerts subsystem (rules + evaluator + inbox). The evaluator runs in
 * the explorer role; every knob is env-tunable so the owner can retune cadence,
 * caps and retention without code changes. Email/SMS are config-gated stubs
 * until a provider exists — absent credentials mean the channel reports
 * disabled and the dispatcher skips it without error. Telegram/Discord follow
 * the same rule, per role (see alerts/externalChannels.ts).
 */
export interface AlertsConfig {
  /** Master kill switch for the evaluator + fire pipeline. */
  readonly enabled: boolean;
  /** Max alert rules per owner wallet — enforced in the create transaction. */
  readonly maxRulesPerOwner: number;
  /** Evaluator poll cadence (ms) for tailing the indexed-table watermarks. */
  readonly pollIntervalMs: number;
  /** Max blocks evaluated per stream per tick (bounds one window's row scan). */
  readonly batchBlocks: number;
  /**
   * Cadence (ms) for the SNAPSHOT pass (TOKEN_PCT_MOVE / TOKEN_VOLUME). Those
   * metrics come from the token_listings rollup, not a block stream, so they
   * are paced separately from {@link pollIntervalMs}.
   */
  readonly snapshotPollMs: number;
  /** Floor for alert_rules.cooldown_sec — user values below this are clamped. */
  readonly cooldownFloorSec: number;
  /** Max fires per owner per minute; overflow drops with a counter in the payload. */
  readonly ownerFiresPerMin: number;
  /** Newest notifications kept per owner by the pruner. 0 disables the cap. */
  readonly retentionPerOwner: number;
  /** Days of notifications kept regardless of owner cap. 0 disables the age cap. */
  readonly retentionDays: number;
  /** Email channel switch — requires provider URL + key to actually deliver. */
  readonly emailEnabled: boolean;
  readonly emailProviderUrl: string | undefined;
  readonly emailProviderKey: string | undefined;
  /** SMS channel switch — requires provider URL + key to actually deliver. */
  readonly smsEnabled: boolean;
  readonly smsProviderUrl: string | undefined;
  readonly smsProviderKey: string | undefined;

  // External channels (Telegram / Discord). Both OFF by default; a flag on
  // without what its role needs reports the channel unavailable
  // (alerts/externalChannels.ts) and is warned at boot by NAME only.

  /** ALERTS_TELEGRAM_ENABLED. */
  readonly telegramEnabled: boolean;
  /**
   * The USER bot's BotFather token — a SECRET, never logged or served. Needed
   * where the explorer role runs (sends + the getUpdates link poller); the api
   * role must not carry it.
   */
  readonly telegramBotToken: string | undefined;
  /** Public bot username for the t.me deep link, without "@"; undefined when unset or malformed. */
  readonly telegramBotUsername: string | undefined;
  /** Lifetime of a Telegram link code, seconds (60..3600). */
  readonly telegramLinkTtlSec: number;
  /** ALERTS_DISCORD_ENABLED. */
  readonly discordEnabled: boolean;
  /** Sender display name on every Discord message (Discord refuses "discord"/"clyde" in it). */
  readonly discordUsername: string;
  /** Optional https avatar override for Discord messages. */
  readonly discordAvatarUrl: string | undefined;
  /** Box-wide ceiling on Discord sends per minute — keeps the one egress IP far from the invalid-request ban. */
  readonly discordGlobalPerMin: number;
  /** ALERTS_CONTACT_KEY: 32-byte base64 key sealing Discord webhook URLs at rest. SECRET. */
  readonly contactKey: string | undefined;
  /** ALERTS_CONTACT_KEY_PREV: the previous key, accepted for unseal only during a rotation. SECRET. */
  readonly contactKeyPrev: string | undefined;
  /**
   * Age gate: a fire older than this (seconds) never goes to an external
   * channel (the inbox keeps it) — checked at enqueue and again at send.
   */
  readonly externalMaxAgeSec: number;
  /** External messages per wallet per hour; the overflow is counted into the next message. */
  readonly externalPerOwnerPerHour: number;
  /** Consecutive transient failures that suspend a contact as unreachable. */
  readonly externalSuspendAfterFails: number;
  /** Render and log external sends instead of making them (Stage 1 of the flip). */
  readonly externalDryRun: boolean;
  /** Site origin for links inside external messages (no trailing slash); undefined when unset or malformed. */
  readonly publicBaseUrl: string | undefined;
}

/**
 * Wire format of ONE ops-page destination (OPS_NOTIFY_FORMAT). Chosen
 * explicitly — never inferred from the URL's host — so a mis-set format is a
 * boot warning, not a guess. `log` is the dry-run mode: every page that WOULD
 * have gone out is written to the process log at info level instead, so the
 * state machine can be watched in production before a real destination exists.
 */
export type OpsNotifyWireFormat = "discord" | "slack" | "telegram" | "ntfy" | "generic" | "log";

/**
 * Format tag a transport reports and the notifier persists with its announced
 * state. `multi` is the fan-out over two or more wire destinations; it exists
 * at runtime only and OPS_NOTIFY_FORMAT can never select it.
 */
export type OpsNotifyFormat = OpsNotifyWireFormat | "multi";

/**
 * Ops-critical owner notifications: pages the operator from the indexer role
 * when a critical-tier health alert confirms, clears, or persists. Lives beside
 * the dashboard (same cached snapshot), never inside the user-alerts subsystem.
 * Off by default; inert on any role that does not run the monitor.
 *
 * Destinations: the OPS_NOTIFY_WEBHOOK_URL + OPS_NOTIFY_FORMAT leg, plus the
 * optional dedicated Discord and Telegram channels; every one that is set and
 * valid receives each page (fan-out). The same shape is the EFFECTIVE config
 * when a dashboard record wins (`monitoring/opsNotifyConfig.ts`): then only the
 * dedicated channel fields are set and the webhook leg is absent.
 */
export interface OpsNotifyConfig {
  /** Master switch (OPS_NOTIFY_ENABLED). */
  readonly enabled: boolean;
  /**
   * Destination URL. Treated as a SECRET (Discord/Telegram webhook URLs embed
   * their token): never logged, never served — only its host may surface.
   */
  readonly webhookUrl: string | undefined;
  /** Wire format of `webhookUrl`; undefined when unset or not one of the known values. */
  readonly format: OpsNotifyWireFormat | undefined;
  /**
   * Telegram chat id: for the telegram format of `webhookUrl`, and for the
   * dedicated `telegramBotToken` channel. An identifier, not a credential.
   */
  readonly telegramChatId: string | undefined;
  /** Hours between reminder pages while a critical persists (min 1). */
  readonly remindHours: number;
  /** Optional dead-man ping URL (healthchecks.io-style), GET ~every 60s while alive. */
  readonly heartbeatUrl: string | undefined;
  /**
   * OPS_NOTIFY_DISCORD_WEBHOOK_URL — a dedicated Discord channel. SECRET (the
   * token is in the path). Must match the strict Discord webhook URL shape.
   */
  readonly discordWebhookUrl?: string | undefined;
  /**
   * OPS_NOTIFY_TELEGRAM_BOT_TOKEN — a dedicated Telegram channel posting to
   * `telegramChatId`. SECRET: the half after the colon is the credential.
   */
  readonly telegramBotToken?: string | undefined;
  /**
   * OPS_NOTIFY_CONFIG_KEY — 32-byte base64 key sealing the dashboard-stored
   * secrets. SECRET. When absent the key is derived from MONITOR_INGEST_TOKEN.
   */
  readonly configKey?: string | undefined;
  /** OPS_NOTIFY_CONFIG_KEY_PREV — previous key, accepted for unseal only. SECRET. */
  readonly configKeyPrev?: string | undefined;
}

export interface AppConfig {
  /** Which subsystems this process runs (indexer / api / all). See `NestRole`. */
  readonly role: NestRole;
  /** RPC endpoint (http(s):// for polling, ws(s):// for live subscription). */
  readonly rpcUrl: string;
  /** Secondary RPC endpoint + automatic failover tuning. */
  readonly rpcFallback: RpcFallbackConfig;
  /** Optional expected chain id for a sanity check on connect. */
  readonly chainId: number | undefined;
  /** Port for the REST API / health server. */
  readonly port: number;
  /**
   * Number of API worker processes to fork (role=api only). 1 = single process.
   * `better-sqlite3` is synchronous, so one API process serializes every query on
   * a single event loop; forking N workers (each with its own read connection to
   * the shared WAL file) lets reads run concurrently across CPU cores.
   */
  readonly apiWorkers: number;
  /**
   * Per-IP request cap per minute on the public API (fixed window). 0 = disabled.
   * First-line abuse protection; with multiple workers the effective cap is
   * `apiRateLimitRpm × apiWorkers` (per-process), so put real limits at the proxy.
   */
  readonly apiRateLimitRpm: number;
  /**
   * Cap per minute for callers presenting a valid API_AUTH_TOKEN (the Next.js
   * BFF and other trusted server callers), which skip the shared
   * `apiRateLimitRpm` buckets. Counted per socket peer, never per forwarded
   * header. Default 6000; 0 = uncapped. A ceiling by default because only the
   * BFF's app/api routes limit each visitor by IP — its server-rendered pages
   * call the API with the token and no per-visitor limit, so this is the only
   * limit on that path. Ignored when API_AUTH_TOKEN is unset — nothing is
   * exempt then.
   */
  readonly apiRateLimitAuthedRpm: number;
  /** Logging verbosity. */
  readonly logLevel: LogLevel;
  /** Whether to pretty-print logs instead of emitting JSON lines. */
  readonly logPretty: boolean;
  /** Filesystem path to the SQLite database file. */
  readonly databasePath: string;
  /**
   * Storage backend for the DEX product tables (tokens/pairs/swaps/candles/…).
   * `postgres` moves them off SQLite; the `meta` watermarks always stay SQLite.
   */
  readonly dexDbBackend: "sqlite" | "postgres";
  /** Postgres connection string for the DEX store (required when postgres). */
  readonly dexDatabaseUrl: string | undefined;
  /** Ingestion behaviour. */
  readonly indexer: IndexerConfig;
  /** Operations dashboard (health & usage). */
  readonly monitor: MonitorConfig;
  /** Treasury wallet tracking for the ops dashboard. */
  readonly treasury: TreasuryConfig;
  /** DEX/token addresses. */
  readonly dex: DexConfig;
  /** Global Top Traders board (verified clamp-PnL) refresh + honesty floors. */
  readonly traderBoard: {
    readonly refreshMs: number;
    readonly minTrades: number;
    readonly minVolumeUsd: number;
  };
  /** Launchpad indexing (NOXA Fun, etc.). */
  readonly launch: LaunchConfig;
  /** Optional DexScreener logo fallback when on-chain logo() is unavailable. */
  readonly dexscreenerLogoFallback: boolean;
  /** DexScreener chain slug (e.g. robinhood). */
  readonly dexscreenerChainId: string;
  /** One-shot whole-table token metadata re-read (TokenMetadataSweep); indexer role only. */
  readonly tokenMetadataSweep: boolean;
  /** OpenSea API key — NFT image fallback stays off while null. */
  readonly openseaApiKey: string | null;
  /** OpenSea v2 chain slug for this chain (correct value discovered live). */
  readonly openseaChainSlug: string;
  /** WebSocket reconnection behaviour (used only in ws mode). */
  readonly reconnect: ReconnectConfig;
  /** Nest Explorer + shared normalized-data pipeline. */
  readonly explorer: ExplorerConfig;
  /** Backend alerts subsystem (rules + evaluator + inbox + channel stubs). */
  readonly alerts: AlertsConfig;
  /** Ops-critical owner pages from the indexer role's health summary. */
  readonly opsNotify: OpsNotifyConfig;
}
