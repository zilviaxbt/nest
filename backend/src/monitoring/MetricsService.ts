import type { IChainClient, ILogger, IRepositories, SyncStatus } from "../interfaces";
import type { IExplorerRepositories } from "../database/repositories/explorer";
import {
  DEX_LIVE_LAG_RESUME_BLOCKS,
  DEX_LIVE_LAG_YIELD_BLOCKS,
  type DexLiveLagGateStatus,
} from "../indexer/dexLivePriority";
import type { ExplorerLagGateStatus } from "../indexer/explorerLagGate";
import {
  EXPLORER_DECODER_VERSION,
  META_EXPLORER_BACKFILL_FLOOR,
  META_EXPLORER_INGEST_BLOCKS,
  META_EXPLORER_LAST_BLOCK,
  type ExplorerIngestCounter,
} from "../indexers/core/CoreIndexer";
import {
  EXPLORER_HEAL_PAUSE_LAG_BLOCKS,
  EXPLORER_HEAL_RESUME_LAG_BLOCKS,
} from "../indexers/core/ExplorerGapHealer";
import { META_REL_BLOCK } from "../indexers/core/RelationshipAggregator";
import { META_TRADER_STATS_BACKFILLED } from "../services/TraderBackfiller";
import {
  META_SWAP_ARCHIVE_BACKFILLED,
  META_SWAP_ARCHIVE_FLOOR,
} from "../services/SwapArchiveBackfiller";
import {
  META_RECEIPT_BACKFILL_ENABLED,
  receiptDeactivateLagBlocks,
  resolveReceiptBackfillEnabled,
} from "../indexers/core/ReceiptEnricher";
import {
  META_ADDR_BACKFILL_QUEUE,
  META_ADDR_BACKFILL_RECENT,
  type AddressBackfillRecentJob,
} from "../indexers/core/AddressBackfiller";
import type { PriceService } from "../pricing";
import type { AppConfig } from "../types";
import { MAX_LIVE_CATCHUP_BLOCKS } from "../indexer/LogPoller";
import type { BackfillTracker } from "./BackfillTracker";
import {
  appendChainSample,
  deriveExplorerLedgerState,
  deriveGapLedgerState,
  deriveNodeState,
  derivePipelineState,
  deriveSourceState,
  drainRatePerMin,
  DRAIN_SLOPE_WINDOW_MS,
  execRate,
  fmtBlocks,
  fmtClock,
  fmtDuration,
  fmtPerSec,
  latestHeadRate,
  NODE_HEAD_STALE_SEC,
  PIPELINE_WORDS,
  pipelineCompat,
  replayHold,
  summarizeChain,
  tipRate,
  type ChainSample,
  type GapLedgerSummaryInput,
} from "./chainState";
import { CounterRateTracker } from "./counterRate";
import { OutcomeStallTracker } from "./ingestOutcome";
import { annotateWithWindows, knownWindowsAt } from "./knownWindows";
import { explorerLagThresholds, indexerLagThresholds } from "./lagPolicy";
import {
  EXPLORER_HEALER_KEY,
  EXPLORER_HEALER_SILENT_WARN_MS,
  EXPLORER_HEALER_STALE_MS,
  EXPLORER_PARTITION_MISS_KEY,
  EXPLORER_PARTITIONS_KEY,
  LISTINGS_LAST_REFRESH_KEY,
  LISTINGS_OK_STALE_MS,
  LISTINGS_SKIP_WARN_COUNT,
  parseExplorerHealerRecord,
  parseExplorerPartitionsRecord,
  parseListingsRefreshRecord,
  parsePartitionMiss,
  type ExplorerHealerRecord,
  type ExplorerPartitionsRecord,
  type ListingsRefreshRecord,
} from "./metaRecords";
import { buildExplorerStorage, FLOORS_HELD_ISSUE } from "./explorerStorage";
import { deriveRpcProvider, redactTermsFor, scrubText } from "./warroom";
import { TASK_DEFS } from "./BackfillTracker";
import { suggestVcpu, VCPU_ELEVATED_THRESHOLD, VCPU_MODERATE_THRESHOLD } from "./capacity";
import type { Metrics } from "./Metrics";
import type { PeakTracker } from "./PeakTracker";
import {
  RPC_USAGE_OFFSET,
  RPC_USAGE_ROLES,
  RPC_USAGE_STALE_MS,
  RPC_USAGE_STARTED_AT,
  RPC_USAGE_KEY_PREFIX,
  type RpcUsageRecord,
} from "./RpcUsageReporter";
import {
  RPC_FAILOVER_KEY_PREFIX,
  RPC_FAILOVER_STALE_MS,
  type RpcFailoverRecord,
} from "./RpcFailoverReporter";
import {
  ROLE_ROSTER_KEY_PREFIX,
  ROLE_ROSTER_STALE_MS,
  type RoleRosterRecord,
} from "./RoleRosterReporter";
import type { SwapOpsCollector } from "./SwapOpsCollector";
import { TRAFFIC_THRESHOLDS, type TrafficOpsCollector } from "./TrafficOpsCollector";
import type { TreasuryTracker } from "./TreasuryTracker";
import type { SystemProbe } from "./SystemProbe";
import type {
  Alert,
  AddressBackfillRecentJob as SnapshotAddressBackfillRecentJob,
  BackfillMetrics,
  BackfillTask,
  CapacityHints,
  ChainCatchUpMetrics,
  ChainListingsMetrics,
  ConfigSummary,
  DatabaseMetrics,
  ExplorerAddressBackfill,
  ExplorerHealerMetrics,
  ExplorerHistoryBackfill,
  ExplorerMetrics,
  ExplorerRelationshipStatus,
  GapLedgerMetrics,
  HealthStatus,
  HealthSummary,
  IndexerMetrics,
  IngestionRateSnapshot,
  MetricsSnapshot,
  NodeSyncMetrics,
  PipelineSyncMetrics,
  ReplayStatusMetrics,
  RoleRosterEntry,
  RoleRosterMetrics,
  RpcFailoverMetrics,
  RpcFailoverRoleStat,
  RpcUsageMetrics,
  RpcUsageRoleStat,
  SwapOpsMetrics,
  TrafficOpsMetrics,
} from "./types";

const META_LAST_BLOCK = "lastProcessedBlock";
const META_BACKFILL_FLOOR = "backfillFloorReached";
const META_CANDLES = "candlesBackfilledFromSwapsV2";
const META_PAIR_HOURLY = "pairHourlyBackfilledFromSwaps";
const META_LAUNCH = "launchBackfillFor";

/** How long to reuse a cached chain head before asking the RPC again (ms). */
const CHAIN_HEAD_TTL_MS = 5000;
/**
 * Head-timestamp age past which the chain head is declared STALE (critical).
 * ~10 blocks/s means even a quiet chain seals blocks every second or two;
 * five minutes of silence is never routine jitter. Generous enough that a
 * brief sequencer hiccup or RPC blip self-clears without a page.
 */
export const CHAIN_HEAD_STALE_SEC = 300;

/** "2d 3h" / "4h 12m" / "7m" — the stale-head alert's age, human-sized. */
export function formatHeadAge(sec: number): string {
  if (sec >= 86_400) return `${Math.floor(sec / 86_400)}d ${Math.floor((sec % 86_400) / 3_600)}h`;
  if (sec >= 3_600) return `${Math.floor(sec / 3_600)}h ${Math.floor((sec % 3_600) / 60)}m`;
  return `${Math.floor(sec / 60)}m`;
}
/**
 * Max wait for the *first* metrics.json after process start. Beyond this we
 * return a cheap bootstrap snapshot so Nest Ops isn't stuck on "connecting…".
 */
const SNAPSHOT_FIRST_BYTE_MS = 1_500;
/**
 * Per COUNT(*) / MIN-MAX budget. Exact table scans under write load routinely
 * take tens of seconds and have crashed local Postgres into recovery — prefer
 * last-known / zero over wedging the monitor pool.
 */
const COUNT_TIMEOUT_MS = 2_000;
/**
 * How long a completed table count may be served before re-querying. Distinct
 * from the wait budget above: the dashboard ticks every 3s, and re-issuing
 * counts at that cadence bought nothing while guaranteeing that any count
 * slower than the tick had a fresh copy stacked behind it. Row totals move
 * slowly; a minute of staleness is invisible on an ops chart.
 */
const COUNT_CACHE_MS = 60_000;
/**
 * Snapshot-staleness policy (2026-08-20 incident: a dead builder let the
 * stale-while-revalidate cache serve a frozen snapshot for 17.8 hours while
 * every dashboard read green). STALE: the age past which a served copy carries
 * a critical alert and demoted health. WEDGE: an in-flight build older than
 * this is presumed hung and abandoned so the next poll can start a fresh one —
 * without it, one unbounded await inside buildSnapshot blocks rebuilds forever.
 */
const SNAPSHOT_STALE_MS = 90_000;
const SNAPSHOT_WEDGE_MS = 120_000;

/** Minimum spacing between node probes (eth_syncing + head on the PRIMARY client). */
export const NODE_SYNC_TTL_MS = 15_000;
/** Budget for each node-probe call, and for a snapshot build's wait on the probe. */
const NODE_PROBE_BUDGET_MS = 2_000;
/** A probe still unsettled after this is abandoned so a fresh one can start. */
const NODE_PROBE_WEDGE_MS = 30_000;
/**
 * O6 (owner ruling, alerts program): fallback mode lasting longer than this is
 * CRITICAL — the hosted key and quota have become the only data path, and a
 * dying key would otherwise never page under the critical-only page policy.
 */
export const FALLBACK_CRITICAL_AFTER_MS = 15 * 60_000;
/**
 * O6: the fallback endpoint itself is "erroring" at this many failed calls per
 * minute AND this share of its calls. Owner-ruling defaults: the floor keeps a
 * lone deterministic bad call from paging (the empty-hash getTransactionInput
 * every ~2m was one, until LaunchImageJob stopped asking for empty hashes).
 */
export const FALLBACK_ERRORS_PER_MIN = 5;
export const FALLBACK_ERROR_SHARE = 0.5;
/**
 * A breaker that refused a trip within this long (its fallback had not passed
 * the same-chain check) still counts as refusing. A refused breaker re-requests
 * the trip on every failed call or lag probe while the cause lasts, so the
 * window only has to outlast a few probe intervals.
 */
export const FALLBACK_REFUSAL_ALERT_MS = 2 * 60_000;
/** Replay held inside one gate continuously for this long is starved. */
export const REPLAY_STARVED_MS = 60 * 60_000;
/**
 * The retention floors' chain-time hold stays "explained" this long after the
 * last rpc or explorer critical, not only while one stands. The partition
 * manager's record carries the pruner's hold for up to one 5-minute tick, plus
 * this service's 60 s cache, after the hold itself has cleared, so a node that
 * recovers fast would otherwise page the hold's tail as a cause of its own
 * (review dorm-1). Ten minutes covers that lag with room to spare.
 */
export const FLOORS_HELD_EXPLAINED_MS = 10 * 60_000;

/** What the chain-state block reads beyond the repositories (Application wires these). */
export interface ChainProbes {
  /**
   * The PRIMARY HttpChainClient — the node itself. Never the failover wrapper:
   * in fallback mode it would report the hosted provider's head as the node's.
   */
  nodeProbe?: IChainClient | null;
  /** GapReplayer.status — in-memory, never does I/O. */
  replayStatus?: (() => ReplayStatusMetrics | null) | null;
  /** dexLiveLagGateStatus — the process-global DEX live-lag gate. */
  dexGateStatus?: (() => DexLiveLagGateStatus) | null;
  /** The cross-pipeline ExplorerLagGate's status(). */
  explorerGateStatus?: (() => ExplorerLagGateStatus | null) | null;
}

/** The node probe's last picture (all reads of the PRIMARY client). */
interface NodeReading {
  sync: SyncStatus | false | null;
  blockNumber: number | null;
  sampledAt: number | null;
  /** Since when no call has answered; null once any call answers. */
  failingSince: number | null;
  lastGood: { head: number; at: number } | null;
  /**
   * When the tip in `sync` (or T := H with no progress object) was last
   * derived from an answer. A re-based or unanswered probe keeps the older time.
   */
  tipAt: number | null;
  /** Block timestamp (unix s) of `headTsBlock`. */
  headTs: number | null;
  headTsBlock: number | null;
  /** Scrubbed. */
  probeError: string | null;
}

/** A gap-ledger aggregate and when it was read. */
interface CachedLedger {
  summary: GapLedgerSummaryInput;
  at: number;
}

/** A cross-role meta record and when it was read; `record` null = absent or unreadable. */
interface CachedRecord<T> {
  record: T | null;
  at: number;
}

/** The partition manager's record and CoreIndexer's missing-partition stamp, read together. */
interface CachedPartitions {
  record: ExplorerPartitionsRecord | null;
  miss: { at: number; table: string | null; block: number | null } | null;
  at: number;
}

/**
 * Assembles the full {@link MetricsSnapshot} from every source: the system
 * probe (host/process), the metrics collector (RPC/API), the repositories (row
 * counts), and the chain (head block vs. how far the indexer has processed).
 */
export class MetricsService {
  private readonly logger: ILogger;
  private cachedHead: number | null = null;
  private cachedHeadAt = 0;
  /** Chain timestamp (unix s) of the cached head block — the stale-head check. */
  private cachedHeadTs: number | null = null;
  /** Coalesce overlapping dashboard polls so COUNT(*) storms can't wedge the pool. */
  private snapshotInflight: Promise<MetricsSnapshot> | null = null;
  /** When the in-flight build started — the wedge watchdog's clock. */
  private snapshotInflightStartedAt = 0;
  /** Last successful snapshot — served immediately while a rebuild is in flight. */
  private lastSnapshot: MetricsSnapshot | null = null;
  /** Cheap cold-start payload while the first full snapshot is still building. */
  private bootstrapSnapshot: MetricsSnapshot | null = null;
  /**
   * In-flight / recent COUNT(*) results. Prevents the 3s dashboard poll from
   * stacking unbounded table scans when a prior COUNT is still running after
   * we already returned a timed-out fallback.
   */
  private readonly countJobs = new Map<string, CountJob<unknown>>();
  /** Last observed explorer watermark, used to derive an ingestion rate. */
  private explorerRateState: { block: number | null; atMs: number } = { block: null, atMs: 0 };
  /**
   * Committed-blocks rate from the OUTCOME counter. Never null once the counter
   * exists (0 while warming, carries the last computed rate between windows) —
   * the dashboard's outcome tile must not fall back to the watermark-derived
   * rate just because the process booted seconds ago.
   */
  private readonly explorerIngestRate = new CounterRateTracker();
  /**
   * Ingestion-OUTCOME stall trackers (2026-08-12 incident: watermark motion is
   * not ingestion). One per pipeline; see ingestOutcome.ts for the policy.
   */
  private readonly explorerIngestStall = new OutcomeStallTracker();
  private readonly dexIngestStall = new OutcomeStallTracker();
  /** How long each pipeline's live commit counter had sat frozen at the last chain build. */
  private lastStallMs: { dex: number | null; explorer: number | null } = { dex: null, explorer: null };
  /** The node's executed head H, as a counter: frozen = unchanged (09-15 and 09-25 shapes alike). */
  private readonly nodeHeadStall = new OutcomeStallTracker();
  private lastHeadUnchangedMs: number | null = null;
  /** The last health build that carried an rpc or explorer critical (unix ms): FLOORS_HELD_EXPLAINED_MS. */
  private lastExplainingCriticalAt: number | null = null;
  private nodeReading: NodeReading = {
    sync: null,
    blockNumber: null,
    sampledAt: null,
    failingSince: null,
    lastGood: null,
    tipAt: null,
    headTs: null,
    headTsBlock: null,
    probeError: null,
  };
  /** Start time of the probe that wrote `nodeReading` — an abandoned older probe must not overwrite it. */
  private nodeReadingFrom = 0;
  private nodeProbeStartedAt = 0;
  private nodeProbeInflight: Promise<void> | null = null;
  /** (ts, H, T) ring for the execution / chain rates. */
  private chainSamples: ChainSample[] = [];
  /** (readAt, pendingBlocks) per fresh ledger aggregate, for the drain slope. */
  private dexLedgerRing: Array<readonly [number, number]> = [];
  private explorerLedgerRing: Array<readonly [number, number]> = [];
  /** The healer's counter as last read, and when it last advanced (on the record's clock). */
  private healerProgress: { total: number; updatedAt: number; movedAt: number | null; seenSince: number } | null =
    null;
  /**
   * The explorer ledger as this process has read it, on aggregate read times:
   * the newest clear read, and the first owed read after it (or the first
   * read of all, when that was already owed). The healer writes nothing while
   * nothing is owed, so its silence at a run's onset counts from here.
   */
  private explorerOwedRun: { lastAt: number | null; clearAt: number | null; owedSince: number | null } = {
    lastAt: null,
    clearAt: null,
    owedSince: null,
  };
  private readonly nodeProbe: IChainClient | null;
  private readonly replayStatus: (() => ReplayStatusMetrics | null) | null;
  private readonly dexGateStatus: (() => DexLiveLagGateStatus) | null;
  private readonly explorerGateStatus: (() => ExplorerLagGateStatus | null) | null;
  /** Endpoint-derived terms every snapshot string is scrubbed of (an RPC error can quote its URL). */
  private readonly redactTerms: string[];

  constructor(
    private readonly repositories: IRepositories,
    private readonly client: IChainClient,
    private readonly metrics: Metrics,
    private readonly probe: SystemProbe,
    private readonly price: PriceService,
    private readonly backfillTracker: BackfillTracker,
    private readonly swapOps: SwapOpsCollector,
    private readonly trafficOps: TrafficOpsCollector,
    private readonly treasury: TreasuryTracker,
    private readonly peakTracker: PeakTracker,
    private readonly config: AppConfig,
    logger: ILogger,
    /** Normalized explorer repos — null when EXPLORER_ENABLED is off. */
    private readonly explorerRepos: IExplorerRepositories | null = null,
    probes: ChainProbes = {},
  ) {
    this.logger = logger.child("metrics");
    this.nodeProbe = probes.nodeProbe ?? null;
    this.replayStatus = probes.replayStatus ?? null;
    this.dexGateStatus = probes.dexGateStatus ?? null;
    this.explorerGateStatus = probes.explorerGateStatus ?? null;
    const endpoints = [config.rpcUrl, config.rpcFallback?.url].filter(
      (u): u is string => typeof u === "string" && u !== "",
    );
    this.redactTerms = endpoints.flatMap((u) => {
      let host = "";
      try {
        host = new URL(u).host;
      } catch {
        // not a URL — the raw string and its segments still redact
      }
      return [...redactTermsFor(u), host].filter((t) => t.length >= 8);
    });
  }

  public async snapshot(): Promise<MetricsSnapshot> {
    // Wedge watchdog: a build that never settles would otherwise hold the
    // inflight guard forever and freeze the cache at its last success — the
    // exact 2026-08-20 masking. Abandon it; if the orphan ever settles, its
    // finally() sees it is no longer current and leaves the new state alone.
    if (
      this.snapshotInflight &&
      Date.now() - this.snapshotInflightStartedAt > SNAPSHOT_WEDGE_MS
    ) {
      this.logger.warn("Metrics snapshot build presumed wedged — abandoning it", {
        inflightMs: Date.now() - this.snapshotInflightStartedAt,
      });
      this.snapshotInflight = null;
    }
    if (!this.snapshotInflight) {
      this.snapshotInflightStartedAt = Date.now();
      const inflight: Promise<MetricsSnapshot> = this.buildSnapshot()
        .then((snap) => {
          this.lastSnapshot = snap;
          this.bootstrapSnapshot = null;
          return snap;
        })
        .catch((err: unknown) => {
          this.logger.warn("Failed to build metrics snapshot", {
            error: err instanceof Error ? err.message : String(err),
          });
          // Keep serving bootstrap/stale; next poll will retry.
          throw err;
        })
        .finally(() => {
          if (this.snapshotInflight === inflight) this.snapshotInflight = null;
        });
      this.snapshotInflight = inflight;
    }
    // Prefer stale-while-revalidate so the dashboard isn't stuck on "connecting…"
    // — but the served copy must confess its age (see withServeAge).
    if (this.lastSnapshot) return this.withServeAge(this.lastSnapshot);

    // Cold start: never block Nest Ops on unbounded COUNT(*) under PG write load.
    const raced = await Promise.race([
      this.snapshotInflight.then(
        (snap) => snap,
        () => null,
      ),
      sleep(SNAPSHOT_FIRST_BYTE_MS).then(() => null),
    ]);
    if (raced) return raced;
    if (!this.bootstrapSnapshot) {
      this.bootstrapSnapshot = await this.buildBootstrapSnapshot();
    }
    return this.bootstrapSnapshot;
  }

  /**
   * The last built snapshot, age-stamped exactly as {@link snapshot} would
   * serve it, WITHOUT starting a build — null until the first build lands.
   * For readers that must add no DB/RPC load of their own (OpsNotifier): the
   * dashboard and MetricsHistory already drive builds at their own cadence,
   * and a second builder on the indexer host would double the steady-state
   * metrics churn on the process that owns the live tail.
   */
  public cachedSnapshot(): MetricsSnapshot | null {
    return this.lastSnapshot ? this.withServeAge(this.lastSnapshot) : null;
  }

  /**
   * Stamp a served (cached) snapshot with its age; past the staleness budget,
   * inject a loud critical alert and demote health. Shallow copies only —
   * mutating `lastSnapshot.health.alerts` in place would stack a duplicate
   * alert on every 3s poll. Fresh copies still carry `snapshotAgeMs` so
   * clients can key liveness off DATA age instead of their own clocks.
   */
  private withServeAge(snap: MetricsSnapshot): MetricsSnapshot {
    const ageMs = Date.now() - snap.timestamp;
    if (ageMs < SNAPSHOT_STALE_MS) {
      return { ...snap, snapshotAgeMs: ageMs, stale: false };
    }
    const health: HealthSummary = {
      ...snap.health,
      status: "unhealthy",
      score: Math.min(snap.health.score, 50),
      alerts: [
        {
          level: "critical",
          component: "monitor",
          message:
            `Metrics snapshot is STALE — dashboards are showing data from ` +
            `${Math.max(1, Math.round(ageMs / 60_000))}m ago (snapshot builder dead or wedged)`,
        },
        ...snap.health.alerts,
      ],
    };
    return { ...snap, health, snapshotAgeMs: ageMs, stale: true };
  }

  /**
   * Cheap sync-heavy snapshot for the first dashboard paint. Skips table COUNT(*)
   * and other PG-heavy work; full counts arrive once {@link buildSnapshot} finishes.
   */
  private async buildBootstrapSnapshot(): Promise<MetricsSnapshot> {
    const chainHead = await withTimeout(this.chainHead(), COUNT_TIMEOUT_MS, this.cachedHead);
    const ingestion = this.metrics.ingestionSnapshot();
    const process = this.probe.processMetrics();
    const system = this.probe.systemMetrics();
    const storage = this.probe.storageMetrics(this.config.databasePath);
    const prevDb = this.lastSnapshot?.database;
    const database: DatabaseMetrics = {
      tokens: prevDb?.tokens ?? 0,
      pairs: prevDb?.pairs ?? 0,
      swaps: prevDb?.swaps ?? 0,
      launches: prevDb?.launches ?? 0,
      candles: prevDb?.candles ?? 0,
      pairHourly: prevDb?.pairHourly ?? 0,
      tokenListings: prevDb?.tokenListings ?? 0,
      traderStats: prevDb?.traderStats ?? 0,
      swapArchive: prevDb?.swapArchive ?? 0,
    };
    const indexer = await this.indexerMetrics(chainHead, ingestion.historyBlocksPerMin);
    const rpc = this.metrics.rpcSnapshot();
    const api = this.metrics.apiSnapshot();
    const ingestionMetrics = this.ingestionMetrics(
      ingestion,
      this.lastSnapshot?.ingestion.swapCoverage24hPercent ?? null,
    );
    const rpcFailover =
      this.lastSnapshot?.rpcFailover ??
      ({
        configured: this.config.rpcFallback.url !== undefined,
        fallbackActive: false,
        roles: [],
      } satisfies RpcFailoverMetrics);
    const explorerRaw = this.emptyExplorerMetrics(chainHead);
    // Cached aggregates only: the bootstrap path starts no query of its own.
    const prevGaps = this.lastSnapshot?.chain?.gaps;
    const chain = this.buildChain({
      nowMs: Date.now(),
      dexWatermark: indexer.lastProcessedBlock,
      explorer: explorerRaw,
      ingestion,
      rpcFailover,
      dexGaps: this.peekCached<CachedLedger | null>("gaps.dex") ?? ledgerFromMetrics(prevGaps?.dex),
      explorerGaps:
        this.peekCached<CachedLedger | null>("gaps.explorer") ?? ledgerFromMetrics(prevGaps?.explorer),
      healer: this.peekCached<CachedRecord<ExplorerHealerRecord> | null>("meta.healer.explorer") ?? null,
      listings: this.peekCached<CachedRecord<ListingsRefreshRecord> | null>("meta.listings") ?? null,
    });
    this.applyIndexerPipeline(indexer, chain.pipelines.dex, ingestion.liveBlocksPerMin);
    const explorer = this.applyExplorerPipeline(explorerRaw, chain.pipelines.explorer);
    const config = this.configSummary();
    const capacity = this.capacityHints(process, system, storage, database.swaps);
    const peaks = this.peakTracker.snapshot();
    const swapOps = this.swapOps.snapshot();
    const trafficOps = this.trafficOps.snapshot();
    const treasury = this.treasury.snapshot();
    const roster = this.lastSnapshot?.roster ?? { roles: [] };
    explorer.storage = this.storageFor(this.peekCached<CachedPartitions | null>("meta.partitions.explorer") ?? null, roster.roles);
    const health = this.healthSummary(indexer, ingestionMetrics, rpc, api, process, swapOps, trafficOps, rpcFailover, explorer, chain);
    health.alerts = [
      {
        level: "info",
        component: "monitor",
        message: "Metrics warming up — row counts still loading",
      },
      ...health.alerts,
    ];
    if (health.status === "healthy") health.status = "degraded";
    const backfill = await this.backfillMetrics(indexer, database, explorer, chain);
    const rpcUsage =
      this.lastSnapshot?.rpcUsage ??
      ({
        trackingSince: null,
        totalCalls: 0,
        callsPerMin: 0,
        callsPerDayProjected: 0,
        projected30dCalls: 0,
        monthlyCap: this.config.indexer.rpcMonthlyCap,
        budgetUsedPercent: null,
        budgetUsedActualPercent: null,
        aligned: false,
        roles: [],
      } satisfies RpcUsageMetrics);

    return {
      timestamp: Date.now(),
      health,
      config,
      market: { nativeUsd: this.lastSnapshot?.market.nativeUsd ?? null },
      capacity,
      peaks,
      process,
      system,
      storage,
      database,
      indexer,
      ingestion: ingestionMetrics,
      backfill,
      explorer,
      chain,
      rpc,
      rpcUsage,
      rpcFailover,
      roster,
      api,
      swapOps,
      trafficOps,
      treasury,
    };
  }

  private emptyExplorerMetrics(chainHead: number | null): ExplorerMetrics {
    const cfg = this.config.explorer;
    const prev = this.lastSnapshot?.explorer;
    return {
      enabled: cfg.enabled,
      coreIndexerEnabled: cfg.coreIndexerEnabled,
      chainId: this.config.chainId ?? null,
      chainHead,
      indexedBlock: prev?.indexedBlock ?? null,
      blocksBehind: prev?.blocksBehind ?? null,
      synced: prev?.synced ?? null,
      lastIndexedTs: prev?.lastIndexedTs ?? null,
      decoderVersion: EXPLORER_DECODER_VERSION,
      blocksPerMin: prev?.blocksPerMin ?? null,
      ingestBlocksFlushedTotal: prev?.ingestBlocksFlushedTotal ?? null,
      ingestBlocksFlushedAt: prev?.ingestBlocksFlushedAt ?? null,
      ingestBlocksPerMin: prev?.ingestBlocksPerMin ?? null,
      backfillProgressPercent: prev?.backfillProgressPercent ?? null,
      backfillBlocksRemaining: prev?.backfillBlocksRemaining ?? null,
      backfillComplete: prev?.backfillComplete ?? null,
      backfillEtaSec: prev?.backfillEtaSec ?? null,
      receiptBackfillEnabled: cfg.receiptBackfillEnabled,
      receiptsMissing: prev?.receiptsMissing ?? 0,
      receiptsEnrichedPercent: prev?.receiptsEnrichedPercent ?? null,
      dbBackend: cfg.dbBackend,
      history: prev?.history ?? {
        windowBlocks: cfg.historyBackfillBlocks,
        floor: null,
        targetFloor: null,
        complete: null,
        remaining: null,
        progressPercent: null,
      },
      relationships: prev?.relationships ?? { block: null, blocksBehind: null },
      addressBackfill: prev?.addressBackfill ?? {
        enabled: cfg.addressBackfillEnabled,
        queueLength: 0,
        recent: [],
      },
      counts: prev?.counts ?? {
        blocks: 0,
        transactions: 0,
        tokenTransfers: 0,
        nativeTransfers: 0,
        contractCreations: 0,
        relationships: 0,
      },
    };
  }

  private async buildSnapshot(): Promise<MetricsSnapshot> {
    const chainHead = await withTimeout(this.chainHead(), COUNT_TIMEOUT_MS, this.cachedHead);
    const ingestion = this.metrics.ingestionSnapshot();
    const process = this.probe.processMetrics();
    const system = this.probe.systemMetrics();
    const storage = this.probe.storageMetrics(this.config.databasePath);
    const prev = this.lastSnapshot?.database;
    // Parallelize + budget each COUNT — sequential awaits were stacking 5–15s
    // under PG write load, and unbounded scans have wedged local Postgres.
    const [
      tokens,
      pairs,
      swaps,
      launches,
      candles,
      pairHourly,
      tokenListings,
      traderStats,
      swapArchive,
    ] = await Promise.all([
      this.timedCount("dex.tokens", () => this.repositories.tokens.count(), prev?.tokens ?? 0),
      this.timedCount("dex.pairs", () => this.repositories.pairs.count(), prev?.pairs ?? 0),
      this.timedCount("dex.swaps", () => this.repositories.swaps.count(), prev?.swaps ?? 0),
      this.timedCount("dex.launches", () => this.repositories.launches.count(), prev?.launches ?? 0),
      this.timedCount("dex.candles", () => this.repositories.candles.count(), prev?.candles ?? 0),
      this.timedCount("dex.pairHourly", () => this.repositories.pairHourly.count(), prev?.pairHourly ?? 0),
      this.timedCount(
        "dex.tokenListings",
        () => this.repositories.tokenListings.count(),
        prev?.tokenListings ?? 0,
      ),
      this.timedCount(
        "dex.traderStats",
        () => this.repositories.traderStats.count(),
        prev?.traderStats ?? 0,
      ),
      this.timedCount(
        "dex.swapArchive",
        () => this.repositories.swapArchive.count(),
        prev?.swapArchive ?? 0,
      ),
    ]);
    const database = {
      tokens,
      pairs,
      swaps,
      launches,
      candles,
      pairHourly,
      tokenListings,
      traderStats,
      swapArchive,
    };
    const indexer = await this.indexerMetrics(chainHead, ingestion.historyBlocksPerMin);
    const rpc = this.metrics.rpcSnapshot();
    const api = this.metrics.apiSnapshot();
    const [
      rpcUsage,
      rpcFailover,
      roster,
      swapCoverage24hPercent,
      nativeUsd,
      explorerRaw,
      dexGaps,
      explorerGaps,
      healer,
      listings,
      partitions,
    ] = await Promise.all([
      this.rpcUsage(),
      this.rpcFailover(),
      this.roleRoster(),
      this.swapCoverage24hPercent(),
      withTimeout(this.price.getNativeUsd(), COUNT_TIMEOUT_MS, this.lastSnapshot?.market.nativeUsd ?? null),
      this.explorerMetrics(chainHead),
      this.dexGapLedger(),
      this.explorerGapLedger(),
      this.explorerHealerRecord(),
      this.listingsRecord(),
      this.partitionsRecord(),
    ]);
    explorerRaw.storage = this.storageFor(partitions, roster.roles);
    const chain = this.buildChain({
      nowMs: Date.now(),
      dexWatermark: indexer.lastProcessedBlock,
      explorer: explorerRaw,
      ingestion,
      rpcFailover,
      dexGaps,
      explorerGaps,
      healer,
      listings,
    });
    this.applyIndexerPipeline(indexer, chain.pipelines.dex, ingestion.liveBlocksPerMin);
    const explorer = this.applyExplorerPipeline(explorerRaw, chain.pipelines.explorer);
    const ingestionMetrics = this.ingestionMetrics(ingestion, swapCoverage24hPercent);
    const market = { nativeUsd };
    const config = this.configSummary();
    const capacity = this.capacityHints(process, system, storage, database.swaps);
    const peaks = this.peakTracker.snapshot();
    const swapOps = this.swapOps.snapshot();
    const trafficOps = this.trafficOps.snapshot();
    const treasury = this.treasury.snapshot();
    const health = this.healthSummary(indexer, ingestionMetrics, rpc, api, process, swapOps, trafficOps, rpcFailover, explorer, chain);
    const backfill = await this.backfillMetrics(indexer, database, explorer, chain);

    return {
      timestamp: Date.now(),
      health,
      config,
      market,
      capacity,
      peaks,
      process,
      system,
      storage,
      database,
      indexer,
      ingestion: ingestionMetrics,
      backfill,
      explorer,
      chain,
      rpc,
      rpcUsage,
      rpcFailover,
      roster,
      api,
      swapOps,
      trafficOps,
      treasury,
    };
  }

  /**
   * COUNT(*) with a hard deadline. Coalesces duplicate keys so a slow scan is
   * only in flight once; returns the last known value (or `fallback`) when the
   * budget expires. The underlying query may still finish later and refresh the
   * cache — we just refuse to start another one on top of it.
   */
  private timedCount(key: string, fn: () => Promise<number>, fallback: number): Promise<number> {
    return this.timedCached(key, fn, fallback);
  }

  /**
   * {@link timedCount} for any value: one query in flight per key, a 60s reuse
   * window, the 2s budget, and the last known value (else `fallback`) when the
   * budget expires or the query fails.
   */
  private async timedCached<T>(key: string, fn: () => Promise<T>, fallback: T): Promise<T> {
    const existing = this.countJobs.get(key) as CountJob<T> | undefined;
    if (existing?.inflight) {
      return withTimeout(existing.inflight, COUNT_TIMEOUT_MS, existing.value ?? fallback);
    }
    if (existing && Date.now() - existing.at < COUNT_CACHE_MS) {
      return existing.value;
    }

    const seed = existing?.value ?? fallback;
    const inflight = fn()
      .then((value) => {
        this.countJobs.set(key, { at: Date.now(), value });
        return value;
      })
      .catch(() => {
        this.countJobs.set(key, { at: Date.now(), value: seed });
        return seed;
      });
    this.countJobs.set(key, { at: existing?.at ?? 0, value: seed, inflight });
    // Drop the inflight handle once settled so the next refresh can re-query.
    void inflight.finally(() => {
      const cur = this.countJobs.get(key);
      if (cur?.inflight === inflight) {
        this.countJobs.set(key, { at: cur.at, value: cur.value });
      }
    });
    return withTimeout(inflight, COUNT_TIMEOUT_MS, seed);
  }

  /** The cached value for `key` without starting a query (bootstrap path). */
  private peekCached<T>(key: string): T | undefined {
    return (this.countJobs.get(key) as CountJob<T> | undefined)?.value;
  }

  /**
   * The DEX gap ledger split at the node's executed head. Cached 60s, so
   * `blockedBlocks` lags a moving head by up to a minute (labelled approximate).
   */
  private dexGapLedger(): Promise<CachedLedger | null> {
    const prev = ledgerFromMetrics(this.lastSnapshot?.chain?.gaps.dex);
    return this.timedCached<CachedLedger | null>(
      "gaps.dex",
      async () => {
        const head = this.nodeHead();
        const s = await this.repositories.ingestGaps.summary(head ?? undefined);
        return {
          summary: {
            pendingRanges: s.pending,
            pendingBlocks: s.pendingBlocks,
            parkedRanges: s.parked,
            parkedBlocks: s.parkedBlocks,
            oldestPendingFrom: s.oldestPendingFrom,
            newestPendingTo: s.newestPendingTo,
            drainableBlocks: head !== null ? s.drainableBlocks : null,
            blockedBlocks: head !== null ? s.blockedBlocks : null,
          },
          at: Date.now(),
        };
      },
      prev,
    );
  }

  /** The explorer gap ledger (no node split — the healer replays from its own source). */
  private explorerGapLedger(): Promise<CachedLedger | null> {
    const repos = this.explorerRepos;
    if (!repos) return Promise.resolve(null);
    const prev = ledgerFromMetrics(this.lastSnapshot?.chain?.gaps.explorer);
    return this.timedCached<CachedLedger | null>(
      "gaps.explorer",
      async () => {
        const s = await repos.gaps.summary();
        return {
          summary: {
            pendingRanges: s.ranges,
            pendingBlocks: s.blocks,
            parkedRanges: 0,
            parkedBlocks: 0,
            oldestPendingFrom: s.oldestFrom,
            newestPendingTo: s.newestTo,
            drainableBlocks: null,
            blockedBlocks: null,
          },
          at: Date.now(),
        };
      },
      prev,
    );
  }

  /** The explorer gap healer's record (explorer role, box B): one PK get, cached like a count. */
  private explorerHealerRecord(): Promise<CachedRecord<ExplorerHealerRecord> | null> {
    const repos = this.explorerRepos;
    if (!repos) return Promise.resolve(null);
    return this.timedCached<CachedRecord<ExplorerHealerRecord> | null>(
      "meta.healer.explorer",
      async () => ({ record: parseExplorerHealerRecord(await repos.meta.get(EXPLORER_HEALER_KEY)), at: Date.now() }),
      null,
    );
  }

  /**
   * The explorer partition manager's status record and CoreIndexer's
   * missing-partition stamp (explorer meta, Explorer Plan A PR-3): two PK
   * gets, cached like a count. No catalog read: the manager's own session
   * measured everything in the record (amendment A2).
   */
  private partitionsRecord(): Promise<CachedPartitions | null> {
    const repos = this.explorerRepos;
    if (!repos) return Promise.resolve(null);
    return this.timedCached<CachedPartitions | null>(
      "meta.partitions.explorer",
      async () => {
        const [record, miss] = await Promise.all([
          repos.meta.get(EXPLORER_PARTITIONS_KEY),
          repos.meta.get(EXPLORER_PARTITION_MISS_KEY),
        ]);
        return { record: parseExplorerPartitionsRecord(record), miss: parsePartitionMiss(miss), at: Date.now() };
      },
      null,
    );
  }

  private storageFor(cached: CachedPartitions | null, roster: readonly RoleRosterEntry[]): ExplorerMetrics["storage"] {
    if (!cached) return null;
    return buildExplorerStorage({ record: cached.record, miss: cached.miss, roster, nowMs: Date.now() });
  }

  /** The token-listings rebuild's last outcome (dex_meta): one PK get, cached like a count. */
  private listingsRecord(): Promise<CachedRecord<ListingsRefreshRecord> | null> {
    return this.timedCached<CachedRecord<ListingsRefreshRecord> | null>(
      "meta.listings",
      async () => ({
        record: parseListingsRefreshRecord(await this.repositories.meta.get(LISTINGS_LAST_REFRESH_KEY)),
        at: Date.now(),
      }),
      null,
    );
  }

  /**
   * Nest Explorer / Nest Maps ingestion health. Row counts come from the
   * normalized explorer tables; the catch-up window is derived the same way as
   * the DEX chain-ingestion task (forward from head - backfillBlocks).
   */
  private async explorerMetrics(chainHead: number | null): Promise<ExplorerMetrics> {
    const cfg = this.config.explorer;
    const repos = this.explorerRepos;
    const prevCounts = this.lastSnapshot?.explorer.counts;
    const prevMissing = this.lastSnapshot?.explorer.receiptsMissing ?? 0;

    // Parallel + timed — sequential COUNT(*) (especially missing-receipts) was
    // hanging Nest Ops for minutes and contributing to local PG recovery storms.
    const [
      blocks,
      transactions,
      tokenTransfers,
      nativeTransfers,
      contractCreations,
      relationshipRows,
      receiptsMissingResult,
    ] = await Promise.all([
      repos
        ? this.timedCount("ex.blocks", () => repos.blocks.count(), prevCounts?.blocks ?? 0)
        : Promise.resolve(0),
      repos
        ? this.timedCount(
            "ex.transactions",
            () => repos.transactions.count(),
            prevCounts?.transactions ?? 0,
          )
        : Promise.resolve(0),
      repos
        ? this.timedCount(
            "ex.tokenTransfers",
            () => repos.tokenTransfers.count(),
            prevCounts?.tokenTransfers ?? 0,
          )
        : Promise.resolve(0),
      repos
        ? this.timedCount(
            "ex.nativeTransfers",
            () => repos.nativeTransfers.count(),
            prevCounts?.nativeTransfers ?? 0,
          )
        : Promise.resolve(0),
      repos
        ? this.timedCount(
            "ex.contractCreations",
            () => repos.contractCreations.count(),
            prevCounts?.contractCreations ?? 0,
          )
        : Promise.resolve(0),
      repos
        ? this.timedCount(
            "ex.relationships",
            () => repos.relationships.count(),
            prevCounts?.relationships ?? 0,
          )
        : Promise.resolve(0),
      repos
        ? this.timedCount(
            "ex.receiptsMissing",
            () => repos.transactions.countMissingReceipts(),
            prevMissing,
          )
        : Promise.resolve(0),
    ]);

    const counts = {
      blocks,
      transactions,
      tokenTransfers,
      nativeTransfers,
      contractCreations,
      relationships: relationshipRows,
    };

    const receiptsMissing = receiptsMissingResult;
    const receiptsEnrichedPercent =
      counts.transactions > 0
        ? Math.min(100, ((counts.transactions - receiptsMissing) / counts.transactions) * 100)
        : cfg.coreIndexerEnabled
          ? 100
          : null;

    const indexedBlock = repos
      ? ((await repos.meta.getNumber(META_EXPLORER_LAST_BLOCK)) ?? null)
      : ((await this.repositories.meta.getNumber(META_EXPLORER_LAST_BLOCK)) ?? null);
    const historyFloor = await this.readExplorerMetaNumber(META_EXPLORER_BACKFILL_FLOOR);
    const relBlock = await this.readExplorerMetaNumber(META_REL_BLOCK);
    // Reflect the live operator toggle (shared meta), falling back to the env
    // default when it has never been touched — matches the enricher's own logic.
    let receiptFlagRaw: string | undefined;
    try {
      receiptFlagRaw = repos ? await repos.meta.get(META_RECEIPT_BACKFILL_ENABLED) : undefined;
    } catch {
      receiptFlagRaw = undefined;
    }
    const receiptBackfillEnabled = resolveReceiptBackfillEnabled(
      receiptFlagRaw,
      cfg.receiptBackfillEnabled,
    );
    const lastIndexedTs = repos ? ((await repos.blocks.latest(1))[0]?.ts ?? null) : null;

    // Derive an ingestion rate from the movement of the watermark between polls.
    // MECHANISM signal only (the 2026-08-12 jump-loop kept this alive while
    // zero rows landed) — the outcome counter below is what health keys off.
    let blocksPerMin: number | null = null;
    const now = Date.now();
    const prev = this.explorerRateState;
    if (indexedBlock != null && prev.block != null && now > prev.atMs) {
      const dBlocks = indexedBlock - prev.block;
      const dMin = (now - prev.atMs) / 60000;
      // Require a ~3s+ window so bursty per-tick advancement (maxBlocksPerTick at
      // once, then idle) averages out instead of reading 0 between bursts.
      if (dMin >= 0.05 && dBlocks >= 0) blocksPerMin = dBlocks / dMin;
    }
    // Refresh the rate baseline over a ~10s span so the derived rate is smooth.
    if (indexedBlock != null && (prev.block == null || now - prev.atMs >= 10000)) {
      this.explorerRateState = { block: indexedBlock, atMs: now };
    }

    // OUTCOME counter: blocks actually committed, flushed by the explorer
    // process inside its commit transaction and read here across the process
    // boundary the same way the rpc:usage:/rpc:failover: reports are.
    let ingestBlocksFlushedTotal: number | null = null;
    let ingestBlocksFlushedAt: number | null = null;
    const rawIngest = await this.readExplorerMetaRaw(META_EXPLORER_INGEST_BLOCKS);
    if (rawIngest) {
      try {
        const rec = JSON.parse(rawIngest) as ExplorerIngestCounter;
        if (Number.isFinite(rec.total)) {
          ingestBlocksFlushedTotal = rec.total;
          ingestBlocksFlushedAt = Number.isFinite(rec.updatedAt) ? rec.updatedAt : null;
        }
      } catch {
        // malformed record — treat as absent
      }
    }
    // Number whenever the counter exists (0 while warming, last computed rate
    // between measurement windows); null ONLY when the counter is absent — so
    // the dashboard shows a dash/watermark fallback only in that genuine case.
    const ingestBlocksPerMin = this.explorerIngestRate.observe(ingestBlocksFlushedTotal, now);

    const history = this.explorerHistoryBackfill(cfg.historyBackfillBlocks, chainHead, historyFloor);
    const relationships: ExplorerRelationshipStatus = {
      block: relBlock,
      blocksBehind:
        relBlock != null && indexedBlock != null ? Math.max(0, indexedBlock - relBlock) : null,
    };
    const addressBackfill = await this.explorerAddressBackfill(cfg.addressBackfillEnabled);

    return {
      enabled: cfg.enabled,
      coreIndexerEnabled: cfg.coreIndexerEnabled,
      chainId: this.config.chainId ?? null,
      chainHead,
      indexedBlock,
      // Filled from the chain-state pipeline (applyExplorerPipeline): the
      // distance must be signed against the node, never clamped against
      // whichever head this process's breaker happens to read.
      blocksBehind: null,
      synced: null,
      lastIndexedTs,
      decoderVersion: EXPLORER_DECODER_VERSION,
      blocksPerMin,
      ingestBlocksFlushedTotal,
      ingestBlocksFlushedAt,
      ingestBlocksPerMin,
      backfillProgressPercent: null,
      backfillBlocksRemaining: null,
      backfillComplete: null,
      backfillEtaSec: null,
      receiptBackfillEnabled,
      receiptsMissing,
      receiptsEnrichedPercent,
      dbBackend: cfg.dbBackend,
      history,
      relationships,
      addressBackfill,
      counts,
    };
  }

  /** Read a numeric watermark from the explorer meta (or the local meta fallback). */
  private async readExplorerMetaNumber(key: string): Promise<number | null> {
    try {
      if (this.explorerRepos) return (await this.explorerRepos.meta.getNumber(key)) ?? null;
      return (await this.repositories.meta.getNumber(key)) ?? null;
    } catch {
      return null;
    }
  }

  /** Read a raw string from the explorer meta (or the local meta fallback). */
  private async readExplorerMetaRaw(key: string): Promise<string | undefined> {
    try {
      if (this.explorerRepos) return await this.explorerRepos.meta.get(key);
      return await this.repositories.meta.get(key);
    } catch {
      return undefined;
    }
  }

  /**
   * Bounded backward history backfill progress. The history loop walks DOWN from
   * the live window floor to `head - windowBlocks`; progress is how much of that
   * window (from the head) has been covered.
   */
  private explorerHistoryBackfill(
    windowBlocks: number,
    chainHead: number | null,
    floor: number | null,
  ): ExplorerHistoryBackfill {
    const history: ExplorerHistoryBackfill = {
      windowBlocks,
      floor,
      targetFloor: null,
      complete: null,
      remaining: null,
      progressPercent: null,
    };
    if (windowBlocks > 0 && chainHead != null) {
      const targetFloor = Math.max(0, chainHead - windowBlocks);
      history.targetFloor = targetFloor;
      if (floor != null) {
        history.complete = floor <= targetFloor;
        history.remaining = Math.max(0, floor - targetFloor);
        const span = chainHead - targetFloor;
        history.progressPercent =
          span > 0 ? Math.max(0, Math.min(100, ((chainHead - floor) / span) * 100)) : 100;
      }
    }
    return history;
  }

  /** On-demand address-backfill queue depth + recent jobs (shared explorer meta). */
  private async explorerAddressBackfill(enabled: boolean): Promise<ExplorerAddressBackfill> {
    const result: ExplorerAddressBackfill = { enabled, queueLength: 0, recent: [] };
    const repos = this.explorerRepos;
    if (!repos) return result;

    try {
      const rawQueue = await repos.meta.get(META_ADDR_BACKFILL_QUEUE);
      if (rawQueue) {
        const list = JSON.parse(rawQueue) as unknown;
        if (Array.isArray(list)) result.queueLength = list.length;
      }
    } catch {
      // best-effort — leave queueLength at 0
    }

    try {
      const rawRecent = await repos.meta.get(META_ADDR_BACKFILL_RECENT);
      if (rawRecent) {
        const list = JSON.parse(rawRecent) as AddressBackfillRecentJob[];
        if (Array.isArray(list)) {
          result.recent = list.slice(0, 10).map(
            (e): SnapshotAddressBackfillRecentJob => ({
              address: String(e.address ?? ""),
              status: String(e.status ?? "idle"),
              txsFound: e.txsFound ?? 0,
              blocksDone: e.blocksDone ?? 0,
              blocksTotal: e.blocksTotal ?? 0,
              at: e.at ?? 0,
            }),
          );
        }
      }
    } catch {
      // best-effort — leave recent empty
    }

    return result;
  }

  /** The explorer's full-block ingestion, surfaced as a chain-pipeline task. */
  private explorerBackfillTask(
    explorer: ExplorerMetrics,
    pipe: PipelineSyncMetrics | null,
  ): BackfillTask {
    const def = { ...TASK_DEFS["explorer-ingestion"], id: "explorer-ingestion" };
    const W = explorer.indexedBlock;
    if (W == null || pipe === null || pipe.state === "unknown" || pipe.state === "off") {
      return {
        ...def,
        status: "pending",
        progressPercent: null,
        current: W,
        total: null,
        detail: W == null ? "Waiting for first indexed block" : (pipe?.sentence ?? null),
        etaSec: null,
      };
    }
    const status = pipelineTaskStatus(pipe);
    return {
      ...def,
      status,
      progressPercent:
        status === "complete" ? 100 : status === "running" ? explorer.backfillProgressPercent : null,
      current: W,
      total: pipelineTaskTotal(pipe, W),
      detail: pipe.sentence,
      etaSec:
        status === "running"
          ? explorer.backfillEtaSec
          : pipe.state === "parked-above-node"
            ? pipe.resumeEtaSec
            : null,
    };
  }

  /** The receipt (gas/fee/status) backfill, surfaced as a chain-pipeline task. */
  private receiptBackfillTask(explorer: ExplorerMetrics): BackfillTask {
    const total = explorer.counts.transactions;
    const enriched = Math.max(0, total - explorer.receiptsMissing);
    const done = total > 0 && explorer.receiptsMissing === 0;
    // The enricher yields to live ingestion while the explorer is catching up
    // (mirror of its runtime lag gate), so surface that instead of implying it
    // is actively working when it is intentionally paused.
    const gate = this.config.explorer.receiptBackfillMaxLagBlocks;
    const paused =
      !done &&
      gate > 0 &&
      explorer.synced !== true &&
      explorer.blocksBehind != null &&
      explorer.blocksBehind > receiptDeactivateLagBlocks(gate);

    const status: BackfillTask["status"] =
      total === 0 ? "pending" : done ? "complete" : paused ? "pending" : "running";
    return {
      ...TASK_DEFS["explorer-receipts"],
      id: "explorer-receipts",
      status,
      progressPercent: explorer.receiptsEnrichedPercent,
      current: enriched,
      total,
      detail:
        total === 0
          ? "Waiting for transactions to index"
          : done
            ? "All transactions enriched"
            : paused
              ? `Paused while explorer catches up — ${explorer.receiptsMissing.toLocaleString()} txns pending`
              : `${explorer.receiptsMissing.toLocaleString()} txns pending gas & fee`,
      etaSec: null,
    };
  }

  private async backfillMetrics(
    indexer: IndexerMetrics,
    database: DatabaseMetrics,
    explorer: ExplorerMetrics,
    chain: ChainCatchUpMetrics,
  ): Promise<BackfillMetrics> {
    await this.seedCompletedFromMeta(database);

    const dex = chain.pipelines.dex;
    const live = dex.state === "live";
    const tailStatus = dex.state === "unknown" ? null : pipelineTaskStatus(dex);
    const chainEta =
      dex.state === "parked-above-node" ? dex.resumeEtaSec : this.chainIngestionEtaSec(indexer);
    const chainTask: BackfillTask = {
      ...TASK_DEFS["chain-ingestion"],
      id: "chain-ingestion",
      status: indexer.backfillComplete
        ? (tailStatus ?? "pending")
        : indexer.backfillProgressPercent != null || tailStatus === "running"
          ? "running"
          : "pending",
      progressPercent: indexer.backfillComplete ? (live ? 100 : null) : indexer.backfillProgressPercent,
      current: indexer.backfillFloorReached,
      total: indexer.chainHead,
      detail: indexer.backfillComplete
        ? live
          ? "History window fully indexed"
          : dex.state === "unknown"
            ? "History window fully indexed · tail state unknown"
            : `History window fully indexed · ${dex.sentence}`
        : indexer.backfillBlocksRemaining != null
          ? `${indexer.backfillBlocksRemaining.toLocaleString()} blocks remaining`
          : null,
      etaSec: chainEta,
    };

    // Explorer full-block ingestion only appears as a pipeline job when its
    // engine is enabled — otherwise there is genuinely no backfill to show.
    const extras: BackfillTask[] = [chainTask];
    if (explorer.coreIndexerEnabled) {
      extras.push(this.explorerBackfillTask(explorer, chain.pipelines.explorer));
      if (explorer.receiptBackfillEnabled) extras.push(this.receiptBackfillTask(explorer));
    }

    const tasks = this.backfillTracker.snapshot(extras).map((t) => this.chainAwareTask(t, chain));
    this.ensureDerivedTasks(tasks, database, chain);

    const activeCount = tasks.filter((t) => t.status === "running" || t.status === "pending").length;
    const allComplete = tasks.every((t) => t.status === "complete" || t.status === "skipped");
    return { tasks, allComplete, activeCount };
  }

  /** Mark tasks complete when meta or data shows they finished before this process started. */
  private async seedCompletedFromMeta(database: DatabaseMetrics): Promise<void> {
    const meta = this.repositories.meta;
    if ((await meta.get(META_CANDLES)) === "1") {
      this.backfillTracker.markComplete("candles", `${database.candles.toLocaleString()} candle rows`);
    }
    if ((await meta.get(META_PAIR_HOURLY)) === "1") {
      this.backfillTracker.markComplete(
        "pair-hourly",
        `${database.pairHourly.toLocaleString()} hourly buckets`,
      );
    }
    if ((await meta.get(META_TRADER_STATS_BACKFILLED)) === "1") {
      this.backfillTracker.markComplete(
        "trader-stats",
        `${database.traderStats.toLocaleString()} trader rows`,
      );
    }
    if ((await meta.get(META_SWAP_ARCHIVE_BACKFILLED)) === "1") {
      const floor = await meta.getNumber(META_SWAP_ARCHIVE_FLOOR);
      this.backfillTracker.markComplete(
        "swap-archive",
        `${database.swapArchive.toLocaleString()} archived swaps` +
          (floor != null ? ` · floor ${floor.toLocaleString()}` : ""),
      );
    }
    const launchKey = [...this.config.launch.factories].sort().join(",");
    if (launchKey && (await meta.get(META_LAUNCH)) === launchKey) {
      this.backfillTracker.markComplete("launches", `${database.launches} launches indexed`);
    } else if (this.config.launch.factories.length === 0) {
      this.backfillTracker.skip("launches", "Launch factory not configured");
    }
  }

  /** Add tasks that are inferred from DB state when not yet reported by a backfiller. */
  private ensureDerivedTasks(
    tasks: BackfillTask[],
    database: DatabaseMetrics,
    chain: ChainCatchUpMetrics,
  ): void {
    const byId = new Map(tasks.map((t) => [t.id, t]));

    if (!byId.has("token-listings")) {
      const def = TASK_DEFS["token-listings"];
      let status: BackfillTask["status"] = "pending";
      let detail: string | null = "Waiting for swap aggregates";
      if (database.tokenListings > 0) {
        status = "complete";
        detail = `${database.tokenListings.toLocaleString()} listings`;
      } else if (database.tokens === 0) {
        status = "skipped";
        detail = "No tokens indexed yet";
      }
      tasks.push(
        this.chainAwareTask(
          {
            id: "token-listings",
            ...def,
            status,
            progressPercent: status === "complete" ? 100 : null,
            current: null,
            total: null,
            detail,
            etaSec: null,
          },
          chain,
        ),
      );
    }

    sortBackfillTasks(tasks);
  }

  /**
   * Task copy that must follow the chain state rather than a process-local
   * picture: the listings rebuild cannot show fresh rows while the DEX tail
   * commits nothing (its held-rebuild wording comes from the refresher), and
   * the gap backlog's ETA is the ledger's, not one extrapolated since boot.
   */
  private chainAwareTask(task: BackfillTask, chain: ChainCatchUpMetrics): BackfillTask {
    if (task.id === "token-listings") {
      // A failed rebuild's line carries the raw error.
      let detail = this.scrub(task.detail);
      const dex = chain.pipelines.dex;
      if (task.status === "complete" && dex.state !== "live" && dex.state !== "unknown") {
        // Owner-ruling default copy.
        detail = `${detail ?? "Listings built"} · no new trades land while the DEX tail is ${PIPELINE_WORDS[dex.state]}`;
      }
      return detail === task.detail ? task : { ...task, detail };
    }
    if (task.id === "gap-backlog" && task.status === "running") {
      const g = chain.gaps.dex;
      const blocked =
        g.blockedBlocks !== null && g.blockedBlocks > 0
          ? ` · ${g.blockedBlocks.toLocaleString("en-US")} above node head`
          : "";
      return { ...task, detail: `${task.detail ?? ""}${blocked}`, etaSec: g.etaSec };
    }
    return task;
  }

  /** Best ETA for the chain ingestion task (history backfill takes priority over live lag). */
  private chainIngestionEtaSec(indexer: IndexerMetrics): number | null {
    if (indexer.backfillComplete === false && indexer.backfillEtaSec != null) {
      return indexer.backfillEtaSec;
    }
    if (indexer.synced === false && indexer.syncEtaSec != null) {
      return indexer.syncEtaSec;
    }
    return null;
  }

  private configSummary(): ConfigSummary {
    let rpcHost = "(unparseable RPC_URL)";
    try {
      rpcHost = new URL(this.config.rpcUrl).host;
    } catch {
      // The raw value may carry the provider key; it never reaches the dashboard.
    }
    return {
      chainId: this.config.chainId ?? null,
      rpcHost,
      apiPort: this.config.port,
      monitorPort: this.config.monitor.port,
      pollIntervalMs: this.config.indexer.pollIntervalMs,
      logChunkSize: this.config.indexer.logChunkSize,
      backfillBlocks: this.config.indexer.backfillBlocks,
      confirmations: this.config.indexer.confirmations,
      rpcMaxConcurrency: this.config.indexer.rpcMaxConcurrency,
      rpcMaxRps: this.config.indexer.rpcMaxRps,
      swapRetentionHours: this.config.indexer.swapRetentionHours,
      candleRetentionDays: this.config.indexer.candleRetentionDays,
      candleFineRetentionDays: this.config.indexer.candleFineRetentionDays,
      dexDbBackend: this.config.dexDbBackend,
      launchIndexing: this.config.launch.factories.length > 0,
      dexFactories: this.config.dex.factories.length + this.config.dex.v3Factories.length,
      indexerSkipAheadBlocks: MAX_LIVE_CATCHUP_BLOCKS,
      explorerMaxLagBlocks: this.config.explorer.maxLagBlocks,
      explorerBackfillBlocks: this.config.explorer.backfillBlocks,
    };
  }

  private capacityHints(
    process: MetricsSnapshot["process"],
    system: MetricsSnapshot["system"],
    storage: MetricsSnapshot["storage"],
    swapCount: number,
  ): CapacityHints {
    const notes: string[] = [];
    const rssGb = process.memory.rssBytes / 1024 ** 3;
    const suggestedRamGb = Math.max(2, Math.ceil(rssGb * 2.5));

    const suggestedVcpu = suggestVcpu(process.cpuPercent, system.cpuCount);
    if (process.cpuPercent > VCPU_ELEVATED_THRESHOLD) {
      notes.push("CPU is elevated — consider 4 vCPU if sustained during catch-up.");
    } else if (process.cpuPercent <= VCPU_MODERATE_THRESHOLD) {
      notes.push("Current load is light; 1–2 vCPU is sufficient at steady state.");
    }

    const bytesPerSwap = swapCount > 0 ? storage.databaseBytes / swapCount : null;
    const projected30dGb =
      bytesPerSwap !== null
        ? (bytesPerSwap * swapCount * 0.15 + storage.databaseBytes) / 1024 ** 3
        : storage.databaseBytes / 1024 ** 3 + 5;
    const suggestedDiskGb = Math.max(20, Math.ceil(projected30dGb * 1.5));

    if (bytesPerSwap !== null) {
      notes.push(
        `~${formatBytes(bytesPerSwap)} per swap indexed — disk grows with swap volume and retention.`,
      );
    }
    if (this.config.indexer.swapRetentionHours > 0) {
      notes.push(
        `Swap retention is ${this.config.indexer.swapRetentionHours}h — prunes old rows to bound DB size.`,
      );
    }

    return {
      suggestedVcpu,
      suggestedRamGb,
      suggestedDiskGb,
      bytesPerSwap,
      notes,
    };
  }

  private healthSummary(
    indexer: IndexerMetrics,
    ingestion: MetricsSnapshot["ingestion"],
    rpc: MetricsSnapshot["rpc"],
    api: MetricsSnapshot["api"],
    process: MetricsSnapshot["process"],
    swapOps: SwapOpsMetrics,
    trafficOps: TrafficOpsMetrics,
    rpcFailover: RpcFailoverMetrics,
    explorer: ExplorerMetrics,
    chainIn: ChainCatchUpMetrics | null = null,
  ): HealthSummary {
    const alerts: Alert[] = [];
    let score = 100;
    const chain = chainIn ?? null;
    const nowMs = Date.now();
    // Inside a known window an alert is ANNOTATED, never downgraded: a
    // downgrade would hide a real crash for the window's length.
    const activeWindowList = (chain?.windows ?? knownWindowsAt(nowMs)).filter((w) => w.active);
    const annotate = (message: string): string => annotateWithWindows(message, activeWindowList);

    // THE HEAD CAN LIE (2026-09-15 incident): the parent-chain RPC balance ran
    // out, the nitro node froze at its last block, and — because a frozen node
    // still answers RPC perfectly — every lag rule below read "synced, lag 40"
    // against a FIVE-DAY-OLD head. Nobody noticed until the owner saw stale
    // pages. Wall clock is the one reference that cannot freeze with the node:
    // this chain seals a block every ~1-2s, so a head timestamp minutes old
    // means the node stopped following the chain (dead parent RPC / dead feed)
    // or the chain itself halted — either way the product is serving aging
    // data and someone must look NOW. Deliberately independent of the
    // fallback RPC, which can itself be unconfigured or expired.
    if (this.cachedHeadTs !== null) {
      const headAgeSec = Math.floor(nowMs / 1000) - this.cachedHeadTs;
      if (headAgeSec > CHAIN_HEAD_STALE_SEC) {
        alerts.push({
          level: "critical",
          component: "rpc",
          message:
            this.scrub(staleHeadMessage(headAgeSec, chain?.node ?? null, nowMs, this.lastHeadUnchangedMs), 600) ??
            "",
        });
        score -= 40;
      }
    }

    // Failover keeps the product up on the secondary, so a short stint is a
    // warn. O6 (owner ruling): past 15 minutes it is CRITICAL — the hosted key
    // and quota are then the only data path, and only criticals page.
    if (rpcFailover.fallbackActive) {
      const onFallback = rpcFailover.roles.filter((r) => r.mode === "fallback" && !r.stale);
      const affected = onFallback.map((r) => r.role).join(", ");
      const longestMs = onFallback.reduce((max, r) => Math.max(max, nowMs - r.since), 0);
      if (longestMs > FALLBACK_CRITICAL_AFTER_MS) {
        alerts.push({
          level: "critical",
          component: "rpc",
          message:
            `RPC FALLBACK MODE — ${affected} serving from the secondary endpoint for ` +
            `${fmtDuration(longestMs / 1000)} (primary unhealthy longer than ` +
            `${Math.round(FALLBACK_CRITICAL_AFTER_MS / 60_000)} min; the hosted provider is now the only data path)`,
        });
      } else {
        alerts.push({
          level: "warn",
          component: "rpc",
          message: `RPC FALLBACK MODE — ${affected} serving from the secondary endpoint (primary unhealthy)`,
        });
      }
      score -= 25;
    }

    // O6: the fallback endpoint failing its own calls (dead key, exhausted
    // quota, provider outage) — the armed redundancy is gone.
    const fbErrors = rpc.fallbackErrorsPerMin ?? 0;
    const fbCalls = rpc.fallbackCallsPerMin ?? 0;
    if (fbErrors >= FALLBACK_ERRORS_PER_MIN && fbCalls > 0 && fbErrors / fbCalls >= FALLBACK_ERROR_SHARE) {
      alerts.push({
        level: "critical",
        component: "rpc",
        message:
          `FALLBACK RPC FAILING — ${formatPerMin(fbErrors)} of ${formatPerMin(fbCalls)} calls/min to the ` +
          `secondary endpoint are failing (hosted key, quota or provider outage)` +
          (rpcFailover.fallbackActive
            ? "; roles in fallback mode are losing data"
            : "; a primary outage now would have no fallback"),
      });
      score -= 20;
    }

    // A fallback that failed its same-chain check never carries traffic: one on
    // another chain is refused for good, and one whose chain id cannot be read
    // is refused whenever the breaker wants it. Either way there is no
    // failover, so it pages like the fallback failing outright.
    const refusing = rpcFailover.roles.filter(
      (r) =>
        !r.stale &&
        (r.fallbackChainCheck === "mismatch" ||
          (r.lastRefusedAt !== null && nowMs - r.lastRefusedAt <= FALLBACK_REFUSAL_ALERT_MS)),
    );
    if (refusing.length > 0) {
      const mismatched = refusing.filter((r) => r.fallbackChainCheck === "mismatch");
      const first = mismatched[0] ?? refusing[0];
      const detail =
        mismatched.length > 0
          ? `the secondary endpoint serves chain ${first.fallbackChainId ?? "?"}, not ${first.expectedChainId ?? "?"}; ` +
            `failover is disabled until RPC_FALLBACK_URL is fixed`
          : `the breaker wanted to fail over (${first.lastRefusedReason ?? "primary unhealthy"}) but the secondary ` +
            `endpoint's chain id could not be read, so it was refused`;
      alerts.push({
        level: "critical",
        component: "rpc",
        message: `RPC FALLBACK REFUSED — ${refusing.map((r) => r.role).join(", ")}: ${detail}`,
      });
      score -= 20;
    }

    // Lag rules judge vsSource, and only while the pipeline is genuinely
    // behind its source: parked / waiting-on-node / live have nothing the
    // valve could close (thresholds stay config-relative, see lagPolicy.ts).
    const dexPipe = chain?.pipelines.dex ?? null;
    const exPipe = chain?.pipelines.explorer ?? null;
    const behindSource = (p: PipelineSyncMetrics | null): number | null =>
      p !== null && (p.state === "catching-up" || p.state === "stalled") ? p.vsSource : null;

    const ixLag = indexerLagThresholds(MAX_LIVE_CATCHUP_BLOCKS);
    const ixBehind = behindSource(dexPipe);
    if (ixBehind !== null) {
      if (ixBehind > ixLag.alertBlocks) {
        alerts.push({
          level: "critical",
          component: "indexer",
          message: annotate(
            `Indexer is ${ixBehind.toLocaleString()} blocks behind head — ` +
              `far past the ${MAX_LIVE_CATCHUP_BLOCKS.toLocaleString()}-block skip-ahead valve (self-healing is losing)`,
          ),
        });
        score -= 35;
      } else if (ixBehind > ixLag.warnBlocks) {
        alerts.push({
          level: "warn",
          component: "indexer",
          message: annotate(
            `Indexer is ${ixBehind.toLocaleString()} blocks behind head ` +
              `(skip-ahead valve fires at ${MAX_LIVE_CATCHUP_BLOCKS.toLocaleString()})`,
          ),
        });
        score -= 15;
      }
    }

    // Explorer lag, same philosophy: after a fast-forward the designed band is
    // maxLagBlocks + backfillBlocks behind — sitting in it is healthy.
    const exBehind = explorer.coreIndexerEnabled ? behindSource(exPipe) : null;
    if (exBehind !== null) {
      const exLag = explorerLagThresholds(
        this.config.explorer.maxLagBlocks,
        this.config.explorer.backfillBlocks,
      );
      if (exBehind > exLag.alertBlocks) {
        alerts.push({
          level: "critical",
          component: "explorer",
          message: annotate(
            `Explorer is ${exBehind.toLocaleString()} blocks behind head — ` +
              `multiples past its fast-forward band (self-healing is losing)`,
          ),
        });
        score -= 25;
      } else if (exBehind > exLag.warnBlocks) {
        alerts.push({
          level: "warn",
          component: "explorer",
          message: annotate(
            `Explorer is ${exBehind.toLocaleString()} blocks behind head — ` +
              `outside its designed catch-up band`,
          ),
        });
        score -= 10;
      }
    }

    // INGESTION-OUTCOME rules (2026-08-12 incident): watermark motion is not
    // ingestion. "stalled" already requires the OUTCOME counter frozen for
    // INGEST_STALL_MS with more than INGEST_STALL_MIN_GAP_BLOCKS available
    // from the role's own source; the DEX side counts the LIVE tail only, so
    // gap replay can no longer keep the rule unfireable.
    if (exPipe !== null && exPipe.state === "stalled") {
      alerts.push({
        level: "critical",
        component: "explorer",
        message: annotate(
          `Explorer ingestion stopped — no blocks committed in ${formatStallMinutes(this.lastStallMs.explorer ?? 0)} ` +
            `while ${(exPipe.vsSource ?? 0).toLocaleString()} blocks behind its source ` +
            `(watermark motion is not ingestion)`,
        ),
      });
      score -= 35;
    }
    if (dexPipe !== null && dexPipe.state === "stalled") {
      alerts.push({
        level: "critical",
        component: "indexer",
        message: annotate(
          `DEX ingestion stopped — the live tail committed 0 blocks for ${formatStallMinutes(this.lastStallMs.dex ?? 0)} ` +
            `while ${(dexPipe.vsSource ?? 0).toLocaleString()} blocks behind its source (gap replay does not count)`,
        ),
      });
      score -= 35;
    }

    // A parked tail is WARN: the node's own stale-head critical already pages
    // for the cause, and two pages for one cause is the notifier anti-pattern.
    for (const [label, component, p] of [
      ["DEX tail", "indexer", dexPipe],
      ["Explorer tail", "explorer", exPipe],
    ] as const) {
      if (p === null) continue;
      if (p.state === "parked-above-node") {
        alerts.push({ level: "warn", component, message: pipelineAlertText(label, p) });
        score -= 15;
      } else if (p.state === "waiting-on-node") {
        alerts.push({ level: "info", component, message: pipelineAlertText(label, p) });
      }
    }

    const ledger = chain?.gaps.dex ?? null;
    if (ledger !== null && ledger.state === "idle") {
      alerts.push({ level: "warn", component: "indexer", message: annotate(`Gap replay idle — ${ledger.sentence}`) });
      score -= 10;
    }
    const gate = chain?.gaps.replay?.gate ?? null;
    if (
      gate !== null &&
      gate.waitingOn !== null &&
      gate.waitingSince !== null &&
      nowMs - gate.waitingSince > REPLAY_STARVED_MS
    ) {
      const who = gate.waitingOn === "dex" ? "DEX live-lag" : "explorer-lag";
      alerts.push({
        level: "warn",
        component: "indexer",
        message: annotate(
          `Gap replay starved — held by the ${who} gate for ${fmtDuration((nowMs - gate.waitingSince) / 1000)}` +
            (ledger?.pendingBlocks != null ? `; ${fmtBlocks(ledger.pendingBlocks)} blocks owed are not draining` : ""),
        ),
      });
      score -= 10;
    }
    if (this.readExplorerGate()?.frozen === true) {
      alerts.push({
        level: "warn",
        component: "indexer",
        message:
          "Explorer-lag gate stood down — the explorer watermark is frozen, so deferrable DEX writers are running ungated",
      });
      score -= 5;
    }

    // The healer runs on box B; its record is the only sign here that it is
    // alive. No record at all is an older explorer build, never a warn.
    const healer = chain?.gaps.healer ?? null;
    const exOwed = chain?.gaps.explorer?.pendingBlocks ?? null;
    if (
      healer !== null &&
      healer.silentMs > EXPLORER_HEALER_SILENT_WARN_MS &&
      exOwed !== null &&
      exOwed > 0 &&
      exPipe?.state !== "off"
    ) {
      alerts.push({
        level: "warn",
        component: "explorer",
        // Owner-ruling default copy.
        message:
          this.scrub(
            `Explorer gap healer not reporting — silent for ${fmtDuration(healer.silentMs / 1000)} ` +
              `while ${fmtBlocks(exOwed)} explorer blocks are owed`,
          ) ?? "",
      });
      score -= 10;
    }

    // Explorer Plan A storage (design §7, amendment A4), from the partition
    // manager's record. The chain-time hold on retention floors pages only
    // when nothing above already explains it: a stale head or a lagging
    // explorer holds the floors by design, and one cause pages once. The
    // record trails the hold by up to a manager tick, so a critical that
    // cleared within FLOORS_HELD_EXPLAINED_MS still explains it.
    const explainedNow = alerts.some((a) => a.level === "critical" && (a.component === "rpc" || a.component === "explorer"));
    if (explainedNow) this.lastExplainingCriticalAt = nowMs;
    const explainedAt = this.lastExplainingCriticalAt;
    const explainedRecently = !explainedNow && explainedAt !== null && nowMs - explainedAt <= FLOORS_HELD_EXPLAINED_MS;
    const storage = explorer.storage ?? null;
    if (storage) {
      for (const issue of storage.issues) {
        const key = (issue as { key?: string }).key;
        if (key === "stale" && exPipe?.state === "off") continue;
        let level = issue.level;
        let message = issue.message;
        if (key === FLOORS_HELD_ISSUE && level === "critical" && (explainedNow || explainedRecently)) {
          level = "warn";
          message += explainedNow
            ? " (explained by the critical alert above)"
            : ` (explained by a critical alert that cleared ${fmtDuration((nowMs - (explainedAt ?? nowMs)) / 1000)} ago)`;
        }
        alerts.push({ level, component: "explorer", message: this.scrub(message) ?? message });
        score -= level === "critical" ? 20 : 5;
      }
    }

    const listings = chain?.listings ?? null;
    if (listings !== null && listings.lastOutcome !== null && listings.lastOutcome !== "ok") {
      const okAgeMs = listings.lastOkAt !== null ? nowMs - listings.lastOkAt : null;
      if (
        listings.consecutiveSkips >= LISTINGS_SKIP_WARN_COUNT ||
        (listings.consecutiveSkips > 0 && okAgeMs !== null && okAgeMs > LISTINGS_OK_STALE_MS)
      ) {
        // Owner-ruling default copy for a streak with no good rebuild on record.
        const frozenOn =
          listings.lastOkAt !== null
            ? `rows from ${fmtClock(listings.lastOkAt, nowMs)}`
            : "whatever rows it last held (no good rebuild on record)";
        alerts.push({
          level: "warn",
          component: "indexer",
          message:
            this.scrub(
              `Token listings rebuild skipped ${listings.consecutiveSkips}× (${listings.lastOutcome}) — ` +
                `screener frozen on ${frozenOn}`,
            ) ?? "",
        });
        score -= 10;
      }
    }

    if (indexer.backfillComplete === false) {
      alerts.push({
        level: "info",
        component: "backfill",
        message: "Historical on-chain ingestion still in progress",
      });
      score -= 5;
    }

    // Error alerting is RATE-based: a recovered system must return to green
    // without a restart. Cumulative since-boot totals stay visible as info
    // context but never hold the daily glance amber on their own.
    if (rpc.rateLimitHitsPerMin > 0) {
      alerts.push({
        level: "warn",
        component: "rpc",
        message: `RPC rate-limited — ${formatPerMin(rpc.rateLimitHitsPerMin)} 429s/min right now`,
      });
      score -= 20;
    } else if (rpc.rateLimitHits > 0) {
      alerts.push({
        level: "info",
        component: "rpc",
        message: `${rpc.rateLimitHits} RPC rate-limit (429) hits since startup — none in the last minute`,
      });
    }

    // errorsPerMin counts TRANSPORT/SERVER failures only — deterministic
    // contract reverts (pair discovery probing slot0/getReserves on non-pairs)
    // are recorded under rpc.revertsPerMin and are business as usual, so they
    // must never hold this warn amber.
    if (rpc.errorsPerMin > 0) {
      alerts.push({
        level: "warn",
        component: "rpc",
        message: `RPC transport failing — ${formatPerMin(rpc.errorsPerMin)}/min right now (benign contract reverts excluded)`,
      });
      score -= 10;
    } else if (rpc.totalErrors > 0) {
      alerts.push({
        level: "info",
        component: "rpc",
        message: `${rpc.totalErrors} failed RPC calls since startup — none in the last minute`,
      });
    }

    if (api.errorsPerMin > 0) {
      alerts.push({
        level: "warn",
        component: "api",
        message: `API serving 5xx — ${formatPerMin(api.errorsPerMin)}/min right now`,
      });
      score -= 15;
    } else if (api.totalErrors > 0) {
      alerts.push({
        level: "info",
        component: "api",
        message: `${api.totalErrors} API server errors (5xx) since startup — none in the last minute`,
      });
    }

    this.appendSwapOpsAlerts(swapOps, alerts, (delta) => {
      score -= delta;
    });

    this.appendTrafficOpsAlerts(trafficOps, alerts, (delta) => {
      score -= delta;
    });

    if (process.eventLoopDelayMs.p99 > 500) {
      alerts.push({
        level: "critical",
        component: "process",
        message: `Event-loop p99 delay is ${process.eventLoopDelayMs.p99}ms — ingestion may stall`,
      });
      score -= 25;
    } else if (process.eventLoopDelayMs.p99 > 150) {
      alerts.push({
        level: "warn",
        component: "process",
        message: `Event-loop p99 delay is ${process.eventLoopDelayMs.p99}ms`,
      });
      score -= 10;
    }

    if (
      ingestion.swapCoverage24hPercent !== null &&
      ingestion.swapCoverage24hPercent < 80 &&
      indexer.backfillComplete
    ) {
      alerts.push({
        level: "info",
        component: "data",
        message: `Only ${Math.round(ingestion.swapCoverage24hPercent)}% of the last 24h is in swap history`,
      });
      score -= 5;
    }

    score = Math.max(0, Math.min(100, score));
    let status: HealthStatus = "healthy";
    if (score < 60 || alerts.some((a) => a.level === "critical")) status = "unhealthy";
    else if (score < 85 || alerts.some((a) => a.level === "warn")) status = "degraded";

    return { status, score, alerts };
  }

  /**
   * Surface swap-widget problems on the dashboard. These come from the public
   * web app, so a spike in failures or rate limits here means real users are
   * being turned away even when the indexer itself is perfectly healthy.
   */
  private appendSwapOpsAlerts(
    swapOps: SwapOpsMetrics,
    alerts: Alert[],
    penalize: (delta: number) => void,
  ): void {
    const { totals, rates, successRatePercent, upstream } = swapOps;

    if (upstream) {
      const target = upstream.targetRps;
      const avgPct = upstream.budgetUsedPercent;
      const peakPct = upstream.peakBudgetUsedPercent;
      if (target > 0 && peakPct != null && peakPct >= 100) {
        alerts.push({
          level: "critical",
          component: "swap",
          message:
            `Uniswap API peak hit ${upstream.peakCallsPerSec} RPS ` +
            `(budget ${target} RPS) — bursts are at the key limit`,
        });
        penalize(25);
      } else if (target > 0 && avgPct != null && avgPct >= 80) {
        alerts.push({
          level: "warn",
          component: "swap",
          message:
            `Uniswap API averaging ${upstream.callsPerSec.toFixed(2)} RPS ` +
            `(${Math.round(avgPct)}% of ${target} RPS budget)`,
        });
        penalize(avgPct >= 100 ? 20 : 12);
      } else if (upstream.callsRateLimited > 0) {
        alerts.push({
          level: "warn",
          component: "swap",
          message:
            `${upstream.callsRateLimited} Uniswap HTTP call` +
            `${upstream.callsRateLimited === 1 ? "" : "s"} returned 429/419 since startup`,
        });
        penalize(10);
      }
    }

    if (totals.rateLimitedUniswap > 0) {
      alerts.push({
        level: "warn",
        component: "swap",
        message:
          `${totals.rateLimitedUniswap} swap${totals.rateLimitedUniswap === 1 ? "" : "s"} hit the ` +
          `Uniswap rate limit (429) since startup` +
          (rates.rateLimitedPerMin >= 1 ? ` — ${Math.round(rates.rateLimitedPerMin)}/min now` : ""),
      });
      penalize(rates.rateLimitedPerMin >= 5 ? 20 : 10);
    }

    if (totals.rateLimitedNestApi > 0) {
      alerts.push({
        level: "info",
        component: "swap",
        message: `${totals.rateLimitedNestApi} swap requests throttled by our own API rate limiter`,
      });
      penalize(3);
    }

    // Only judge the failure rate once there is enough traffic to be meaningful.
    const outcomes = totals.successes + totals.failures + totals.rateLimited;
    if (successRatePercent !== null && outcomes >= 20) {
      if (successRatePercent < 80) {
        alerts.push({
          level: "critical",
          component: "swap",
          message: `Swap success rate is ${Math.round(successRatePercent)}% (${totals.failures} failures)`,
        });
        penalize(30);
      } else if (successRatePercent < 95) {
        alerts.push({
          level: "warn",
          component: "swap",
          message: `Swap success rate dipped to ${Math.round(successRatePercent)}%`,
        });
        penalize(12);
      }
    } else if (rates.failuresPerMin >= 5) {
      alerts.push({
        level: "warn",
        component: "swap",
        message: `Elevated swap failures — ${Math.round(rates.failuresPerMin)}/min`,
      });
      penalize(10);
    }
  }

  /**
   * Surface site/API overload and flood signals. High RPS or a single client
   * dominating traffic usually means a viral spike, misconfigured crawler, or
   * attack — even when the indexer itself is healthy.
   */
  private appendTrafficOpsAlerts(
    traffic: TrafficOpsMetrics,
    alerts: Alert[],
    penalize: (delta: number) => void,
  ): void {
    if (!traffic.connected) return;

    const t = TRAFFIC_THRESHOLDS;
    const { rates, topIpSharePercent, pressure, totals } = traffic;
    const rpm = rates.requestsPerMin;

    if (pressure === "critical" || rpm >= t.criticalRpm) {
      alerts.push({
        level: "critical",
        component: "traffic",
        message: `Critical traffic load — ${Math.round(rpm)} req/min (pressure: ${pressure})`,
      });
      penalize(30);
    } else if (pressure === "high" || rpm >= t.highRpm) {
      alerts.push({
        level: "warn",
        component: "traffic",
        message: `High traffic — ${Math.round(rpm)} req/min`,
      });
      penalize(15);
    } else if (pressure === "elevated" || rpm >= t.elevatedRpm) {
      alerts.push({
        level: "info",
        component: "traffic",
        message: `Elevated traffic — ${Math.round(rpm)} req/min`,
      });
      penalize(5);
    }

    if (rpm >= t.topIpMinRpm && topIpSharePercent >= t.topIpCriticalShare) {
      alerts.push({
        level: "critical",
        component: "traffic",
        message:
          `Single client origin holds ${Math.round(topIpSharePercent)}% of traffic ` +
          `(possible flood / DDoS from one source)`,
      });
      penalize(25);
    } else if (rpm >= t.topIpMinRpm && topIpSharePercent >= t.topIpWarnShare) {
      alerts.push({
        level: "warn",
        component: "traffic",
        message: `Top client origin holds ${Math.round(topIpSharePercent)}% of recent traffic`,
      });
      penalize(12);
    }

    if (rates.errors5xxPerMin >= t.errors5xxWarnPerMin) {
      alerts.push({
        level: "warn",
        component: "traffic",
        message: `Elevated 5xx rate — ${Math.round(rates.errors5xxPerMin)}/min`,
      });
      penalize(15);
    }

    if (rates.errors4xxPerMin >= t.errors4xxFloodPerMin) {
      alerts.push({
        level: "warn",
        component: "traffic",
        message: `4xx flood — ${Math.round(rates.errors4xxPerMin)}/min (scanning or bad clients?)`,
      });
      penalize(10);
    }

    if (rates.rateLimitedPerMin >= t.rateLimitedWarnPerMin) {
      alerts.push({
        level: "warn",
        component: "traffic",
        message: `Shedding load — ${Math.round(rates.rateLimitedPerMin)} rate-limits/min`,
      });
      penalize(10);
    }

    if (totals.blocked > 0 && rates.blockedPerMin >= 5) {
      alerts.push({
        level: "warn",
        component: "traffic",
        message: `Abuse blocks firing — ${Math.round(rates.blockedPerMin)}/min`,
      });
      penalize(8);
    }
  }

  private async swapCoverage24hPercent(): Promise<number | null> {
    const fallback = this.lastSnapshot?.ingestion.swapCoverage24hPercent ?? null;
    const bounds = await withTimeout(
      this.repositories.swaps.swapTimeBounds(),
      COUNT_TIMEOUT_MS,
      null,
    );
    if (!bounds) return fallback;
    const now = Math.floor(Date.now() / 1000);
    const windowStart = now - 86400;
    if (bounds.minTs <= windowStart) return 100;
    const covered = Math.max(0, now - bounds.minTs);
    return Math.min(100, (covered / 86400) * 100);
  }

  /**
   * The DEX watermark and the history-floor walk. blocksBehind / synced /
   * syncEtaSec stay null here: they are the chain-state pipeline's to fill
   * ({@link applyIndexerPipeline}). `blocksPerMin` is the HISTORY loop's rate.
   */
  private async indexerMetrics(chainHead: number | null, blocksPerMin: number): Promise<IndexerMetrics> {
    const lastProcessedBlock = (await this.repositories.meta.getNumber(META_LAST_BLOCK)) ?? null;
    const backfillFloorReached = (await this.repositories.meta.getNumber(META_BACKFILL_FLOOR)) ?? null;
    const backfillTargetFloor =
      chainHead !== null ? Math.max(0, chainHead - this.config.indexer.backfillBlocks) : null;

    const blocksBehind: number | null = null;
    const synced: boolean | null = null;
    const syncEtaSec: number | null = null;

    let backfillComplete: boolean | null = null;
    let backfillProgressPercent: number | null = null;
    let backfillBlocksRemaining: number | null = null;
    let backfillEtaSec: number | null = null;

    if (chainHead !== null && backfillTargetFloor !== null) {
      const floor = backfillFloorReached ?? chainHead;
      backfillComplete = floor <= backfillTargetFloor;
      backfillBlocksRemaining = Math.max(0, floor - backfillTargetFloor);
      const total = chainHead - backfillTargetFloor;
      if (total > 0) {
        const done = chainHead - floor;
        backfillProgressPercent = Math.min(100, Math.max(0, (done / total) * 100));
      } else {
        backfillProgressPercent = 100;
      }
      if (!backfillComplete && backfillBlocksRemaining > 0 && blocksPerMin > 0.1) {
        backfillEtaSec = Math.round((backfillBlocksRemaining / blocksPerMin) * 60);
      }
    }

    return {
      chainId: this.config.chainId ?? null,
      chainHead,
      lastProcessedBlock,
      blocksBehind,
      syncEtaSec,
      backfillEtaSec,
      synced,
      backfillTargetFloor,
      backfillFloorReached,
      backfillComplete,
      backfillProgressPercent,
      backfillBlocksRemaining,
    };
  }

  /**
   * Aggregate self-tracked RPC usage across every backend process by reading
   * the per-role counters each process flushes to the shared meta store, then
   * project the current rate against the provider's monthly cap. Rates from
   * stale roles (a process that stopped reporting) are dropped so the live rate
   * reflects only processes that are actually running, while their persisted
   * totals still count toward the cumulative figure.
   */
  /**
   * Aggregate each role's RPC failover breaker state from the shared meta
   * store (mirrors {@link rpcUsage} — each process runs its own breaker, and
   * the dashboard lives in only one of them). Stale reports still render (so
   * an operator sees the last known state of a dead process) but are excluded
   * from `fallbackActive`, which drives the alert.
   */
  private async rpcFailover(): Promise<RpcFailoverMetrics> {
    const configured = this.config.rpcFallback.url !== undefined;
    const empty: RpcFailoverMetrics = { configured, fallbackActive: false, roles: [] };

    const repos = this.explorerRepos;
    if (!repos) return empty;

    const now = Date.now();
    const roles: RpcFailoverRoleStat[] = [];
    for (const role of RPC_USAGE_ROLES) {
      let raw: string | undefined;
      try {
        raw = await repos.meta.get(`${RPC_FAILOVER_KEY_PREFIX}${role}`);
      } catch {
        continue;
      }
      if (!raw) continue;
      let rec: RpcFailoverRecord;
      try {
        rec = JSON.parse(raw) as RpcFailoverRecord;
      } catch {
        continue;
      }
      if (rec.mode !== "primary" && rec.mode !== "fallback") continue;
      roles.push({
        role,
        mode: rec.mode,
        since: rec.since,
        failoverCount: rec.failoverCount,
        lastFailoverAt: rec.lastFailoverAt ?? null,
        lastFailoverReason: this.scrub(rec.lastFailoverReason ?? null, 300),
        lastRecoveryAt: rec.lastRecoveryAt ?? null,
        updatedAt: rec.updatedAt,
        stale: now - rec.updatedAt > RPC_FAILOVER_STALE_MS,
        fallbackErroring: rec.fallbackErroring === true,
        consecutiveFallbackFailures:
          typeof rec.consecutiveFallbackFailures === "number" ? rec.consecutiveFallbackFailures : 0,
        lastFallbackFailureAt:
          typeof rec.lastFallbackFailureAt === "number" ? rec.lastFallbackFailureAt : null,
        lastLagProbeAt: typeof rec.lastLagProbeAt === "number" ? rec.lastLagProbeAt : null,
        primaryHead: typeof rec.primaryHead === "number" ? rec.primaryHead : null,
        fallbackHead: typeof rec.fallbackHead === "number" ? rec.fallbackHead : null,
        lagTripsTotal: typeof rec.lagTripsTotal === "number" ? rec.lagTripsTotal : 0,
        fallbackChainCheck:
          rec.fallbackChainCheck === "unverified" ||
          rec.fallbackChainCheck === "verified" ||
          rec.fallbackChainCheck === "mismatch"
            ? rec.fallbackChainCheck
            : null,
        fallbackChainId: typeof rec.fallbackChainId === "number" ? rec.fallbackChainId : null,
        expectedChainId: typeof rec.expectedChainId === "number" ? rec.expectedChainId : null,
        refusedFailovers: typeof rec.refusedFailovers === "number" ? rec.refusedFailovers : 0,
        lastRefusedAt: typeof rec.lastRefusedAt === "number" ? rec.lastRefusedAt : null,
        lastRefusedReason:
          typeof rec.lastRefusedReason === "string" ? this.scrub(rec.lastRefusedReason, 300) : null,
        beyondHeadRefusals: typeof rec.beyondHeadRefusals === "number" ? rec.beyondHeadRefusals : 0,
      });
    }

    // Fallback-mode roles first so the dashboard's eye lands on the problem.
    roles.sort((a, b) => Number(b.mode === "fallback") - Number(a.mode === "fallback"));
    return {
      configured,
      fallbackActive: roles.some((r) => r.mode === "fallback" && !r.stale),
      roles,
    };
  }

  /**
   * Aggregate each role's fleet-roster report (box, host, jobs) from the
   * shared meta store — same per-role channel as {@link rpcFailover}. Stale
   * entries still render (last known home of a dead process) but are flagged.
   */
  private async roleRoster(): Promise<RoleRosterMetrics> {
    const repos = this.explorerRepos;
    if (!repos) return { roles: [] };

    const now = Date.now();
    const roles: RoleRosterEntry[] = [];
    for (const role of RPC_USAGE_ROLES) {
      let raw: string | undefined;
      try {
        raw = await repos.meta.get(`${ROLE_ROSTER_KEY_PREFIX}${role}`);
      } catch {
        continue;
      }
      if (!raw) continue;
      let rec: RoleRosterRecord;
      try {
        rec = JSON.parse(raw) as RoleRosterRecord;
      } catch {
        continue;
      }
      if (typeof rec.host !== "string" || !Array.isArray(rec.jobs)) continue;
      roles.push({
        role,
        host: rec.host,
        box: typeof rec.box === "string" && rec.box.trim() !== "" ? rec.box : rec.host,
        pid: rec.pid,
        nodeVersion: rec.nodeVersion,
        startedAt: rec.startedAt,
        jobs: rec.jobs.filter((j): j is string => typeof j === "string"),
        // Absent in records from builds older than the field: none advertised.
        capabilities: Array.isArray(rec.capabilities)
          ? rec.capabilities.filter((c): c is string => typeof c === "string")
          : [],
        updatedAt: rec.updatedAt,
        stale: now - rec.updatedAt > ROLE_ROSTER_STALE_MS,
      });
    }
    return { roles };
  }

  private async rpcUsage(): Promise<RpcUsageMetrics> {
    const monthlyCap = this.config.indexer.rpcMonthlyCap;
    const empty: RpcUsageMetrics = {
      trackingSince: null,
      totalCalls: 0,
      callsPerMin: 0,
      callsPerDayProjected: 0,
      projected30dCalls: 0,
      monthlyCap,
      budgetUsedPercent: null,
      budgetUsedActualPercent: null,
      aligned: false,
      roles: [],
    };

    const repos = this.explorerRepos;
    if (!repos) return empty;

    const now = Date.now();
    const roles: RpcUsageRoleStat[] = [];
    let rawTotal = 0;
    let callsPerMin = 0;

    for (const role of RPC_USAGE_ROLES) {
      let raw: string | undefined;
      try {
        raw = await repos.meta.get(`${RPC_USAGE_KEY_PREFIX}${role}`);
      } catch {
        continue;
      }
      if (!raw) continue;
      let rec: RpcUsageRecord;
      try {
        rec = JSON.parse(raw) as RpcUsageRecord;
      } catch {
        continue;
      }
      if (!Number.isFinite(rec.total)) continue;
      const stale = now - rec.updatedAt > RPC_USAGE_STALE_MS;
      const rate = stale ? 0 : rec.callsPerMin;
      rawTotal += rec.total;
      callsPerMin += rate;
      roles.push({ role, totalCalls: rec.total, callsPerMin: rate, updatedAt: rec.updatedAt, stale });
    }

    roles.sort((a, b) => b.totalCalls - a.totalCalls);

    // Operator offset aligns the displayed total to the provider's own counter
    // (which counts usage from before self-tracking began).
    let offset = 0;
    try {
      const raw = await repos.meta.get(RPC_USAGE_OFFSET);
      if (raw) {
        const n = Number(raw);
        if (Number.isFinite(n)) offset = n;
      }
    } catch {
      // no offset set
    }
    const totalCalls = Math.max(0, rawTotal + offset);

    let trackingSince: number | null = null;
    try {
      const since = await repos.meta.get(RPC_USAGE_STARTED_AT);
      if (since) {
        const n = Number(since);
        if (Number.isFinite(n)) trackingSince = n;
      }
    } catch {
      // leave null
    }

    const callsPerDayProjected = callsPerMin * 60 * 24;
    // Pure run-rate forecast: what a full month at the current rate would consume
    // (independent of how much has already been used / the alignment offset).
    const projected30dCalls = callsPerDayProjected * 30;
    const budgetUsedPercent = monthlyCap > 0 ? (projected30dCalls / monthlyCap) * 100 : null;
    const budgetUsedActualPercent = monthlyCap > 0 ? (totalCalls / monthlyCap) * 100 : null;

    return {
      trackingSince,
      totalCalls,
      callsPerMin,
      callsPerDayProjected,
      projected30dCalls,
      monthlyCap,
      budgetUsedPercent,
      budgetUsedActualPercent,
      aligned: offset !== 0,
      roles,
    };
  }

  private async chainHead(): Promise<number | null> {
    const [head] = await Promise.all([this.legacyChainHead(), this.refreshNodeProbe()]);
    return head;
  }

  /** The head of whichever endpoint THIS role's breaker reads (failover wrapper). */
  private async legacyChainHead(): Promise<number | null> {
    const now = Date.now();
    if (this.cachedHead !== null && now - this.cachedHeadAt < CHAIN_HEAD_TTL_MS) {
      return this.cachedHead;
    }
    try {
      this.cachedHead = await this.client.getBlockNumber();
      this.cachedHeadAt = now;
      // The head NUMBER can lie (2026-09-15: a frozen node answers RPC
      // perfectly, so every lag rule read "synced" against a five-day-old
      // head). The head's chain TIMESTAMP against wall clock is the one
      // reference that cannot freeze with the node — fetched under the same
      // TTL, fail-soft so a timestamp hiccup never costs the head itself.
      try {
        this.cachedHeadTs = await this.client.getBlockTimestamp(this.cachedHead);
      } catch {
        this.cachedHeadTs = null;
      }
    } catch (err) {
      this.logger.debug("Could not fetch chain head for metrics", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return this.cachedHead;
  }

  /* ------------------------------------------------------------ chain state */

  /**
   * Sample the node through the PRIMARY client at most once per
   * NODE_SYNC_TTL_MS: one in flight, a 2s wait, last values otherwise (the
   * 2026-09-20 lesson: no unbounded await may sit inside a snapshot build).
   */
  private async refreshNodeProbe(): Promise<void> {
    const probe = this.nodeProbe;
    if (!probe) return;
    const now = Date.now();
    if (this.nodeProbeInflight && now - this.nodeProbeStartedAt > NODE_PROBE_WEDGE_MS) {
      this.nodeProbeInflight = null;
    }
    if (!this.nodeProbeInflight) {
      if (this.nodeProbeStartedAt !== 0 && now - this.nodeProbeStartedAt < NODE_SYNC_TTL_MS) return;
      this.nodeProbeStartedAt = now;
      const inflight: Promise<void> = this.runNodeProbe(probe, now).finally(() => {
        if (this.nodeProbeInflight === inflight) this.nodeProbeInflight = null;
      });
      this.nodeProbeInflight = inflight;
    }
    await withTimeout(this.nodeProbeInflight, NODE_PROBE_BUDGET_MS, undefined);
  }

  /**
   * eth_syncing, then eth_blockNumber when the node reports no progress
   * object, then the head block's timestamp only when the head moved — all on
   * the primary, each call bounded. Never throws.
   */
  private async runNodeProbe(probe: IChainClient, startedAt: number): Promise<void> {
    try {
      const errors: string[] = [];
      const getSync = probe.getSyncStatus?.bind(probe);
      const rawSync = getSync ? await boundedCall(getSync, "eth_syncing", errors) : null;
      const syncFailed = errors.length > 0;
      let blockNumber: number | null = null;
      if (rawSync === false || rawSync === null) {
        blockNumber = await boundedCall(() => probe.getBlockNumber(), "eth_blockNumber", errors);
      }
      const prev = this.nodeReading;
      const answered = rawSync !== null || blockNumber !== null;
      let sync = rawSync;
      let tipFromThisProbe = answered;
      if (!answered) {
        // Nothing answered: the last picture stands until the unreachable clock says otherwise.
        sync = prev.sync;
        blockNumber = prev.blockNumber;
      } else if (sync === null && syncFailed && prev.sync) {
        // eth_syncing itself failed: keep the last known tip, re-based on the fresh head.
        tipFromThisProbe = false;
        const offset = prev.sync.messageOfLastBlock - prev.sync.blockNum;
        sync =
          blockNumber !== null
            ? { ...prev.sync, blockNum: blockNumber, messageOfLastBlock: blockNumber + offset }
            : prev.sync;
      }
      const head = answered ? (sync ? sync.blockNum : blockNumber) : null;
      let headTs = prev.headTs;
      let headTsBlock = prev.headTsBlock;
      if (head !== null && head !== prev.headTsBlock) {
        const ts = await boundedCall(() => probe.getBlockTimestamp(head), "eth_getBlockByNumber", errors);
        if (ts !== null) {
          headTs = ts;
          headTsBlock = head;
        }
      }
      if (startedAt < this.nodeReadingFrom) return; // an abandoned probe settling late
      this.nodeReadingFrom = startedAt;
      const at = Date.now();
      this.nodeReading = {
        sync,
        blockNumber,
        sampledAt: at,
        failingSince: answered ? null : (prev.failingSince ?? startedAt),
        lastGood: head !== null ? { head, at } : prev.lastGood,
        tipAt: tipFromThisProbe ? at : prev.tipAt,
        headTs,
        headTsBlock,
        probeError: errors.length > 0 ? this.scrub(errors.join("; "), 300) : null,
      };
      if (head !== null) {
        const fresh = headTs !== null && at / 1000 - headTs <= NODE_HEAD_STALE_SEC;
        const tip = sync
          ? sync.executionSyncTarget - (sync.messageOfLastBlock - sync.blockNum)
          : fresh
            ? head
            : null;
        this.chainSamples = appendChainSample(this.chainSamples, { at, head, tip });
      }
    } catch (err) {
      this.logger.debug("Node probe failed", { error: this.scrub(errMessage(err), 300) });
    }
  }

  /** H — the node's executed head as last answered (null before any answer). */
  private nodeHead(): number | null {
    const r = this.nodeReading;
    if (r.sync) return r.sync.blockNum;
    return r.blockNumber ?? r.lastGood?.head ?? null;
  }

  /**
   * Node / pipelines / ledgers / sources / windows from what the builder
   * already read. Synchronous and I/O-free; it advances the stall trackers and
   * ledger rings, so it runs exactly once per build.
   */
  private buildChain(i: {
    nowMs: number;
    dexWatermark: number | null;
    explorer: ExplorerMetrics;
    ingestion: IngestionRateSnapshot;
    rpcFailover: RpcFailoverMetrics;
    dexGaps: CachedLedger | null;
    explorerGaps: CachedLedger | null;
    healer: CachedRecord<ExplorerHealerRecord> | null;
    listings: CachedRecord<ListingsRefreshRecord> | null;
  }): ChainCatchUpMetrics {
    const now = i.nowMs;
    const confirmations = this.config.indexer.confirmations;
    const r = this.nodeReading;
    this.lastHeadUnchangedMs = this.nodeHeadStall.observeCounter(this.nodeHead(), now);
    const node = this.scrubNode(
      deriveNodeState({
        nowMs: now,
        sync: r.sync,
        blockNumber: r.blockNumber,
        sampledAt: r.sampledAt,
        failingSince: r.failingSince,
        lastGood: r.lastGood,
        headTs: r.headTs,
        headUnchangedMs: this.lastHeadUnchangedMs,
        execBlocksPerSec: execRate(this.chainSamples),
        chainBlocksPerSec: tipRate(this.chainSamples),
        probeError: r.probeError,
      }),
    );

    const record = (role: string) =>
      i.rpcFailover.roles.find((x) => x.role === role) ??
      i.rpcFailover.roles.find((x) => x.role === "all") ??
      null;
    // While THIS process's own breaker is on the fallback, its wrapper head is
    // the fallback's real head; it stands in for every role on the fallback
    // (one fallback endpoint is configured fleet-wide). On the primary it is
    // the node's head, never a fallback's, so it is not passed.
    const own = i.rpcFailover.roles.find((x) => x.role === this.config.role && !x.stale) ?? null;
    const ownFallback = own?.mode === "fallback" && this.cachedHead !== null;
    const sourceReads = {
      fallbackHead: ownFallback ? this.cachedHead : null,
      reads: {
        headAt: r.lastGood?.at ?? null,
        tipAt: r.tipAt,
        headBlocksPerSec: latestHeadRate(this.chainSamples),
        fallbackHeadAt: ownFallback ? this.cachedHeadAt : null,
      },
      pollIntervalMs: this.config.indexer.pollIntervalMs,
    };

    const dexRec = record("indexer");
    const dexStall = this.dexIngestStall.observeMovement(i.ingestion.liveBlocksPerMin > 0, now);
    const dex = this.scrubPipeline(
      derivePipelineState({
        id: "dex",
        nowMs: now,
        watermark: i.dexWatermark,
        node,
        sourceMode: dexRec && !dexRec.stale ? dexRec.mode : null,
        ...sourceReads,
        confirmations,
        commitStalledMs: dexStall,
        committedBlocksPerMin: i.ingestion.liveBlocksPerMin,
        lastCommitAt: i.ingestion.lastLiveCommitAt,
        lastFailoverAt: dexRec?.lastFailoverAt ?? null,
        lastFailoverReason: this.scrub(dexRec?.lastFailoverReason ?? null),
      }),
    );

    let explorer: PipelineSyncMetrics | null = null;
    let exStall: number | null = null;
    if (i.explorer.enabled) {
      const exRec = record("explorer");
      exStall = this.explorerIngestStall.observeCounter(
        i.explorer.coreIndexerEnabled ? i.explorer.ingestBlocksFlushedTotal : null,
        now,
      );
      explorer = this.scrubPipeline(
        derivePipelineState({
          id: "explorer",
          nowMs: now,
          watermark: i.explorer.indexedBlock,
          node,
          sourceMode: exRec && !exRec.stale ? exRec.mode : null,
          ...sourceReads,
          confirmations,
          coreIndexerEnabled: i.explorer.coreIndexerEnabled,
          commitStalledMs: exStall,
          committedBlocksPerMin: i.explorer.ingestBlocksPerMin,
          lastCommitAt: i.explorer.ingestBlocksFlushedAt,
          lastFailoverAt: exRec?.lastFailoverAt ?? null,
          lastFailoverReason: this.scrub(exRec?.lastFailoverReason ?? null),
        }),
      );
    }
    this.lastStallMs = { dex: dexStall, explorer: exStall };

    const replay = this.readReplayStatus();
    const dexGate = replay === null ? this.readDexGate() : null;
    const hold =
      replay !== null
        ? replayHold(replay.gate)
        : dexGate?.suppressed
          ? {
              by: "dex" as const,
              lag: dexGate.lastLag,
              yieldAt: DEX_LIVE_LAG_YIELD_BLOCKS,
              resumeAt: DEX_LIVE_LAG_RESUME_BLOCKS,
              since: null,
            }
          : null;
    noteLedger(this.dexLedgerRing, i.dexGaps, now);
    noteLedger(this.explorerLedgerRing, i.explorerGaps, now);
    const dexLedger = this.scrubLedger(
      deriveGapLedgerState({
        nowMs: now,
        summary: i.dexGaps?.summary ?? null,
        summaryAt: i.dexGaps?.at ?? null,
        drainBlocksPerMin: drainRatePerMin(this.dexLedgerRing, now),
        replayBlocksPerMin: i.ingestion.replayBlocksPerMin,
        lastChunkAt: replay?.lastChunkAt ?? null,
        replayStartedAt: replay?.startedAt ?? null,
        hold,
      }),
    );
    const run = this.noteExplorerOwedRun(i.explorerGaps);
    const healer = this.readHealer(i.healer, now, run.owedSince);
    const healerProgress = this.healerProgress;
    const explorerLedger =
      this.explorerRepos && i.explorer.enabled
        ? this.scrubLedger(
            deriveExplorerLedgerState({
              nowMs: now,
              summary: i.explorerGaps?.summary ?? null,
              summaryAt: i.explorerGaps?.at ?? null,
              drainBlocksPerMin: drainRatePerMin(this.explorerLedgerRing, now),
              healer:
                healer !== null && healerProgress !== null
                  ? {
                      active: healer.active,
                      lastLag: healer.lastLag,
                      range: healer.range,
                      fresh: !healer.stale,
                      silentMs: healer.silentMs,
                      // A heal seen before the ledger last read clear belongs to an earlier run.
                      lastHealAt:
                        healerProgress.movedAt !== null &&
                        (run.clearAt === null || healerProgress.movedAt > run.clearAt)
                          ? healerProgress.movedAt
                          : null,
                      seenSince: healerProgress.seenSince,
                      owedSince: run.owedSince,
                      pauseAt: EXPLORER_HEAL_PAUSE_LAG_BLOCKS,
                      resumeAt: EXPLORER_HEAL_RESUME_LAG_BLOCKS,
                      unservableBlocks: healer.blockedBlocks,
                      fallbackHealedBlocks: healer.fallbackHealedBlocks,
                    }
                  : null,
            }),
          )
        : null;

    const primaryKind = this.primaryKind();
    const roles = i.rpcFailover.roles.map((rec) => {
      // The role's own last lag sample: both heads from one probe of its
      // breaker. A primary momentarily ahead of the fallback reads as 0.
      const headLagBlocks =
        rec.primaryHead !== null && rec.fallbackHead !== null ? Math.max(0, rec.fallbackHead - rec.primaryHead) : null;
      const s = deriveSourceState({
        nowMs: now,
        role: rec.role,
        mode: rec.mode,
        since: rec.since,
        updatedAt: rec.updatedAt,
        stale: rec.stale,
        lastFailoverReason: this.scrub(rec.lastFailoverReason),
        primaryKind,
        primaryHead: rec.primaryHead,
        fallbackHead: rec.fallbackHead,
        headLagBlocks,
        probedAt: rec.lastLagProbeAt,
        nodeState: node.state,
        nodeBehindTip: node.behindTip,
      });
      return { ...s, text: this.scrub(s.text) ?? "" };
    });

    const summary = summarizeChain({
      node,
      pipelines: [dex, explorer],
      gaps: [dexLedger, explorerLedger],
      sources: roles,
    });
    return {
      node,
      pipelines: { dex, explorer },
      gaps: { dex: dexLedger, explorer: explorerLedger, replay, healer },
      sources: {
        roles,
        anyFallback: roles.some((x) => x.state === "fallback"),
        anyReset: roles.some((x) => x.state === "reset-by-restart"),
      },
      listings: this.listingsMetrics(i.listings?.record ?? null),
      windows: knownWindowsAt(now),
      summary: { headline: this.scrub(summary.headline) ?? "", worst: summary.worst },
    };
  }

  /** Legacy fields from the DEX pipeline: synced = live; blocksBehind = vsSource. */
  private applyIndexerPipeline(ix: IndexerMetrics, p: PipelineSyncMetrics, liveBlocksPerMin: number): void {
    const c = pipelineCompat(p);
    ix.blocksBehind = c.blocksBehind;
    ix.synced = c.synced;
    ix.state = p.state;
    ix.vsNode = p.vsNode;
    ix.vsTip = p.vsTip;
    const behind = c.blocksBehind ?? 0;
    ix.syncEtaSec =
      (p.state === "catching-up" || p.state === "stalled") && behind > 0 && liveBlocksPerMin > 0.1
        ? Math.round((behind / liveBlocksPerMin) * 60)
        : null;
  }

  /**
   * Legacy explorer fields from its pipeline. The band progress spans the
   * fast-forward band behind the role's own source (maxLagBlocks, else the
   * cold-start window): `band` behind = 0%, at the source = 100%.
   */
  private applyExplorerPipeline(ex: ExplorerMetrics, p: PipelineSyncMetrics | null): ExplorerMetrics {
    if (p === null) return ex;
    const cfg = this.config.explorer;
    const confirmations = this.config.indexer.confirmations;
    const c = pipelineCompat(p);
    let backfillProgressPercent: number | null = null;
    let backfillBlocksRemaining: number | null = null;
    let backfillComplete: boolean | null = null;
    let backfillEtaSec: number | null = null;
    if (cfg.coreIndexerEnabled && p.sourceHead !== null) {
      if (ex.indexedBlock == null) {
        backfillComplete = false;
        backfillProgressPercent = 0;
        backfillBlocksRemaining = Math.min(cfg.backfillBlocks, Math.max(0, p.sourceHead - confirmations));
      } else if (p.state === "live") {
        backfillComplete = true;
        backfillProgressPercent = 100;
        backfillBlocksRemaining = 0;
      } else {
        backfillComplete = false;
        const behind = Math.max(0, (p.vsSource ?? 0) - confirmations);
        backfillBlocksRemaining = behind;
        const band = Math.max(1, cfg.maxLagBlocks > 0 ? cfg.maxLagBlocks : cfg.backfillBlocks);
        backfillProgressPercent = Math.max(0, Math.min(100, ((band - behind) / band) * 100));
        if (behind > 0 && ex.blocksPerMin != null && ex.blocksPerMin > 0.1) {
          backfillEtaSec = Math.round((behind / ex.blocksPerMin) * 60);
        }
      }
    }
    return {
      ...ex,
      blocksBehind: c.blocksBehind,
      synced: c.synced,
      state: p.state,
      vsNode: p.vsNode,
      vsTip: p.vsTip,
      backfillProgressPercent,
      backfillBlocksRemaining,
      backfillComplete,
      backfillEtaSec,
    };
  }

  private ingestionMetrics(
    ingestion: IngestionRateSnapshot,
    swapCoverage24hPercent: number | null,
  ): MetricsSnapshot["ingestion"] {
    return {
      swapsPerMin: ingestion.swapsPerMin,
      blocksPerMin: ingestion.blocksPerMin,
      liveBlocksPerMin: ingestion.liveBlocksPerMin,
      replayBlocksPerMin: ingestion.replayBlocksPerMin,
      historyBlocksPerMin: ingestion.historyBlocksPerMin,
      lastLiveCommitAt: ingestion.lastLiveCommitAt,
      swapCoverage24hPercent,
    };
  }

  /** Advances {@link explorerOwedRun} from this build's explorer ledger aggregate. */
  private noteExplorerOwedRun(gaps: CachedLedger | null): MetricsService["explorerOwedRun"] {
    const run = this.explorerOwedRun;
    // A fallback aggregate older than one already noted would reorder the run.
    if (gaps === null || (run.lastAt !== null && gaps.at < run.lastAt)) return run;
    run.lastAt = gaps.at;
    if (gaps.summary.pendingBlocks <= 0) {
      run.clearAt = gaps.at;
      run.owedSince = null;
    } else if (run.owedSince === null) {
      run.owedSince = gaps.at;
    }
    return run;
  }

  /**
   * This build's view of the healer record, advancing the progress clock:
   * "last healed" is the write time of the first record whose counter moved.
   * `owedSince` is the current owed run's first read, or null while clear.
   */
  private readHealer(
    cached: CachedRecord<ExplorerHealerRecord> | null,
    now: number,
    owedSince: number | null,
  ): ExplorerHealerMetrics | null {
    const rec = cached?.record ?? null;
    if (cached === null || rec === null) return null;
    const p = this.healerProgress;
    if (p === null) {
      this.healerProgress = { total: rec.healedBlocksTotal, updatedAt: rec.updatedAt, movedAt: null, seenSince: now };
    } else if (rec.updatedAt !== p.updatedAt) {
      // A decrease is the explorer process restarting: movement, never a stall.
      if (rec.healedBlocksTotal !== p.total) p.movedAt = rec.updatedAt;
      p.total = rec.healedBlocksTotal;
      p.updatedAt = rec.updatedAt;
    }
    // A record naming no range was written while nothing was owed, when the
    // healer neither re-stamps nor looks again for up to a minute: it owes a
    // write only from the moment ranges are owed, not from its last one.
    const silentFrom = rec.range === null && owedSince !== null ? Math.max(rec.updatedAt, owedSince) : rec.updatedAt;
    return {
      active: rec.active,
      lastLag: rec.lastLag,
      range: rec.range,
      healedBlocksTotal: rec.healedBlocksTotal,
      blockedBlocks: rec.blockedBlocks,
      fallbackHealedBlocks: rec.fallbackHealedBlocks,
      lastFallbackHealAt: rec.lastFallbackHealAt,
      updatedAt: rec.updatedAt,
      // Judged at read time, since the cached copy ages for up to a minute
      // after it; a copy older than one more cache window means reads stopped
      // landing (the explorer store is unreachable) and is stale too.
      stale:
        cached.at - silentFrom > EXPLORER_HEALER_STALE_MS ||
        now - silentFrom > EXPLORER_HEALER_STALE_MS + COUNT_CACHE_MS,
      ageMs: Math.max(0, now - rec.updatedAt),
      silentMs: Math.max(0, now - silentFrom),
    };
  }

  /** chain.listings from the refresher's record; `nextDueAt` is the earliest the next rebuild can start. */
  private listingsMetrics(r: ListingsRefreshRecord | null): ChainListingsMetrics | null {
    if (r === null) return null;
    const interval = this.config.indexer.tokenListingRefreshMs;
    return {
      lastRunAt: r.lastRunAt,
      lastOutcome: r.lastOutcome,
      lastOkAt: r.lastOkAt,
      rows: r.rows,
      consecutiveSkips: r.consecutiveSkips,
      nextDueAt: typeof interval === "number" && Number.isFinite(interval) ? r.lastRunAt + interval : null,
    };
  }

  /** GapReplayer's in-memory status with its free-text field scrubbed; null when unwired or throwing. */
  private readReplayStatus(): ReplayStatusMetrics | null {
    if (!this.replayStatus) return null;
    try {
      const s = this.replayStatus();
      return s ? { ...s, lastParkReason: this.scrub(s.lastParkReason) } : null;
    } catch {
      return null;
    }
  }

  private readDexGate(): DexLiveLagGateStatus | null {
    try {
      return this.dexGateStatus ? this.dexGateStatus() : null;
    } catch {
      return null;
    }
  }

  private readExplorerGate(): ExplorerLagGateStatus | null {
    try {
      return this.explorerGateStatus ? this.explorerGateStatus() : null;
    } catch {
      return null;
    }
  }

  /** Every role reads the same kind of primary (the node, over localhost or the tunnel). */
  private primaryKind(): "self-hosted-node" | "hosted" | null {
    const url = this.config.rpcUrl;
    if (typeof url !== "string" || url === "") return null;
    let host = url;
    try {
      host = new URL(url).host;
    } catch {
      // keep the raw string; only the derived label is used
    }
    return deriveRpcProvider(host);
  }

  /** scrubText against this process's RPC endpoints; null stays null. */
  private scrub(value: string | null, max = 600): string | null {
    if (value === null) return null;
    return scrubText(value, this.redactTerms, max);
  }

  private scrubNode(n: NodeSyncMetrics): NodeSyncMetrics {
    return {
      ...n,
      sentence: this.scrub(n.sentence) ?? "",
      numbers: this.scrub(n.numbers),
      probeError: this.scrub(n.probeError, 300),
    };
  }

  private scrubPipeline(p: PipelineSyncMetrics): PipelineSyncMetrics {
    return {
      ...p,
      sentence: this.scrub(p.sentence) ?? "",
      numbers: this.scrub(p.numbers),
      parkedReason: this.scrub(p.parkedReason, 300),
    };
  }

  private scrubLedger(g: GapLedgerMetrics): GapLedgerMetrics {
    return { ...g, sentence: this.scrub(g.sentence) ?? "", numbers: this.scrub(g.numbers) };
  }
}

interface CountJob<T = number> {
  at: number;
  value: T;
  inflight?: Promise<T>;
}

/** Rebuild a ledger cache entry from a previous snapshot's ledger block. */
function ledgerFromMetrics(g: GapLedgerMetrics | null | undefined): CachedLedger | null {
  if (!g || g.pendingBlocks === null || g.pendingRanges === null || g.updatedAt === null) return null;
  return {
    summary: {
      pendingRanges: g.pendingRanges,
      pendingBlocks: g.pendingBlocks,
      parkedRanges: g.parkedRanges ?? 0,
      parkedBlocks: g.parkedBlocks ?? 0,
      oldestPendingFrom: g.oldestPendingFrom,
      newestPendingTo: g.newestPendingTo,
      drainableBlocks: g.drainableBlocks,
      blockedBlocks: g.blockedBlocks,
    },
    at: g.updatedAt,
  };
}

/** One (readAt, pendingBlocks) point per FRESH aggregate, kept for the drain-slope window. */
function noteLedger(ring: Array<readonly [number, number]>, gaps: CachedLedger | null, nowMs: number): void {
  if (gaps !== null && (ring.length === 0 || ring[ring.length - 1][0] < gaps.at)) {
    ring.push([gaps.at, gaps.summary.pendingBlocks]);
  }
  const cutoff = nowMs - DRAIN_SLOPE_WINDOW_MS;
  let drop = 0;
  while (drop < ring.length && ring[drop][0] < cutoff) drop++;
  if (drop > 0) ring.splice(0, drop);
}

const PROBE_FAILED = Symbol("probe-failed");
const PROBE_TIMED_OUT = Symbol("probe-timed-out");

/** One bounded node-probe call: its value, or null with the failure noted in `errors`. */
async function boundedCall<T>(fn: () => Promise<T>, label: string, errors: string[]): Promise<T | null> {
  const r = await withTimeout<T | typeof PROBE_FAILED | typeof PROBE_TIMED_OUT>(
    Promise.resolve()
      .then(fn)
      .catch((err: unknown) => {
        errors.push(`${label}: ${errMessage(err)}`);
        return PROBE_FAILED;
      }),
    NODE_PROBE_BUDGET_MS,
    PROBE_TIMED_OUT,
  );
  if (r === PROBE_TIMED_OUT) {
    errors.push(`${label}: no answer within ${NODE_PROBE_BUDGET_MS / 1000}s`);
    return null;
  }
  if (r === PROBE_FAILED) return null;
  return r;
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Task status for a pipeline: done only when live; waiting states are pending, not running. */
function pipelineTaskStatus(p: PipelineSyncMetrics): BackfillTask["status"] {
  if (p.state === "live") return "complete";
  if (p.state === "catching-up" || p.state === "stalled") return "running";
  return "pending";
}

/** A task's total is the tip (else the source head), never below the watermark it is measured against. */
function pipelineTaskTotal(p: PipelineSyncMetrics, watermark: number): number {
  const tip = p.vsTip !== null ? watermark + p.vsTip : p.sourceHead;
  return Math.max(watermark, tip ?? watermark);
}

/**
 * "DEX tail parked — watermark is …" from a pipeline sentence of the form
 * "Parked — …": the label + lower-cased state phrase is the stable headline the
 * ops notifier fingerprints; the numbers follow the dash.
 */
export function pipelineAlertText(label: string, p: PipelineSyncMetrics): string {
  const cut = p.sentence.indexOf(" — ");
  const head = cut >= 0 ? p.sentence.slice(0, cut) : p.sentence;
  const rest = cut >= 0 ? p.sentence.slice(cut + 3) : "";
  const phrase = head.charAt(0).toLowerCase() + head.slice(1);
  const tail = [rest, p.numbers].filter((s): s is string => s !== null && s !== "").join(" · ");
  return tail !== "" ? `${label} ${phrase} — ${tail}` : `${label} ${phrase}`;
}

/**
 * The stale-head critical. The predicate is wall clock alone (the one page
 * that must fire even if state derivation is wrong); the body says what the
 * node itself reports, so a re-executing node reads differently from a dead one.
 */
export function staleHeadMessage(
  headAgeSec: number,
  node: NodeSyncMetrics | null,
  nowMs: number,
  headUnchangedMs: number | null = null,
): string {
  const age = formatHeadAge(headAgeSec);
  const base =
    `CHAIN HEAD IS STALE — the node's newest block is ${age} old. ` +
    `The node has stopped following the chain (check the parent-chain RPC balance/key ` +
    `and the sequencer feed) or the chain halted. Lag figures are meaningless until this clears.`;
  if (node === null) return base;
  if (node.state === "catching-up") {
    const H = node.executedHead !== null ? fmtBlocks(node.executedHead) : "?";
    const T = node.consensusTip !== null ? fmtBlocks(node.consensusTip) : "?";
    let progress: string;
    if (node.netBlocksPerSec !== null && node.netBlocksPerSec > 0 && node.etaToTipSec !== null) {
      progress =
        ` at ${fmtPerSec(node.netBlocksPerSec)} blk/s net, ETA ${fmtDuration(node.etaToTipSec)} → ` +
        `${new Date(nowMs + node.etaToTipSec * 1000).toISOString().slice(0, 16).replace("T", " ")}Z`;
    } else if (node.execBlocksPerSec !== null) {
      progress = `, executing ${fmtPerSec(node.execBlocksPerSec)} blk/s — not closing on the tip`;
    } else {
      progress = ", execution rate not measured yet";
    }
    return (
      `CHAIN HEAD IS STALE — the node's newest block is ${age} old. ` +
      `The node is re-executing history (${H} → ${T}${progress}). ` +
      `Lag figures below are vs the node, not the chain.`
    );
  }
  if (node.state === "frozen") {
    const unmoved = headUnchangedMs !== null ? ` for ${fmtDuration(headUnchangedMs / 1000)}` : "";
    return `${base} Its executed head has not moved${unmoved} — execution halted.`;
  }
  if (node.state === "unreachable") {
    return (
      `CHAIN HEAD IS STALE — the node's newest block is ${age} old and the node is not answering RPC ` +
      `(check the node process and the tunnel). Lag figures are meaningless until this clears.`
    );
  }
  return base;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Resolve `promise` within `ms`, otherwise return `fallback`. Does not cancel the
 * underlying query (pg can't abort from here), but unblocks the dashboard path.
 */
function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(fallback);
    }, ms);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(fallback);
      },
    );
  });
}

/** Rate for alert copy: whole numbers above 1/min, one decimal below. */
function formatPerMin(n: number): string {
  return n >= 1 ? String(Math.round(n)) : n.toFixed(1);
}

/** Stall duration for alert copy, e.g. "4m". */
function formatStallMinutes(ms: number): string {
  return `${Math.max(1, Math.round(ms / 60000))}m`;
}

function formatBytes(n: number): string {
  const units = ["B", "KB", "MB", "GB"];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 && i > 0 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

function sortBackfillTasks(tasks: BackfillTask[]): void {
  const categoryOrder = ["ingestion", "aggregates", "metadata", "launches"];
  const statusOrder: Record<BackfillTask["status"], number> = {
    running: 0,
    failed: 1,
    pending: 2,
    complete: 3,
    skipped: 4,
  };
  tasks.sort((a, b) => {
    const cat = categoryOrder.indexOf(a.category) - categoryOrder.indexOf(b.category);
    if (cat !== 0) return cat;
    return statusOrder[a.status] - statusOrder[b.status];
  });
}
