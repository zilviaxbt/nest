import {
  AlertsEvaluator,
  ChannelDispatcher,
  EmailChannel,
  InboxChannel,
  SmsChannel,
  buildExternalDelivery,
  resolveExternalChannels,
  type AlertOutboxWorker,
} from "./alerts";
import { AnalyticsService, ApiServer } from "./api";
import { Contracts } from "./chain";
import { loadConfig } from "./config";
import {
  Database,
  MetaRepository,
  createPgDexRepositories,
  createSqliteDexAdapter,
  migrateDexMetaToPg,
} from "./database";
import { PgDatabase } from "./database/PgDatabase";
import { createPgAlertsRepositories } from "./database/repositories/PgAlertsRepositories";
import {
  createPgExplorerRepositories,
  createSqliteExplorerAdapter,
  type IExplorerRepositories,
  META_EXPLORER_DELTA_FLOOR_BLOCK,
} from "./database/repositories/explorer";
import {
  CoreIndexer,
  META_EXPLORER_LAST_BLOCK,
  META_RECEIPT_BACKFILL_ENABLED,
  ExplorerGapHealer,
  ReceiptEnricher,
  RelationshipAggregator,
  AddressBackfiller,
  balanceReseedRefusal,
  ensureDeltaFloor,
  receiptDeactivateLagBlocks,
  resolveReceiptBackfillEnabled,
} from "./indexers/core";
import { ExplorerService, LabelService } from "./services";
import { ExplorerPartitionManager } from "./services/ExplorerPartitionManager";
import { CopybackConsumerGate } from "./services/CopybackConsumerGate";
import {
  AbiRegistry,
  EventDispatcher,
  LogDecoderService,
  LogPoller,
  registerDefaultAbis,
} from "./indexer";
import {
  EXPLORER_LAG_RESUME_BLOCKS,
  EXPLORER_LAG_YIELD_BLOCKS,
  ExplorerLagGate,
} from "./indexer/explorerLagGate";
import { dexLiveLagGateStatus, isDexLiveTailBehind, META_DEX_LAST_BLOCK } from "./indexer/dexLivePriority";
import { UNISWAP_V4_POOL_MANAGER_ABI } from "./indexer/abis";
import { POOLS_TRADE_LAUNCHPAD_ABI } from "./indexer/abis/poolsTradeLaunchpad";
import { V4InitializeBackfiller } from "./indexers/v4/V4InitializeBackfiller";
import { V4InitializePrepass } from "./indexers/v4/V4InitializePrepass";
import { V4PoolIndexer } from "./indexers/v4/V4PoolIndexer";
import { V4SwapReconciler } from "./indexers/v4/V4SwapReconciler";
import { PoolsTradeLaunchBackfiller } from "./indexers/v4/PoolsTradeLaunchBackfiller";
import { PoolsTradeLaunchIndexer } from "./indexers/v4/PoolsTradeLaunchIndexer";
import {
  LaunchBackfiller,
  LaunchIndexer,
  SwapIndexer,
  createFeatureIndexers,
  type FeatureIndexer,
} from "./indexers";
import type { IChainClient, ILifecycle, ILogger, IMetrics, IRepositories } from "./interfaces";
import { LaunchSynthesizer } from "./launchpads";
import { bySlug } from "./launchpads/registry";
import { isShutdownError, planShutdown, runShutdown, SHUTDOWN_DRAIN_MS, type ShutdownStep } from "./lifecycle/shutdown";
import {
  BackfillTracker,
  Metrics,
  MetricsHistory,
  DbLookup,
  MetricsService,
  MonitoringServer,
  OpsNotifier,
  OpsNotifyConfigStore,
  PeakTracker,
  PairCacheReporter,
  PoolProvenanceReporter,
  SqlConsole,
  bindOpsNotifyControl,
  buildOpsNotifyTransport,
  resolveOpsNotifyKeys,
  type ExplorerPruneControl,
  type ReceiptBackfillControl,
  RPC_USAGE_KEY_PREFIX,
  RPC_USAGE_OFFSET,
  RPC_USAGE_ROLES,
  RPC_USAGE_STARTED_AT,
  type RpcUsageControl,
  type RpcUsageRecord,
  RpcUsageReporter,
  RpcFailoverReporter,
  RoleRosterReporter,
  SwapOpsCollector,
  SystemProbe,
  TrafficOpsCollector,
  TreasuryTracker,
} from "./monitoring";
import { HistoricalNativeUsd, PriceService } from "./pricing";
import { FailoverChainClient, HttpChainClient } from "./rpc";
import { urlRedactor } from "./shared/redact";
import {
  PairService,
  CandleBackfiller,
  CandlePruner,
  CandleRollupService,
  DexscreenerLogoService,
  LogoBackfiller,
  LogoEnrichmentService,
  AlertNotificationPruner,
  ExplorerPruner,
  isExplorerPruneEnabled,
  META_EXPLORER_PRUNE_ENABLED,
  reconcileRetentionFloorsAtBoot,
  GapReplayer,
  PairHourlyBackfiller,
  PairHourlyPruner,
  FeeTierBackfiller,
  NftBackfiller,
  SupplyBackfiller,
  SwapArchiveBackfiller,
  SwapPruner,
  TokenListingRefresher,
  TokenListingService,
  TokenMetadataRefresher,
  TokenMetadataService,
  TokenMetadataSweep,
  TraderBackfiller,
  TraderRollupService,
  ClampPnlRollupService,
  TraderLeaderboardJob,
  LaunchOutcomeJob,
  LaunchImageJob,
  LaunchLogoJob,
  V3StateRefresher,
  VolumeRollupService,
} from "./services";
import { NftSaleNormalizer } from "./nft/NftSaleNormalizer";
import { NftStatsJob } from "./nft/NftStatsJob";
import { NftImageJob } from "./nft/NftImageJob";
import { OpenSeaImageService } from "./nft/OpenSeaImageService";
import type { AppConfig } from "./types";
import { ConsoleLogger } from "./utils";

/** Event names the poller tracks (their ABIs are registered by default). */
const BASE_TRACKED_EVENTS = ["PairCreated", "Swap", "Sync", "Mint", "Burn"] as const;

/**
 * Composition root — the ONLY place concrete implementations are constructed and
 * wired together (manual dependency injection). Everything else depends on
 * interfaces, so swapping an implementation changes only this file. No globals.
 */
export class Application {
  private readonly config: AppConfig;
  private readonly logger: ILogger;
  private readonly database: Database;
  /** Postgres connection backing the explorer tables (only when EXPLORER_DB_BACKEND=postgres). */
  private readonly pgDatabase: PgDatabase | undefined;
  /** Postgres connection backing the DEX product tables (only when DEX_DB_BACKEND=postgres). */
  private readonly pgDexDatabase: PgDatabase | undefined;
  /** The SQL console's optional SELECT-only logins (MONITOR_*_PG_URL), one per distinct URL. */
  private readonly monitorSqlDatabases: PgDatabase[];
  /** The explorer repository set, backed by SQLite or Postgres per config. */
  private readonly explorerRepos: IExplorerRepositories;
  private readonly repositories: IRepositories;
  private readonly client: IChainClient;
  /** Set only when RPC_FALLBACK_URL is configured (then `client` === this). */
  private readonly failoverClient: FailoverChainClient | undefined;
  /** Flushes the failover breaker state to shared meta for the ops dashboard. */
  private readonly failoverReporter: RpcFailoverReporter | undefined;
  private readonly featureIndexers: FeatureIndexer[];
  private readonly poller: LogPoller;
  private readonly coreIndexer: CoreIndexer | undefined;
  private readonly relationshipAggregator: RelationshipAggregator | undefined;
  private readonly receiptEnricher: ReceiptEnricher | undefined;
  private readonly explorerGapHealer: ExplorerGapHealer | undefined;
  private readonly addressBackfiller: AddressBackfiller | undefined;
  /** Explorer Plan A partition maintenance: the explorer role on Postgres only. */
  private readonly partitionManager: ExplorerPartitionManager | undefined;
  /** Holds the forward consumers while a Plan A copy-back is mid-suffix (amendment A3): the explorer role only. */
  private readonly copybackGate: CopybackConsumerGate | undefined;
  private readonly apiServer: ApiServer;
  private readonly systemProbe: SystemProbe;
  private readonly peakTracker: PeakTracker;
  private readonly metricsHistory: MetricsHistory;
  private readonly opsNotifier: OpsNotifier;
  private readonly opsNotifyStore: OpsNotifyConfigStore;
  private readonly monitoringServer: MonitoringServer;
  /** Not a startable: the constructor starts its DexScreener sweep (indexer roles), stop() ends it. */
  private readonly logoEnrichment: LogoEnrichmentService;
  /** Not a startable: launch synthesis runs off the poller's pair discovery, stop() waits for it. */
  private readonly launchSynthesizer: LaunchSynthesizer;

  private readonly startables: ILifecycle[];
  private shuttingDown = false;
  /** The one shutdown every stop() call (and every signal) waits on. */
  private stopping: Promise<void> | undefined;

  constructor() {
    // 1. Config (the only reader of process.env) + logger.
    const { config, warnings } = loadConfig();
    this.config = config;
    this.logger = new ConsoleLogger({ level: config.logLevel, pretty: config.logPretty });
    for (const warning of warnings) this.logger.warn(warning);

    // Role split: heavy/continuous writes are spread across separate OS processes
    // that share the same WAL file, so no subsystem blocks another's event loop.
    //   - indexer:  DEX ingestion + rollups + pruners + monitor.
    //   - explorer: full-block explorer core + receipt enricher + relationship agg.
    //   - api:      read-only REST API.
    //   - all:      legacy single process (everything).
    // The explorer core is split off the DEX indexer because it can't keep pace
    // with the sub-second block head while sharing an event loop with the poller
    // and rollups; its own process lets it track the tip.
    const runIndexer = config.role === "all" || config.role === "indexer";
    const runApi = config.role === "all" || config.role === "api";
    const runExplorer = config.role === "all" || config.role === "explorer";

    // 2. Storage. Only the DEX indexer/all migrates on open (schema owner). The
    // explorer + api processes open the same WAL file read-mostly and skip DDL to
    // avoid two processes racing on CREATE/ALTER; the launcher staggers them after
    // the indexer so the schema exists before their repositories prepare.
    this.database = new Database(config.databasePath, this.logger, { migrate: runIndexer });
    // Writer processes keep the WAL bounded with frequent non-blocking PASSIVE
    // checkpoints (see Database.startCheckpointing). Readers (api) don't
    // checkpoint. Jittered so two writers don't collide every interval.
    if (runIndexer || runExplorer) {
      this.database.startCheckpointing(10_000 + Math.floor(Math.random() * 3_000));
    }
    // DEX product tables (tokens/pairs/swaps/candles/…) live on SQLite (via a
    // thin async adapter) or Postgres (its own write-optimized store), selected
    // by DEX_DB_BACKEND. On Postgres the `meta` watermarks ride the SAME store
    // as the data (the dex_meta table — see PgDexRepositories for the
    // durability rationale and the DEX_META_BACKEND rollback switch); they are
    // seeded once from the SQLite meta table in start(). The pool is
    // constructed here (sync); its async schema apply happens in start().
    // Only writer roles migrate.
    if (config.dexDbBackend === "postgres") {
      if (!config.dexDatabaseUrl) {
        throw new Error(
          "DEX_DB_BACKEND=postgres requires DEX_DATABASE_URL (e.g. postgres://nest:nest@localhost:5432/nest)",
        );
      }
      // Role-tuned pools: API stays small + statement_timeout; indexer gets more
      // writers for ingest; explorer is write-heavy but separate.
      const dexMax =
        config.role === "api" ? 12 : config.role === "indexer" ? 24 : config.role === "explorer" ? 8 : 16;
      this.pgDexDatabase = new PgDatabase(config.dexDatabaseUrl, this.logger, {
        // EVERY role applies the (idempotent, advisory-locked) DEX schema.
        // Reads and the DDL they depend on ship in the same commit; when only
        // the indexer migrated, an api role restarting first served 42703s
        // for every board read — a full endpoint outage from a column that
        // existed in the repo but not yet in the database.
        migrate: true,
        schemaFile: "schema-dex.sql",
        maxConnections: dexMax,
        statementTimeoutMs: runApi && !runIndexer ? 8_000 : undefined,
      });
      this.repositories = createPgDexRepositories(this.pgDexDatabase, this.database);
      this.logger.info("DEX tables backed by Postgres", { maxConnections: dexMax, role: config.role });
    } else {
      this.repositories = createSqliteDexAdapter(this.database);
    }
    // Normalized blockchain entities shared by Nest Explorer + Nest Maps. These
    // can live on SQLite (shared nest.db, via a thin async adapter) or Postgres
    // (its own write-optimized store), selected by EXPLORER_DB_BACKEND. Postgres
    // lets the write-heavy explorer dataset escape SQLite's single-writer lock.
    // The pool is constructed here (sync); its async schema apply + connectivity
    // check happen in start() via initExplorerStore(). Only writer roles migrate.
    if (config.explorer.dbBackend === "postgres") {
      if (!config.explorer.databaseUrl) {
        throw new Error(
          "EXPLORER_DB_BACKEND=postgres requires EXPLORER_DATABASE_URL (e.g. postgres://nest:nest@localhost:5432/nest)",
        );
      }
      const explorerMax =
        config.role === "explorer" ? 20 : config.role === "api" ? 8 : 12;
      this.pgDatabase = new PgDatabase(config.explorer.databaseUrl, this.logger, {
        migrate: runExplorer,
        // The alerts tables (rules/state/inbox/dedup/contacts) live beside the
        // explorer schema in the same database; the explorer role owns both
        // DDL files on boot, the api role stays DDL-free (migrate=false above).
        extraSchemaFiles: ["schema-alerts.sql"],
        maxConnections: explorerMax,
        statementTimeoutMs: runApi && !runExplorer ? 8_000 : undefined,
      });
      this.explorerRepos = createPgExplorerRepositories(this.pgDatabase);
      this.logger.info("Explorer tables backed by Postgres");
    } else {
      // Explorer-on-SQLite watermarks stay in the shared SQLite `meta` table
      // regardless of where the DEX meta lives — a dedicated repo over the same
      // table, NOT this.repositories.meta (which is Postgres-backed when
      // DEX_DB_BACKEND=postgres and would silently move explorer watermarks).
      this.explorerRepos = createSqliteExplorerAdapter(
        this.database,
        new MetaRepository(this.database.db),
      );
    }
    const explorerRepos = this.explorerRepos;
    const explorerChainId = config.chainId ?? 4663;

    // 2b. Observability — a metrics collector (fed by the RPC client + API) and
    // a host/process probe. Created before the components they observe.
    const metrics = new Metrics();
    const backfillTracker = new BackfillTracker();
    // Aggregates swap-widget events pushed from the public web app (a separate
    // process) so the ops dashboard can monitor live swap health under load.
    const swapOps = new SwapOpsCollector({
      uniswapApiRpsLimit: config.monitor.uniswapApiRpsLimit,
    });
    // Website + Nest API traffic (volume, top talkers, flood pressure).
    const trafficOps = new TrafficOpsCollector();
    this.systemProbe = new SystemProbe(this.logger);

    // 3. Chain access (HTTP polling client + typed contract readers). With
    // RPC_FALLBACK_URL set, the primary is wrapped in a failover breaker that
    // reroutes to the secondary endpoint while the primary is unhealthy and
    // probes its way back automatically (see FailoverChainClient).
    const primaryClient = new HttpChainClient(
      {
        url: config.rpcUrl,
        chainId: config.chainId,
        maxConcurrency: config.indexer.rpcMaxConcurrency,
        maxRps: config.indexer.rpcMaxRps,
        maxBurst: config.indexer.rpcMaxBurst,
        batchMaxCount: config.indexer.rpcBatchMaxCount,
        requestTimeoutMs: config.indexer.rpcRequestTimeoutMs,
        // With a second endpoint waiting, failing over fast beats retrying
        // long: the standalone 8-retry envelope would turn a dead primary
        // into minutes of stall per call before the breaker could react.
        ...(config.rpcFallback.url ? { maxRetries: config.rpcFallback.primaryMaxRetries } : {}),
      },
      this.logger,
      metrics,
    );
    if (config.rpcFallback.url) {
      // Prefixed ops keep fallback traffic (which burns hosted-provider quota)
      // separate from primary traffic on the dashboard's per-op table.
      const fallbackMetrics: IMetrics = {
        recordRpc: (op, ok, ms) => metrics.recordRpc(`fallback:${op}`, ok, ms),
        recordRpcRateLimit: (op) => metrics.recordRpcRateLimit(`fallback:${op}`),
        recordApiRequest: (route, status, ms) => metrics.recordApiRequest(route, status, ms),
      };
      const fallbackHttpClient = new HttpChainClient(
        {
          url: config.rpcFallback.url,
          chainId: config.chainId,
          maxConcurrency: config.rpcFallback.maxConcurrency,
          maxRps: config.rpcFallback.maxRps,
          maxBurst: config.rpcFallback.maxBurst,
          requestTimeoutMs: config.indexer.rpcRequestTimeoutMs,
        },
        this.logger.child("fallback"),
        fallbackMetrics,
      );
      this.failoverClient = new FailoverChainClient(
        primaryClient,
        fallbackHttpClient,
        {
          failureThreshold: config.rpcFallback.failureThreshold,
          probeIntervalMs: config.rpcFallback.probeIntervalMs,
          recoveryProbes: config.rpcFallback.recoveryProbes,
          maxHeadLagBlocks: config.rpcFallback.maxHeadLagBlocks,
          recoveryMaxHeadLagBlocks: config.rpcFallback.recoveryMaxHeadLagBlocks,
          lagTripProbes: config.rpcFallback.lagTripProbes,
          // The fallback serves nothing until its eth_chainId matches this
          // (CHAIN_ID; unset, the primary's own answer).
          expectedChainId: config.chainId,
          // The reporter is constructed further down (it needs the meta repo);
          // read the field at call time so trips flush to the dashboard
          // immediately instead of waiting out the 15s cadence.
          onModeChange: () => this.failoverReporter?.flushNow(),
        },
        this.logger,
      );
      this.client = this.failoverClient;
      // Names and numbers only: the fallback URL carries a provider key.
      this.logger.info("RPC failover armed: secondary endpoint configured", {
        failureThreshold: config.rpcFallback.failureThreshold,
        probeIntervalMs: config.rpcFallback.probeIntervalMs,
        maxHeadLagBlocks: config.rpcFallback.maxHeadLagBlocks,
        lagTripProbes: config.rpcFallback.lagTripProbes,
        recoveryMaxHeadLagBlocks: config.rpcFallback.recoveryMaxHeadLagBlocks,
        recoveryProbes: config.rpcFallback.recoveryProbes,
        expectedChainId: config.chainId ?? "the primary's",
        fallbackMaxRps: config.rpcFallback.maxRps,
        fallbackMaxConcurrency: config.rpcFallback.maxConcurrency,
      });
    } else {
      this.failoverClient = undefined;
      this.client = primaryClient;
    }
    const contracts = new Contracts(this.client);
    const dexscreenerLogos = new DexscreenerLogoService(
      config.dexscreenerChainId,
      config.dexscreenerLogoFallback,
      this.logger,
    );
    if (config.dexscreenerLogoFallback) {
      this.logger.info("DexScreener logo fallback enabled", { chainId: config.dexscreenerChainId });
    }

    // 4. Decoding stack.
    const registry = new AbiRegistry(this.logger);
    registerDefaultAbis(registry, this.logger);
    // V4 is registered CONDITIONALLY: registration is what adds its topics to
    // the poller's chain-wide filter, so an unset DEX_V4_POOL_MANAGERS keeps
    // ingest byte-identical to before (the dark-deploy mechanism).
    const v4Enabled = config.dex.v4PoolManagers.length > 0 && !config.dex.v4Disabled;
    if (v4Enabled) {
      registry.register("UniswapV4PoolManager", UNISWAP_V4_POOL_MANAGER_ABI);
      this.logger.info("v4 ingestion enabled", { managers: config.dex.v4PoolManagers });
    } else if (config.dex.v4PoolManagers.length > 0) {
      this.logger.info("V4_INGEST_DISABLED=1 — v4 ingestion off");
    }
    const decoder = new LogDecoderService(registry, this.logger);

    // 5. Domain services.
    const tokenMetadata = new TokenMetadataService(
      this.repositories.tokens,
      contracts,
      dexscreenerLogos,
      this.logger,
    );
    const pairService = new PairService(
      this.repositories.pairs,
      tokenMetadata,
      contracts,
      this.logger,
      { trustedFactories: config.dex.trustedFactories, mode: config.dex.poolProvenance },
    );
    // Instant-pool launchpads (Pons, Party, Openfair) never emit TokenLaunched —
    // their launch IS the creation of a token/WETH pool from a registry factory.
    // Hook the pair-discovery seam so those pools synthesize launches rows
    // (fire-and-forget; ON CONFLICT DO NOTHING so TokenLaunched rows always win).
    const launchSynthesizer = new LaunchSynthesizer(
      this.repositories.launches,
      explorerRepos.transactions,
      this.client,
      { wrappedNative: config.dex.wrappedNative, disabled: config.launch.synthDisabled },
      this.logger,
    );
    this.launchSynthesizer = launchSynthesizer;
    if (config.launch.synthDisabled) {
      this.logger.info("LAUNCHPAD_SYNTH_DISABLED=1 — pair-discovery launch synthesis off");
    }
    pairService.setOnNewPair((pair, ctx) => launchSynthesizer.onPairDiscovered(pair, ctx));
    const priceService = new PriceService(
      this.repositories.pairs,
      this.repositories.tokens,
      config.dex,
    );
    const candleRollup = new CandleRollupService(this.repositories.candles);
    const volumeRollup = new VolumeRollupService(this.repositories.pairHourly);
    const traderRollup = new TraderRollupService(
      this.repositories.traderStats,
      this.repositories.pairs,
      config.dex.wrappedNative,
    );
    // Verified-PnL clamp rollup — the Top Traders backbone (owner mandate
    // 2026-08-23). Stateless service; rides SwapIndexer's transaction.
    const clampPnl = new ClampPnlRollupService();
    // The native/USD rate at past moments, read from the live reference
    // pool's own stored trades. SwapIndexer values a gap replay of an old
    // range at its own time's rate from it (counting the replay's own
    // reference trades), and V4SwapReconciler its refills. Stateless.
    const historicalRates = new HistoricalNativeUsd({
      referencePool: (atTs) => priceService.nativeUsdReferencePool(atTs),
      swaps: this.repositories.swaps,
    });

    // 6. Event routing + feature indexers (handlers that persist data).
    const dispatcher = new EventDispatcher(this.logger);
    this.featureIndexers = createFeatureIndexers({
      repositories: this.repositories,
      pairService,
      priceService,
      candleRollup,
      volumeRollup,
      traderRollup,
      wrappedNative: config.dex.wrappedNative,
      v4PoolManagers: v4Enabled ? config.dex.v4PoolManagers : [],
      clampPnl,
      historicalRates,
      metrics,
      logger: this.logger,
    });

    // Launch indexing (NOXA Fun) is enabled only when a factory is configured.
    const trackedEvents: string[] = [...BASE_TRACKED_EVENTS];
    let launchBackfiller: LaunchBackfiller | undefined;
    if (config.launch.factories.length > 0) {
      const launchIndexer = new LaunchIndexer(
        this.repositories.launches,
        pairService,
        config.launch.factories,
        this.logger,
      );
      this.featureIndexers.push(launchIndexer);
      trackedEvents.push("TokenLaunched");
      launchBackfiller = new LaunchBackfiller(
        this.client,
        decoder,
        launchIndexer,
        this.repositories.meta,
        registry,
        config.launch,
        this.logger,
        backfillTracker,
      );
    } else {
      this.logger.warn("LAUNCH_FACTORY_ADDRESS not set — launches feed disabled");
    }

    // V4 singleton ingestion (pools.trade era): Initialize → pair rows (and
    // launch synthesis via the same onNewPair seam), plus a one-shot history
    // walk for pools created before enablement.
    let v4InitBackfiller: V4InitializeBackfiller | undefined;
    let v4InitPrepass: V4InitializePrepass | undefined;
    let poolsTradeBackfiller: PoolsTradeLaunchBackfiller | undefined;
    if (v4Enabled) {
      const v4PoolIndexer = new V4PoolIndexer(
        pairService,
        config.dex.v4PoolManagers,
        config.dex.wrappedNative,
        this.logger,
      );
      this.featureIndexers.push(v4PoolIndexer);
      trackedEvents.push("Initialize");
      v4InitBackfiller = new V4InitializeBackfiller(
        this.client,
        decoder,
        v4PoolIndexer,
        this.repositories.meta,
        registry,
        config.dex.v4PoolManagers,
        this.logger,
        backfillTracker,
      );
      // Pools whose Initialize sits in a still-unreplayed gap row: registered
      // ahead of the replay so their live swaps stop being dropped.
      v4InitPrepass = new V4InitializePrepass(
        this.client,
        decoder,
        v4PoolIndexer,
        this.repositories.ingestGaps,
        this.repositories.meta,
        registry,
        config.dex.v4PoolManagers,
        this.logger,
        { enabled: config.dex.v4InitPrepassEnabled, gatePollMs: config.indexer.pollIntervalMs },
        backfillTracker,
      );

      // pools.trade launch attribution: its pools are HOOKLESS v4, invisible
      // to the synthesizer's hook keying — its launchpads announce launches
      // via TokenLaunched(poolId + PoolKey) instead (registry-driven set).
      const poolsTrade = bySlug("poolstrade");
      const ptFactories = poolsTrade?.launchEventFactories ?? [];
      if (ptFactories.length > 0) {
        registry.register("PoolsTradeLaunchpad", POOLS_TRADE_LAUNCHPAD_ABI);
        const ptIndexer = new PoolsTradeLaunchIndexer(
          this.repositories.launches,
          ptFactories,
          config.dex.wrappedNative,
          this.logger,
        );
        this.featureIndexers.push(ptIndexer);
        if (!trackedEvents.includes("TokenLaunched")) trackedEvents.push("TokenLaunched");
        poolsTradeBackfiller = new PoolsTradeLaunchBackfiller(
          this.client,
          decoder,
          ptIndexer,
          this.repositories.meta,
          ptFactories,
          this.logger,
          backfillTracker,
        );
      }
    }

    for (const indexer of this.featureIndexers) dispatcher.register(indexer);

    // 7. Ingestion (backfill + live tail via getLogs).
    this.poller = new LogPoller(
      this.client,
      decoder,
      dispatcher,
      pairService,
      this.repositories.meta,
      this.repositories.ingestGaps,
      registry,
      config,
      trackedEvents,
      metrics,
      this.logger,
    );

    // Replays the ranges the live tail skipped over (LogPoller skip-ahead
    // records them in ingest_gaps) through the poller's own pipeline, so
    // skipping keeps the API responsive without permanently losing the trades.
    // The explorer-lag gate makes replay polite ACROSS pipelines too: on
    // 2026-08-31 its writes starved the explorer's catch-up on the shared
    // disk. explorerRepos.meta is wired for every role (the receipt-backfill
    // toggle already reads it from this process), so the indexer can watch
    // the explorer watermark without constructing any explorer indexer; the
    // gate's frozen-watermark valve keeps a missing/parked explorer from
    // stalling replay forever.
    const explorerLagGate = new ExplorerLagGate(this.client, explorerRepos.meta);
    const gapReplayer = new GapReplayer(
      this.repositories.ingestGaps,
      this.poller,
      this.client,
      this.repositories.meta,
      config,
      this.logger,
      backfillTracker,
      explorerLagGate,
    );
    // Refills v4 swaps SwapIndexer dropped while their pool was unregistered
    // (see V4SwapReconciler). Shares the one explorer gate with the replayer.
    const swapIndexer = this.featureIndexers.find((i): i is SwapIndexer => i instanceof SwapIndexer);
    const v4SwapReconciler =
      v4Enabled && config.dex.v4SwapReconcile?.enabled && swapIndexer
        ? new V4SwapReconciler({
            client: this.client,
            decoder,
            sink: swapIndexer,
            archive: this.repositories.swapArchive,
            rates: historicalRates,
            pairs: pairService,
            gaps: this.repositories.ingestGaps,
            meta: this.repositories.meta,
            managers: config.dex.v4PoolManagers,
            settings: {
              ...config.dex.v4SwapReconcile,
              swapRetentionHours: config.indexer.swapRetentionHours,
              backfillBlocks: config.indexer.backfillBlocks,
              pollIntervalMs: config.indexer.pollIntervalMs,
            },
            logger: this.logger,
            tracker: backfillTracker,
            explorerGate: explorerLagGate,
          })
        : undefined;

    // 8. Read API for the frontend.
    const analytics = new AnalyticsService(this.repositories, priceService, config.dex, config.launch);
    const logoEnrichment = new LogoEnrichmentService(
      this.repositories.tokens,
      dexscreenerLogos,
      this.logger,
      backfillTracker,
    );
    this.logoEnrichment = logoEnrichment;

    // 8a. Nest Explorer + Nest Maps shared read models (behind EXPLORER_ENABLED).
    let explorerService: ExplorerService | undefined;
    if (config.explorer.enabled) {
      const labelService = new LabelService(
        explorerRepos,
        this.repositories.tokens,
        this.repositories.pairs,
        this.repositories.launches,
        explorerChainId,
        {
          factories: config.dex.factories,
          v3Factories: config.dex.v3Factories,
          launchFactories: config.launch.factories,
        },
      );
      void labelService.ensureSeeded().catch(() => {
        /* best-effort public entity seed */
      });
      explorerService = new ExplorerService(
        explorerRepos,
        this.repositories.tokens,
        this.repositories.pairs,
        this.repositories.launches,
        labelService,
        this.client,
        {
          chainId: explorerChainId,
          nativeSymbol: config.explorer.nativeSymbol,
          maxGraphNodes: config.explorer.maxGraphNodes,
          flags: {
            explorer: config.explorer.enabled,
            coreIndexer: config.explorer.coreIndexerEnabled,
            internalTraces: config.explorer.internalTracesEnabled,
            nft: config.explorer.nftEnabled,
            // Market endpoints require the NFT index itself to be on.
            nftMarket: config.explorer.nftMarketEnabled && config.explorer.nftEnabled,
            readContract: config.explorer.readContractEnabled,
            writeContract: config.explorer.writeContractEnabled,
          },
        },
        this.logger,
        priceService,
        this.repositories.tokenListings,
      );
    }

    // 8b. Explorer normalized-data ingestion (behind EXPLORER_CORE_INDEXER_ENABLED).
    if (config.explorer.coreIndexerEnabled) {
      this.relationshipAggregator = new RelationshipAggregator(
        explorerRepos,
        this.client,
        { intervalMs: config.explorer.relIntervalMs, chunkBlocks: config.explorer.relChunkBlocks },
        this.logger,
      );
      this.coreIndexer = new CoreIndexer(
        this.client,
        explorerRepos,
        this.repositories.tokens,
        {
          chainId: explorerChainId,
          confirmations: config.indexer.confirmations,
          pollIntervalMs: config.indexer.pollIntervalMs,
          maxBlocksPerTick: config.explorer.maxBlocksPerTick,
          backfillBlocks: config.explorer.backfillBlocks,
          historyBackfillBlocks: config.explorer.historyBackfillBlocks,
          receiptConcurrency: config.explorer.receiptConcurrency,
          blockConcurrency: config.explorer.blockConcurrency,
          maxLagBlocks: config.explorer.maxLagBlocks,
          resolveBytecode: config.explorer.resolveBytecode,
          nftEnabled: config.explorer.nftEnabled,
          liveReceipts: config.explorer.liveReceipts,
          onHistoryRangePersisted: (from, to) =>
            this.relationshipAggregator!.aggregateRange(from, to),
          // The aggregator above is wired, so rows past retention that are
          // not stored get their Nest Maps edges inline (Plan A PR-2).
          relationshipEdges: true,
          // A window above the newest partition, or past a still-plain
          // table's cutover CHECK: the partition manager acts at once (PR-3).
          onPartitionError: (err) => this.partitionManager?.onPartitionError(err),
        },
        this.logger,
      );
      // Heals the ranges the live tail's fast-forward skipped (owner ruling
      // 2026-08-26: never have gaps). Yields to the tail on the same sticky
      // hysteresis the DEX replayer uses.
      // Blocks the node cannot serve are set aside in explorer_blocked_blocks;
      // with EXPLORER_HEAL_FALLBACK_RPC_URL set the healer (and only the healer)
      // reads them from that endpoint instead. Small fixed budget: a handful of
      // calls per blocked block, never the live tail's traffic.
      const healFallback = config.explorer.healFallbackRpcUrl
        ? new HttpChainClient(
            {
              url: config.explorer.healFallbackRpcUrl,
              chainId: config.chainId,
              maxConcurrency: 4,
              maxRps: 4,
              maxBurst: 8,
              requestTimeoutMs: config.indexer.rpcRequestTimeoutMs,
            },
            this.logger.child("heal-fallback"),
            // Its own op label on the dashboard's per-op table, so every call
            // and any 429 the endpoint returns shows apart from node traffic.
            // Not FALLBACK_OP_PREFIX: that one feeds the failover breaker's
            // "fallback provider erroring" page.
            {
              recordRpc: (op, ok, ms) => metrics.recordRpc(`heal-fallback:${op}`, ok, ms),
              recordRpcRateLimit: (op) => metrics.recordRpcRateLimit(`heal-fallback:${op}`),
              recordApiRequest: (route, status, ms) => metrics.recordApiRequest(route, status, ms),
            },
          )
        : undefined;
      this.explorerGapHealer = new ExplorerGapHealer(
        explorerRepos,
        this.coreIndexer,
        this.client,
        this.logger,
        healFallback,
      );
      // Backfills gas used / fee / status that the fast log-based path leaves null,
      // using whatever RPC budget the live indexer leaves free. Always wired when
      // the Explorer indexer runs so the dashboard kill-switch stays available; the
      // env flag only sets the DEFAULT state (paused when false) until an operator
      // flips the toggle, which persists in the shared meta flag.
      const activateLag = config.explorer.receiptBackfillMaxLagBlocks;
      this.receiptEnricher = new ReceiptEnricher(
        this.client,
        explorerRepos,
        {
          intervalMs: config.explorer.receiptBackfillIntervalMs,
          idleIntervalMs: Math.max(5000, config.explorer.receiptBackfillIntervalMs * 10),
          batchBlocks: config.explorer.receiptBackfillBatchBlocks,
          concurrency: config.explorer.receiptBackfillConcurrency,
          activateLagBlocks: activateLag,
          // Resume at `activateLag`, pause once ~1.5x beyond it (hysteresis;
          // narrowed from 3x per the 2026-08-31 audit — catch-up owns the disk).
          deactivateLagBlocks: receiptDeactivateLagBlocks(activateLag),
          defaultEnabled: config.explorer.receiptBackfillEnabled,
        },
        this.logger,
      );
    }

    this.addressBackfiller =
      config.explorer.enabled && config.explorer.addressBackfillEnabled
        ? new AddressBackfiller(
            this.coreIndexer,
            this.relationshipAggregator,
            explorerRepos.meta,
            this.client,
            {
              enabled: true,
              explorerApiUrl: config.explorer.explorerApiUrl,
              explorerApiKey: config.explorer.explorerApiKey,
              maxTxs: config.explorer.addressBackfillMaxTxs,
              maxBlocks: config.explorer.addressBackfillMaxBlocks,
              concurrency: config.explorer.addressBackfillConcurrency,
              pollIntervalMs: 3000,
            },
            this.logger,
          )
        : undefined;

    // Nest Alerts storage — Postgres-only by design (schema-alerts.sql rides
    // the explorer store), shared by BOTH consumers: the /api/alerts router
    // (api role) and the evaluator + pruner (explorer role, below). Without
    // EXPLORER_DB_BACKEND=postgres the whole subsystem stays off.
    const alertsRepos =
      config.alerts.enabled && this.pgDatabase
        ? createPgAlertsRepositories(this.pgDatabase, config.alerts.cooldownFloorSec)
        : undefined;
    if (config.alerts.enabled && !this.pgDatabase) {
      this.logger.warn(
        "ALERTS_ENABLED but EXPLORER_DB_BACKEND is not postgres — alerts disabled " +
          "(the alerts tables live in the Postgres explorer store)",
      );
    }

    this.apiServer = new ApiServer(
      config,
      analytics,
      logoEnrichment,
      this.client,
      this.logger,
      metrics,
      trafficOps,
      explorerService,
      this.addressBackfiller,
      runApi && alertsRepos
        ? {
            repos: alertsRepos,
            explorerMeta: explorerRepos.meta,
            dexMeta: this.repositories.meta,
            config: config.alerts,
            externalChannels: resolveExternalChannels(config.alerts, config.role),
          }
        : undefined,
    );

    // 8b. Monitoring dashboard on a separate, loopback-only port.
    // Tracks the treasury wallet's native + $NEST balances for the dashboard.
    const treasuryTracker = new TreasuryTracker(
      contracts,
      this.client,
      priceService,
      config.treasury,
      this.logger,
    );
    // Remembers the worst CPU/RAM/vCPU peaks and logs CPU spike episodes. Fed by
    // the probe's ~2s sampling loop so short bursts are captured even when the
    // dashboard isn't open, and persisted so peaks survive restarts.
    this.peakTracker = new PeakTracker(this.database, this.logger);
    this.systemProbe.onSample((process, system) => this.peakTracker.observe(process, system));
    const metricsService = new MetricsService(
      this.repositories,
      this.client,
      metrics,
      this.systemProbe,
      priceService,
      backfillTracker,
      swapOps,
      trafficOps,
      treasuryTracker,
      this.peakTracker,
      config,
      this.logger,
      config.explorer.enabled ? explorerRepos : null,
      // The node probe must be the PRIMARY client, never the failover wrapper.
      {
        nodeProbe: primaryClient,
        replayStatus: gapReplayer.status,
        dexGateStatus: dexLiveLagGateStatus,
        explorerGateStatus: () => explorerLagGate.status(),
      },
    );
    this.metricsHistory = new MetricsHistory(this.database, metricsService, config.monitor, this.logger);
    // Ops-critical owner pages: reads the snapshot MetricsHistory and the
    // dashboard already build (a cache read — it never starts a build of its
    // own), pages a config-gated webhook on confirmed critical
    // onset/clear/persist. The transport is null whenever the config cannot
    // deliver (loadConfig warned at boot) — reports disabled, pages nobody.
    // Starts on env; a dashboard-saved record (explorer meta) replaces it
    // wholesale at boot (start()) and whenever the store sees it change.
    this.opsNotifyStore = new OpsNotifyConfigStore(
      explorerRepos.meta,
      config.opsNotify,
      resolveOpsNotifyKeys(config.opsNotify, config.monitor.ingestToken),
      this.logger,
    );
    const opsNotifyStore = this.opsNotifyStore;
    const envOpsNotify = opsNotifyStore.current.effective;
    this.opsNotifier = new OpsNotifier(
      envOpsNotify,
      metricsService,
      buildOpsNotifyTransport(envOpsNotify, this.logger),
      explorerRepos.meta,
      { role: config.role, box: config.monitor.boxLabel },
      this.logger,
      { refreshConfig: () => opsNotifyStore.refresh() },
    );
    const opsNotifyControl = bindOpsNotifyControl(this.opsNotifier, opsNotifyStore);
    // Dashboard kill-switch for receipt backfill, backed by the shared explorer-meta
    // flag so the toggle (indexer process) reaches the enricher (explorer process).
    const receiptBackfillControl: ReceiptBackfillControl = {
      // Available whenever the Explorer ingestion engine runs; the toggle stays
      // visible even when EXPLORER_RECEIPT_BACKFILL_ENABLED=false (it just shows OFF).
      available: config.explorer.enabled && config.explorer.coreIndexerEnabled,
      isEnabled: async () =>
        resolveReceiptBackfillEnabled(
          await explorerRepos.meta.get(META_RECEIPT_BACKFILL_ENABLED),
          config.explorer.receiptBackfillEnabled,
        ),
      setEnabled: async (enabled) => {
        await explorerRepos.meta.set(META_RECEIPT_BACKFILL_ENABLED, enabled ? "1" : "0");
      },
    };
    // Same kill-switch pattern for the explorer retention pruner: the pruner
    // re-reads the flag every pass AND between drain chunks, so an operator can
    // stop a multi-hour first-enable drain without a restart (2026-08-31 audit).
    const explorerPruneControl: ExplorerPruneControl = {
      // Available wherever the explorer store exists; retentionDays=0 keeps the
      // pruner itself inert regardless of the toggle (it just shows ON).
      available: config.explorer.enabled,
      isEnabled: async () =>
        isExplorerPruneEnabled(await explorerRepos.meta.get(META_EXPLORER_PRUNE_ENABLED)),
      setEnabled: async (enabled) => {
        await explorerRepos.meta.set(META_EXPLORER_PRUNE_ENABLED, enabled ? "1" : "0");
      },
    };
    // Runtime control to align the self-tracked RPC counter with the provider's
    // own number (calls made before tracking began) or reset the period. Backed
    // by a shared meta offset the aggregator adds to the summed per-role totals.
    const readRpcRawTotal = async (): Promise<number> => {
      let sum = 0;
      for (const role of RPC_USAGE_ROLES) {
        const raw = await explorerRepos.meta.get(`${RPC_USAGE_KEY_PREFIX}${role}`);
        if (!raw) continue;
        try {
          const rec = JSON.parse(raw) as RpcUsageRecord;
          if (Number.isFinite(rec.total)) sum += rec.total;
        } catch {
          // ignore malformed record
        }
      }
      return sum;
    };
    const readRpcOffset = async (): Promise<number> => {
      const raw = await explorerRepos.meta.get(RPC_USAGE_OFFSET);
      const n = raw ? Number(raw) : 0;
      return Number.isFinite(n) ? n : 0;
    };
    const rpcUsageControl: RpcUsageControl = {
      available: true,
      currentTotal: async () => Math.max(0, (await readRpcRawTotal()) + (await readRpcOffset())),
      align: async (total) => {
        const raw = await readRpcRawTotal();
        await explorerRepos.meta.set(RPC_USAGE_OFFSET, String(Math.round(total - raw)));
      },
      reset: async () => {
        const raw = await readRpcRawTotal();
        await explorerRepos.meta.set(RPC_USAGE_OFFSET, String(-raw));
        await explorerRepos.meta.set(RPC_USAGE_STARTED_AT, String(Date.now()));
      },
    };

    // SQL console Postgres sessions (see SqlConsole). A source whose
    // MONITOR_*_PG_URL is set runs console statements on that SELECT-only
    // login; otherwise on a client of its writer's own pool. Either way the
    // session is read-only, rolled back and destroyed. Logins are opened only
    // in the role that serves the monitor, one store per distinct URL (DEX and
    // explorer share the nest database, so one login can serve both), and
    // their pools stay empty until a console query asks. The URLs are never
    // logged, and console errors are scrubbed of them.
    const monitorSqlByUrl = new Map<string, PgDatabase>();
    const monitorSqlDatabase = (url: string | undefined, writer: PgDatabase | undefined): PgDatabase | undefined => {
      if (!url || !writer || !runIndexer) return undefined;
      let db = monitorSqlByUrl.get(url);
      if (!db) {
        db = new PgDatabase(url, this.logger, { migrate: false, maxConnections: 2 });
        monitorSqlByUrl.set(url, db);
      }
      return db;
    };
    const dexMonitorDb = monitorSqlDatabase(config.monitor.dexPgUrl, this.pgDexDatabase);
    const explorerMonitorDb = monitorSqlDatabase(config.monitor.explorerPgUrl, this.pgDatabase);
    this.monitorSqlDatabases = [...monitorSqlByUrl.values()];
    const monitorUrlScrubbers = [...monitorSqlByUrl.keys()].map((url) => urlRedactor(url));
    if (runIndexer && (this.pgDexDatabase || this.pgDatabase)) {
      const mode = (writer: PgDatabase | undefined, monitor: PgDatabase | undefined): string =>
        !writer ? "not on Postgres" : monitor ? "SELECT-only monitor login" : "writer pool, read-only session";
      this.logger.info("SQL console Postgres sessions", {
        dex: mode(this.pgDexDatabase, dexMonitorDb),
        explorer: mode(this.pgDatabase, explorerMonitorDb),
      });
    }

    this.monitoringServer = new MonitoringServer(
      config.monitor,
      metricsService,
      this.metricsHistory,
      swapOps,
      trafficOps,
      this.logger,
      receiptBackfillControl,
      rpcUsageControl,
      new DbLookup(analytics, explorerService),
      new SqlConsole(this.database, this.pgDexDatabase, this.pgDatabase, {
        dexMonitorDb,
        explorerMonitorDb,
        redact: (text) => monitorUrlScrubbers.reduce((out, scrub) => scrub(out), text),
      }),
      explorerPruneControl,
      opsNotifyControl,
    );

    // Fills in total supply for tokens indexed before supply tracking existed
    // (needed for market cap / FDV). Runs in the background on startup.
    const supplyBackfiller = new SupplyBackfiller(
      this.repositories.tokens,
      contracts,
      this.client,
      this.repositories.meta,
      this.logger,
      backfillTracker,
    );
    // Fills fee_tier for pools indexed before the tier was recorded. Without it the
    // column only ever fills for NEW pools, because PairService.ensure returns early
    // for a pair that already exists.
    const feeTierBackfiller = new FeeTierBackfiller(
      this.repositories.pairs,
      contracts,
      this.client,
      this.repositories.meta,
      this.logger,
      backfillTracker,
    );
    const logoBackfiller = new LogoBackfiller(
      this.repositories.tokens,
      contracts,
      dexscreenerLogos,
      this.client,
      this.repositories.meta,
      this.logger,
      backfillTracker,
    );
    // Heals tokens persisted with FALLBACK metadata (decimals 18 / address-
    // derived names) while transient RPC failures were being cached as
    // permanent facts. Low cadence; contracts that genuinely revert are
    // remembered and skipped, so steady-state RPC cost trends to zero.
    const tokenMetadataRefresher = new TokenMetadataRefresher(
      this.repositories.tokens,
      tokenMetadata,
      this.client,
      this.repositories.meta,
      this.logger,
    );
    // The only path that reaches tokens outside the two healers' newest-row
    // windows; operator opt-in because it re-reads decimals() for every
    // decimals-18 row.
    const tokenMetadataSweep = config.tokenMetadataSweep
      ? new TokenMetadataSweep(
          this.repositories.tokens,
          contracts,
          this.client,
          this.repositories.meta,
          this.logger,
        )
      : undefined;
    // Background write loop — indexer-side only (the API just reads logos).
    // No live-lag gate anymore: the sweep talks to DexScreener, not our RPC
    // (see LogoEnrichmentService's 2026-08-21 rework note).
    if (runIndexer) {
      logoEnrichment.startBackgroundBackfill();
    }

    // Keeps Uniswap V3 pools' TVL + spot price fresh (V3 has no Sync event, so
    // reserves cannot be derived from logs alone).
    const v3Refresher = new V3StateRefresher(
      this.repositories.pairs,
      contracts,
      config.dex.v3RefreshIntervalMs,
      config.dex.v3RefreshMaxPools,
      this.client,
      this.repositories.meta,
      this.logger,
      config.dex.wrappedNative,
    );

    // Bounds swap-table growth on this sub-second-block chain while retaining
    // enough history for rolling stats (24h volume, etc.).
    const swapPruner = new SwapPruner(
      this.repositories.swaps,
      config.indexer.swapRetentionHours,
      this.repositories.meta,
      this.logger,
    );
    const candlePruner = new CandlePruner(
      this.repositories.candles,
      config.indexer.candleFineRetentionDays,
      this.logger,
    );
    const candleBackfiller = new CandleBackfiller(
      this.repositories.swaps,
      this.repositories.candles,
      this.repositories.meta,
      this.logger,
      backfillTracker,
      this.client,
      config.indexer.pollIntervalMs,
    );
    const pairHourlyBackfiller = new PairHourlyBackfiller(
      this.repositories.swaps,
      this.repositories.pairHourly,
      this.repositories.meta,
      this.logger,
      backfillTracker,
    );
    const traderBackfiller = new TraderBackfiller(
      this.repositories.swaps,
      this.repositories.traderStats,
      this.repositories.pairs,
      this.repositories.meta,
      config.dex.wrappedNative,
      this.logger,
      backfillTracker,
    );
    const swapArchiveBackfiller = new SwapArchiveBackfiller(
      this.client,
      decoder,
      this.repositories.swaps,
      this.repositories.swapArchive,
      this.repositories.traderStats,
      this.repositories.pairs,
      this.repositories.meta,
      config.dex.wrappedNative,
      config.indexer.backfillBlocks,
      config.indexer.timestampConcurrency,
      this.logger,
      backfillTracker,
    );
    const pairHourlyPruner = new PairHourlyPruner(
      this.repositories.pairHourly,
      config.indexer.hourlyStatsRetentionDays,
      this.logger,
    );
    const tokenListingService = new TokenListingService(this.repositories, priceService, config.dex);
    const tokenListingRefresher = new TokenListingRefresher(
      tokenListingService,
      config.indexer.tokenListingRefreshMs,
      this.logger,
      backfillTracker,
      this.repositories.meta,
    );

    // What this process actually starts depends on its role. In "all" the API +
    // monitor start *before* the live poller because catch-up indexing is
    // sync-SQLite heavy and would otherwise starve Express; when split, the API
    // runs in its own process so that ordering no longer matters.
    // The system probe starts first so CPU/event-loop sampling is warm.
    // Self-tracked RPC usage: every process flushes its own chain-client call
    // count to the shared meta store under its role key, so the dashboard can
    // sum usage across processes and project it against the monthly provider
    // cap. One reporter per process (keyed by role) → no double counting.
    const rpcUsageReporter = new RpcUsageReporter(config.role, metrics, explorerRepos.meta, this.logger);
    // Failover breaker state rides the same per-role meta channel, so the
    // dashboard (indexer process) raises "RPC FALLBACK MODE" no matter which
    // role's breaker tripped. Absent entirely when no fallback is configured.
    const failoverClient = this.failoverClient;
    this.failoverReporter = failoverClient
      ? new RpcFailoverReporter(config.role, () => failoverClient.getStatus(), explorerRepos.meta, this.logger)
      : undefined;

    const apiStartables: ILifecycle[] = runApi ? [this.apiServer] : [];
    const indexerStartables: ILifecycle[] = runIndexer
      ? [
          this.systemProbe,
          this.peakTracker,
          // Logs the pairs-by-token cache counters once a minute (silent on SQLite).
          new PairCacheReporter(this.repositories.pairs, this.logger),
          // Logs the trusted factory set and DEX_POOL_PROVENANCE once, then the
          // provenance counts by reason and factory at most every 10 minutes.
          new PoolProvenanceReporter(pairService, this.logger),
          ...this.featureIndexers,
          this.monitoringServer,
          this.metricsHistory,
          this.opsNotifier,
          this.poller,
          gapReplayer,
          supplyBackfiller,
          feeTierBackfiller,
          logoBackfiller,
          tokenMetadataRefresher,
          ...(tokenMetadataSweep ? [tokenMetadataSweep] : []),
          v3Refresher,
          swapPruner,
          candlePruner,
          candleBackfiller,
          pairHourlyPruner,
          pairHourlyBackfiller,
          traderBackfiller,
          swapArchiveBackfiller,
          tokenListingRefresher,
          treasuryTracker,
          ...(launchBackfiller ? [launchBackfiller] : []),
          ...(v4InitBackfiller ? [v4InitBackfiller] : []),
          ...(v4InitPrepass ? [v4InitPrepass] : []),
          ...(v4SwapReconciler ? [v4SwapReconciler] : []),
          ...(poolsTradeBackfiller ? [poolsTradeBackfiller] : []),
          new TraderLeaderboardJob(
            this.repositories.traderPnl,
            {
              refreshMs: Math.max(60_000, config.traderBoard.refreshMs),
              minTrades: config.traderBoard.minTrades,
              minVolumeUsd: config.traderBoard.minVolumeUsd,
            },
            this.logger,
            // Live-lag gate + the history-seed watermark check.
            this.client,
            this.repositories.meta,
          ),
          // Deployer safety score raw material — per-launch outcomes.
          new LaunchOutcomeJob(this.repositories, this.logger, this.client, this.repositories.meta),
          // Launch-card images, two sources: GeckoTerminal for what it
          // indexes (LaunchLogoJob), and the authoritative one — the IPFS
          // metadata pads embed in the launch tx calldata (LaunchImageJob).
          new LaunchLogoJob(this.repositories, this.client, this.logger),
          new LaunchImageJob(this.repositories, this.client, this.logger, this.repositories.meta),
        ]
      : [];
    // Derives ALL historical ERC-721 ownership from the logs already stored by
    // the core indexer (no RPC), then stops — the live path keeps it current.
    // Runs only where the explorer ingestion runs, behind the NFT kill switch.
    const nftBackfiller =
      config.explorer.coreIndexerEnabled && config.explorer.nftEnabled
        ? new NftBackfiller(
            explorerRepos,
            this.client,
            {
              enabled: true,
              chunkBlocks: 2_000,
              pauseMs: 200,
              // Same operating window the receipt enricher uses: while live
              // catch-up is beyond it, the walk yields.
              maxLagBlocks: config.explorer.receiptBackfillMaxLagBlocks,
              gateSleepMs: 5_000,
            },
            this.logger,
          )
        : undefined;

    // NFT market Stage A (EXPLORER_NFT_MARKET_ENABLED, default off): the sales
    // normalizer tails stored logs/transfers (zero RPC — self-paced with batch
    // sleeps, deliberately NOT the live-lag RPC yield gate; 2026-08-21 lesson)
    // and the stats job rolls up nft_collection_stats event-driven (exactly the
    // collections whose figures moved, plus a small stalest-first rotation).
    // Both ride the explorer role behind the same gating as the NFT backfiller.
    const nftMarketOn =
      config.explorer.coreIndexerEnabled &&
      config.explorer.nftEnabled &&
      config.explorer.nftMarketEnabled;
    const nftSaleNormalizer = nftMarketOn
      ? new NftSaleNormalizer(
          explorerRepos,
          // A stablecoin-priced sale is valued at the native/USD rate in force
          // at its block, read from the live reference pool's own stored
          // trades: the rate source V4SwapReconciler refills swaps with. The
          // normalizer gets no token pricer, so the route walk is unreachable.
          new HistoricalNativeUsd({
            referencePool: (atTs) => priceService.nativeUsdReferencePool(atTs),
            swaps: this.repositories.swaps,
          }),
          this.repositories.tokens,
          {
            enabled: true,
            chunkBlocks: 3_000,
            pauseMs: 250,
            idleMs: 5_000,
            wrappedNative: config.dex.wrappedNative,
            stablecoins: config.dex.stablecoins,
          },
          this.logger,
          // Those trades are the DEX's: a stablecoin sale waits for its block
          // to pass the DEX live watermark before it is valued.
          { dexWatermark: () => this.repositories.meta.getNumber(META_DEX_LAST_BLOCK) },
        )
      : undefined;
    const nftStatsJob = nftMarketOn
      ? new NftStatsJob(
          explorerRepos,
          this.repositories.tokens,
          this.client,
          {
            enabled: true,
            tickMs: 60_000,
            // Whole-tape reads (distinct contracts + coverage counters).
            catalogRefreshMs: 12 * 60 * 60_000,
            metaBatch: 5,
            washSaleCap: 5_000,
            // ~14k full refreshes/day: the ~22.5k-contract catalog about every
            // 38h, stalest first. Measured 2026-10-02, the event-driven side
            // is smaller: ≤3.6k entry and ≤14.4k one-window edge recomputes
            // plus ≤2.4k mint-only refreshes a day (~1.3 row versions/s all in).
            coldBatch: 10,
            holderRefreshMs: 15 * 60_000,
            tickBudgetMs: 40_000,
          },
          this.logger,
          {
            // The explorer's own catch-up wins the disk: the deferrable half
            // (catalog + cold rotation) yields on the cross-pipeline
            // thresholds, wide enough that routine trailing never pauses it.
            lagGate: {
              probe: async () => {
                const last = await explorerRepos.meta.getNumber(META_EXPLORER_LAST_BLOCK);
                if (last === undefined) return null;
                return Math.max(0, (await this.client.getBlockNumber()) - last);
              },
              yieldAboveBlocks: EXPLORER_LAG_YIELD_BLOCKS,
              resumeAtBlocks: EXPLORER_LAG_RESUME_BLOCKS,
            },
          },
        )
      : undefined;

    // NFT images (tier 1 of the images plan): metadata JSON → sanitized image
    // URLs, gated by the same nftMarket switch. A network-bound trickle.
    // OpenSea rides along as the last-resort source (off without an API key).
    const nftImageJob = nftMarketOn
      ? new NftImageJob(
          explorerRepos,
          this.client,
          this.logger,
          new OpenSeaImageService(config.openseaApiKey, config.openseaChainSlug, this.logger),
        )
      : undefined;

    // Nest Alerts evaluator — runs in the explorer role (it owns most source
    // tables and adds zero RPC — spec §2). Storage is Postgres-only by design:
    // the rules/inbox tables ride schema-alerts.sql on the explorer store, so
    // without EXPLORER_DB_BACKEND=postgres the subsystem stays off. Watermarks
    // live in the Postgres explorer meta; the DEX live watermark is read from
    // the DEX meta store (read-only).
    let alertsEvaluator: AlertsEvaluator | undefined;
    let alertsPruner: AlertNotificationPruner | undefined;
    let alertsOutboxWorker: AlertOutboxWorker | undefined;
    if (runExplorer && alertsRepos) {
      // Telegram/Discord: enqueue-only channels plus the outbox worker, both
      // absent unless a channel's flag is on and this role holds its config.
      const externalDelivery = buildExternalDelivery({
        config: config.alerts,
        role: config.role,
        repos: alertsRepos,
        client: this.client,
        dexMeta: this.repositories.meta,
        logger: this.logger,
      });
      alertsOutboxWorker = externalDelivery.worker;
      const alertsDispatcher = new ChannelDispatcher(
        [
          new InboxChannel(),
          new EmailChannel(config.alerts, this.logger),
          new SmsChannel(config.alerts, this.logger),
          ...externalDelivery.channels,
        ],
        this.logger,
        externalDelivery.dispatch,
      );
      alertsEvaluator = new AlertsEvaluator(
        alertsRepos,
        this.repositories.swaps,
        this.repositories.pairs,
        this.repositories.launches,
        this.repositories.tokens,
        this.repositories.launchOutcomes,
        this.repositories.tokenListings,
        this.repositories.meta,
        explorerRepos.tokenTransfers,
        explorerRepos.nativeTransfers,
        // NFT event + floor conditions read the market repo (2026-08-27).
        explorerRepos.nftMarket,
        explorerRepos.meta,
        alertsDispatcher,
        config,
        this.logger,
      );
      // Retention beside the evaluator (same gating): inbox age + per-owner
      // caps and the dedup-table age cap, in chunked deletes (spec §3).
      alertsPruner = new AlertNotificationPruner(
        alertsRepos.notifications,
        config.alerts.retentionDays,
        config.alerts.retentionPerOwner,
        this.logger,
        {
          linkCodes: alertsRepos.linkCodes,
          outbox: alertsRepos.outbox,
          liveTailBehind: externalDelivery.liveTailBehind,
        },
      );
    }

    // Bounds explorer-table growth (logs / transfers / transactions — the four
    // tables nothing else prunes) once EXPLORER_RETENTION_DAYS > 0. Runs in the
    // explorer role because that process owns the explorer store's writes;
    // default-off, so the wiring is inert until a window is set.
    const explorerPruner = runExplorer
      ? new ExplorerPruner(
          explorerRepos,
          this.client,
          config.explorer.retentionDays,
          config.explorer.txRetentionMultiplier,
          config.explorer.pruneBatchRows,
          config.explorer.pruneIntervalMs,
          this.logger,
        )
      : undefined;

    // Explorer Plan A partition manager (design §5): Postgres, explorer role.
    // Dormant while the four history tables are plain; once one is
    // partitioned it creates leaves ahead and retires them past retention.
    // Boot create-ahead runs in initExplorerStore, before any startable.
    this.partitionManager =
      runExplorer && explorerRepos.partitions
        ? new ExplorerPartitionManager({
            repos: explorerRepos,
            client: this.client,
            config: {
              enabled: config.explorer.partitionManager.enabled,
              ahead: config.explorer.partitionManager.ahead,
              tickMs: config.explorer.partitionManager.tickMs,
              retireWindowUtc: config.explorer.partitionManager.retireWindowUtc,
              consumerHoldHours: config.explorer.partitionManager.consumerHoldHours,
              retentionDays: config.explorer.retentionDays,
              txRetentionMultiplier: config.explorer.txRetentionMultiplier,
              partitionBlocksOverride: config.explorer.partitionManager.testBlocks,
            },
            logger: this.logger,
            dexLiveTailBehind: () => isDexLiveTailBehind(this.client, this.repositories.meta),
            prunerFloorStatus: () => explorerPruner?.floorStatus() ?? null,
          })
        : undefined;

    // Full-block explorer ingestion — its own process (or part of "all") so it
    // can track the sub-second block head without competing with the DEX poller.
    const explorerStartables: ILifecycle[] = runExplorer
      ? [
          ...(this.partitionManager ? [this.partitionManager] : []),
          ...(this.coreIndexer ? [this.coreIndexer] : []),
          ...(this.relationshipAggregator ? [this.relationshipAggregator] : []),
          ...(this.receiptEnricher ? [this.receiptEnricher] : []),
          ...(this.explorerGapHealer ? [this.explorerGapHealer] : []),
          ...(this.addressBackfiller && this.coreIndexer ? [this.addressBackfiller] : []),
          ...(nftBackfiller ? [nftBackfiller] : []),
          ...(nftSaleNormalizer ? [nftSaleNormalizer] : []),
          ...(nftStatsJob ? [nftStatsJob] : []),
          ...(nftImageJob ? [nftImageJob] : []),
          ...(alertsEvaluator ? [alertsEvaluator] : []),
          ...(alertsOutboxWorker ? [alertsOutboxWorker] : []),
          ...(alertsPruner ? [alertsPruner] : []),
          ...(explorerPruner ? [explorerPruner] : []),
        ]
      : [];
    // The forward consumers of the explorer history tables (the partition manager's
    // CONSUMER_WATERMARKS): start() leaves them to this gate while a Plan A copy-back
    // has swapped a table back without copying its suffix yet (review book-9).
    this.copybackGate = runExplorer
      ? new CopybackConsumerGate({
          meta: explorerRepos.meta,
          logger: this.logger,
          consumers: [
            ...(this.relationshipAggregator ? [this.relationshipAggregator] : []),
            ...(nftSaleNormalizer ? [nftSaleNormalizer] : []),
            ...(alertsEvaluator ? [alertsEvaluator] : []),
          ],
        })
      : undefined;

    // Start the API before indexers in single-process mode (see note above).
    // The RPC usage reporter runs in every role so all processes' calls count.
    // Reporters FIRST: they are trivial to start, and the failover reporter in
    // particular must be flushing before the heavy explorer startables run —
    // the 2026-08-12 cutover restart had the explorer role invisible on the
    // dashboard for ~5 minutes because its reporter was queued behind a
    // schema apply that was crawling under boot-time DB contention.
    // The roster reporter reads this very array through a thunk at flush time,
    // so listing it first still reports the complete final roster.
    const rosterReporter = new RoleRosterReporter(
      config.role,
      config.monitor.boxLabel,
      () => this.startables,
      explorerRepos.meta,
      this.logger,
    );
    this.startables = [
      rosterReporter,
      rpcUsageReporter,
      ...(this.failoverReporter ? [this.failoverReporter] : []),
      ...apiStartables,
      ...indexerStartables,
      ...explorerStartables,
    ];
  }

  public async start(): Promise<void> {
    this.logger.info("Starting Nest backend", { role: this.config.role, port: this.config.port });
    // Effective config, once, at boot: the values that decide ingest behavior
    // and RPC spend. A mangled .env (or a default nobody realised changed) is
    // otherwise invisible until the symptoms show up hours later on a chart.
    // Deliberately no secrets and no URLs — this line lands in shipped logs.
    this.logger.info("Effective config", {
      role: this.config.role,
      rpcMaxRps: this.config.indexer.rpcMaxRps,
      rpcMaxConcurrency: this.config.indexer.rpcMaxConcurrency,
      rpcMaxBurst: this.config.indexer.rpcMaxBurst,
      rpcRequestTimeoutMs: this.config.indexer.rpcRequestTimeoutMs,
      logChunkSize: this.config.indexer.logChunkSize,
      confirmations: this.config.indexer.confirmations,
      backfillBlocks: this.config.indexer.backfillBlocks,
      swapRetentionHours: this.config.indexer.swapRetentionHours,
      candleRetentionDays: this.config.indexer.candleRetentionDays,
      explorerRetentionDays: this.config.explorer.retentionDays,
      explorerTxRetentionMultiplier: this.config.explorer.txRetentionMultiplier,
      dexDbBackend: this.config.dexDbBackend,
      explorerDbBackend: this.config.explorer.dbBackend,
      // Switch + format of the env leg only; the destination URL is a secret.
      // What actually pages is the "Ops notify config" line logged before startables.
      opsNotifyEnv: this.config.opsNotify.enabled ? (this.config.opsNotify.format ?? "unconfigured") : "off",
    });

    // Sanity-check the chain connection (non-fatal).
    try {
      const net = await this.client.getNetwork();
      this.logger.info("Connected to chain", { chainId: net.chainId, name: net.name });
      if (this.config.chainId !== undefined && net.chainId !== this.config.chainId) {
        this.logger.warn("Chain id mismatch", {
          expected: this.config.chainId,
          actual: net.chainId,
        });
      }
    } catch (err) {
      this.logger.error("Could not reach RPC on startup (will keep retrying)", {
        error: err instanceof Error ? err.message : String(err),
      });
    }

    // Bring the DEX Postgres store online (connectivity + schema apply) before any
    // repository read/write. No-op on the SQLite default.
    if (this.pgDexDatabase) {
      await this.pgDexDatabase.init();
      // One-time durability-inversion fix: seed dex_meta from the SQLite meta
      // table BEFORE any startable can read or write a watermark. Indexer role
      // only — it owns the schema and is the only writer of these keys; the
      // launcher staggers explorer/api after it, so they read a seeded table.
      // Idempotent (marker key dex_meta:migrated); SQLite is read-only here —
      // rollback is flipping DEX_META_BACKEND in PgDexRepositories.ts.
      const runIndexer = this.config.role === "all" || this.config.role === "indexer";
      if (runIndexer) {
        await migrateDexMetaToPg(this.pgDexDatabase, this.database, this.logger);
      }
    }

    // Bring the explorer datastore online (Postgres connectivity + schema apply,
    // plus the one-time token_balances seed) before any explorer component starts.
    await this.initExplorerStore();

    if (this.config.role === "all" || this.config.role === "indexer") {
      await this.resolveOpsNotifyConfigAtBoot();
    }

    // Before any tail polls: the fallback's same-chain check and one head
    // comparison, bounded to 5s together, so a process restarted while the
    // node lags begins on the fallback instead of re-parking every tail behind
    // the stuck node (2026-09-30 22:44Z). No-op without RPC_FALLBACK_URL.
    await this.failoverClient?.start();

    await this.copybackGate?.prepare();
    for (const startable of this.startables) {
      if (this.copybackGate?.holds(startable)) continue; // the gate starts it once the copy-back's suffix is copied
      await startable.start();
    }

    this.registerSignalHandlers();
    const runApi = this.config.role === "all" || this.config.role === "api";
    const runIndexer = this.config.role === "all" || this.config.role === "indexer";
    this.logger.info("Nest backend running", {
      role: this.config.role,
      api: runApi ? `http://localhost:${this.config.port}/api` : `disabled (${this.config.role} role)`,
      dashboard:
        runIndexer && this.config.monitor.enabled
          ? `http://${this.config.monitor.host}:${this.config.monitor.port}`
          : "disabled",
    });
  }

  /**
   * The dashboard-saved ops-notify record, read once before the notifier
   * starts so its restored state is matched against the right destination.
   * Bounded: a starved pool leaves env in force and the notifier's first pass
   * re-reads the record. The log line carries names and switches only.
   */
  private async resolveOpsNotifyConfigAtBoot(): Promise<void> {
    const read = await this.opsNotifyStore.boot();
    const { source, recordState, keyStatus, masked } = this.opsNotifyStore.current;
    this.logger.info("Ops notify config", {
      source,
      read,
      recordState,
      keyStatus,
      enabled: masked.enabled,
      discord: masked.channels.discord.enabled,
      telegram: masked.channels.telegram.enabled,
      webhook: masked.webhook?.format ?? null,
    });
  }

  /**
   * Stop every component, wait (bounded) for the work they already started,
   * and only then close the pools. Idempotent: a second call, or a second
   * signal, waits on the same shutdown.
   */
  public stop(): Promise<void> {
    this.stopping ??= this.shutdown();
    return this.stopping;
  }

  /**
   * This used to stop each startable and close the pools right after, and
   * most stop() methods only cleared their timers, so a tick or loop
   * iteration already running carried on into the closed pools: every
   * restart logged "Cannot use a pool after calling end on the pool" at ERROR
   * from the exiting process ([nft-stats], [explorer-gap-heal], [nft-sales],
   * and the DEX indexer's dispatcher and live poller; 2026-10-07 22:30Z). Now
   * every stop() resolves once its in-flight work is done (BackgroundWork),
   * and runShutdown closes the pools after them, within pm2's kill_timeout.
   * The feature indexers are the sinks: their stop() flushes buffered rows,
   * so they stop after the producers that feed them have finished, and not
   * at all when a component overran the budget (what they hold replays).
   */
  private async shutdown(): Promise<void> {
    this.shuttingDown = true;
    this.logger.info("Shutting down", { drainBudgetMs: SHUTDOWN_DRAIN_MS });
    // First, synchronously: the Plan A copy-back gate stops polling, so it never
    // starts a held forward consumer while the drain below is stopping them.
    this.copybackGate?.stop();
    const pools = [this.pgDatabase, this.pgDexDatabase, ...this.monitorSqlDatabases].filter(
      (pool): pool is PgDatabase => pool !== undefined,
    );
    const result = await runShutdown(
      planShutdown(this.startables, this.featureIndexers, {
        components: [{ name: "LogoEnrichmentService", stop: () => this.logoEnrichment.stopBackgroundBackfill() }],
        // Synthesis tasks fired by pairs the producers discovered; they write
        // launches rows, and a replay never fires them again for a known pair.
        detached: [{ name: "LaunchSynthesizer", stop: () => this.launchSynthesizer.whenIdle() }],
        close: [
          // Not a startable (it starts before them and its stop is synchronous):
          // its probes served the drain, and nothing needs them any more.
          { name: "FailoverChainClient", stop: () => this.failoverClient?.stop() },
          ...pools.map((pool): ShutdownStep => ({ name: "PgDatabase", stop: () => pool.close() })),
        ],
      }),
      this.logger,
    );
    this.database.close();
    this.logger.info("Shutdown complete", {
      ms: result.elapsedMs,
      unfinished: result.unfinished.length,
      unclosed: result.unclosed.length,
    });
  }

  /**
   * Prepare the explorer datastore. On Postgres this checks connectivity and (for
   * writer roles) applies the explorer schema. On both backends it performs the
   * one-time token_balances seed so top-holder reads are indexed lookups. The
   * backfill is a no-op on a fresh Postgres cutover (nothing to seed yet) — the
   * indexer cold-starts from head and incremental maintenance keeps it current.
   * Then, before any explorer component starts, it seeds the frozen ERC-20
   * delta floor the balance path keys on (indexers/core/deltaFloor.ts).
   */
  private async initExplorerStore(): Promise<void> {
    if (this.pgDatabase) {
      await this.pgDatabase.init();
    }
    // Leaves ahead of the head before any writer starts (design §5.1): on a
    // fresh store this creates the first ones. Bounded, never fatal; dormant
    // (catalog reads only) while the history tables are plain.
    await this.partitionManager?.ensureAheadAtBoot();

    const runExplorer = this.config.role === "all" || this.config.role === "explorer";
    // Key is VERSIONED: the pre-NUMERIC seed accumulated raw uint256 amounts in
    // DOUBLE PRECISION, so every stored balance carries rounding drift (live
    // wallets showed ULP-scale phantom dust, and negative drift hid real
    // holdings behind `balance > 0`). Bumping the key re-seeds once, exactly,
    // from the untouched token_transfers amounts.
    const TOKEN_BALANCES_BACKFILLED = "explorer:token_balances_backfilled_numeric_v2";
    if (
      runExplorer &&
      this.config.explorer.coreIndexerEnabled &&
      !(await this.explorerRepos.meta.get(TOKEN_BALANCES_BACKFILLED)) &&
      (await this.balanceReseedPermitted(TOKEN_BALANCES_BACKFILLED))
    ) {
      // Non-fatal: a transient lock (e.g. a dev tsx-watch restart that briefly
      // overlaps two processes) must not crash startup. Leave the flag unset so it
      // retries on the next clean start; incremental maintenance keeps new
      // transfers correct in the meantime.
      try {
        const t0 = Date.now();
        // Announce BEFORE the await. This seed blocks the core indexer for its
        // whole duration — the explorer's watermark simply stops moving, which
        // is indistinguishable from a hang unless something says otherwise.
        // (It cost a live debugging session: a frozen watermark, an idle
        // Postgres and no log line between "Postgres ready" and silence.)
        //
        // Deliberately still blocking rather than backgrounded: the seed does
        // DELETE-then-INSERT over the whole table, and the core indexer's
        // incremental balance upserts write to that same table. Letting them
        // run concurrently would race the authoritative seed against deltas
        // derived from it — reintroducing exactly the drift the NUMERIC column
        // was changed to eliminate. It is one-time and meta-gated, so paying it
        // once at startup is the cheap, correct trade.
        this.logger.info("Seeding token_balances — explorer indexing is paused until this completes", {
          key: TOKEN_BALANCES_BACKFILLED,
        });
        const rows = await this.explorerRepos.tokenTransfers.backfillBalances();
        await this.explorerRepos.meta.set(TOKEN_BALANCES_BACKFILLED, "1");
        this.logger.info("Backfilled token_balances", { rows, ms: Date.now() - t0 });
      } catch (err) {
        this.logger.warn("token_balances backfill deferred", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (runExplorer && this.config.explorer.coreIndexerEnabled) {
      // After the reseed decision, so a fresh store's first seed is not refused
      // by a floor stored a moment earlier; before any startable, so no window
      // commits without it. Non-fatal: CoreIndexer seeds the floor from the
      // same rule inside its first window transaction if this does not land
      // (and, when the rule refuses, commits no window with new transfers).
      try {
        const floor = await ensureDeltaFloor(this.explorerRepos);
        if (floor.seeded) {
          this.logger.info(`ERC-20 delta floor seeded D=${floor.block}`, { ...floor.inputs });
        } else {
          this.logger.info(`ERC-20 delta floor in force D=${floor.block}`);
        }
      } catch (err) {
        this.logger.error("ERC-20 delta floor not seeded at boot; windows with new transfers retry the seed", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (runExplorer) {
      // Retention floors under a longer window than they were computed for
      // are lowered before any writer reads them (Explorer Plan A amendment
      // A5); this role is their only writer. Never held, not even after a
      // long downtime or during a node stall. Non-fatal: should it fail,
      // writers keep the old floors until the pruner's next publish lowers
      // them (retention on), or the next boot does (retention off).
      try {
        await reconcileRetentionFloorsAtBoot(
          this.explorerRepos,
          { days: this.config.explorer.retentionDays, txMult: this.config.explorer.txRetentionMultiplier },
          this.logger.child("explorer-pruner"),
        );
      } catch (err) {
        this.logger.error("Retention floors not reconciled at boot", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  /**
   * Whether the one-time token_balances reseed may run. It sums the SURVIVING
   * transfer rows: with retention pruning, or once deltas follow block
   * novelty, that is not the balance history, so bumping the versioned key
   * must never be able to wipe balances by itself (deltaFloor.ts,
   * balanceReseedRefusal). A refusal is logged and leaves the key unset.
   */
  private async balanceReseedPermitted(key: string): Promise<boolean> {
    const reason = balanceReseedRefusal({
      dbBackend: this.config.explorer.dbBackend,
      deltaFloorSet: (await this.explorerRepos.meta.get(META_EXPLORER_DELTA_FLOOR_BLOCK)) !== undefined,
      retentionDays: this.config.explorer.retentionDays,
      allowReseed: this.config.explorer.allowBalanceReseed,
    });
    if (reason === null) return true;
    this.logger.warn("token_balances reseed refused; balances stay as maintained", {
      key,
      reason,
      override: "EXPLORER_ALLOW_BALANCE_RESEED=1",
    });
    return false;
  }

  private registerSignalHandlers(): void {
    const shutdown = (signal: string) => {
      this.logger.info("Received signal", { signal });
      this.stop()
        .then(() => process.exit(0))
        .catch(() => process.exit(1));
    };

    process.on("SIGINT", () => shutdown("SIGINT"));
    process.on("SIGTERM", () => shutdown("SIGTERM"));
    process.on("unhandledRejection", (reason) => {
      const message = reason instanceof Error ? reason.message : String(reason);
      // Work that outlived the drain budget meeting the closed pools: a quiet stop.
      if (this.shuttingDown && isShutdownError(reason)) {
        this.logger.info("Background work stopped by shutdown", { reason: message });
        return;
      }
      this.logger.error("Unhandled promise rejection", { reason: message });
    });
    process.on("uncaughtException", (err) => {
      this.logger.error("Uncaught exception", { error: err.message });
    });
  }
}
