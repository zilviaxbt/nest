import type { IChainClient, ILogger, IRepositories } from "../interfaces";
import type { IExplorerRepositories } from "../database/repositories/explorer";
import {
  EXPLORER_DECODER_VERSION,
  META_EXPLORER_BACKFILL_FLOOR,
  META_EXPLORER_INGEST_BLOCKS,
  META_EXPLORER_LAST_BLOCK,
  type ExplorerIngestCounter,
} from "../indexers/core/CoreIndexer";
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
import { CounterRateTracker } from "./counterRate";
import {
  INGEST_STALL_MIN_GAP_BLOCKS,
  INGEST_STALL_MS,
  OutcomeStallTracker,
} from "./ingestOutcome";
import { explorerLagThresholds, indexerLagThresholds } from "./lagPolicy";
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
  ConfigSummary,
  DatabaseMetrics,
  ExplorerAddressBackfill,
  ExplorerHistoryBackfill,
  ExplorerMetrics,
  ExplorerRelationshipStatus,
  HealthStatus,
  HealthSummary,
  IndexerMetrics,
  MetricsSnapshot,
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
 * Time in fallback mode past which RPC FALLBACK MODE stops being a warn and
 * pages (owner ruling O6, bracketed default "15 min"): paging is critical-only,
 * and a primary that stays down spends the hosted provider's monthly quota.
 */
export const RPC_FALLBACK_PERSIST_MS = 15 * 60_000;

/**
 * The RPC failover rules over the per-role breaker reports. Stale reports are
 * ignored (a dead process says nothing about its endpoints); `since` is the
 * reporting process's clock and restarts with that process. Alert wording is
 * an owner-ruling default — O6 fixes the tiers and the 15 min, not the copy.
 */
export function rpcFailoverAlerts(
  failover: RpcFailoverMetrics,
  nowMs: number,
): { alerts: Alert[]; penalty: number } {
  const alerts: Alert[] = [];
  let penalty = 0;
  const live = failover.roles.filter((r) => !r.stale);

  const onFallback = live.filter((r) => r.mode === "fallback");
  if (onFallback.length > 0) {
    const affected = onFallback.map((r) => r.role).join(", ");
    const longestMs = Math.max(...onFallback.map((r) => nowMs - r.since));
    if (longestMs >= RPC_FALLBACK_PERSIST_MS) {
      alerts.push({
        level: "critical",
        component: "rpc",
        message:
          `RPC FALLBACK MODE PERSISTING — ${affected} serving from the secondary endpoint for ` +
          `${formatHeadAge(longestMs / 1000)} (primary unhealthy past ${RPC_FALLBACK_PERSIST_MS / 60_000} min; ` +
          `the hosted provider's quota is being spent)`,
      });
    } else {
      // Degraded-by-redundancy while the trip is fresh: the product is up on the secondary.
      alerts.push({
        level: "warn",
        component: "rpc",
        message: `RPC FALLBACK MODE — ${affected} serving from the secondary endpoint (primary unhealthy)`,
      });
    }
    penalty += 25;
  }

  const erroring = live.filter((r) => r.fallbackErroring);
  if (erroring.length > 0) {
    const affected = erroring.map((r) => r.role).join(", ");
    const failures = Math.max(...erroring.map((r) => r.consecutiveFallbackFailures));
    const stranded = erroring.some((r) => r.mode === "fallback");
    alerts.push({
      level: "critical",
      component: "rpc",
      message:
        `RPC FALLBACK PROVIDER ERRORING — ${affected}: ${failures.toLocaleString()} consecutive failed calls ` +
        `on the secondary endpoint, ${stranded ? "which is the only one serving" : "so a failover would not hold"} ` +
        `(check the fallback key, plan and quota)`,
    });
    penalty += 25;
  }

  return { alerts, penalty };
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
  private readonly countJobs = new Map<string, CountJob>();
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
  ) {
    this.logger = logger.child("metrics");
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
    const indexer = await this.indexerMetrics(chainHead, ingestion.blocksPerMin);
    const rpc = this.metrics.rpcSnapshot();
    const api = this.metrics.apiSnapshot();
    const ingestionMetrics = {
      swapsPerMin: ingestion.swapsPerMin,
      blocksPerMin: ingestion.blocksPerMin,
      swapCoverage24hPercent: this.lastSnapshot?.ingestion.swapCoverage24hPercent ?? null,
    };
    const explorer = this.emptyExplorerMetrics(chainHead);
    const config = this.configSummary();
    const capacity = this.capacityHints(process, system, storage, database.swaps);
    const peaks = this.peakTracker.snapshot();
    const swapOps = this.swapOps.snapshot();
    const trafficOps = this.trafficOps.snapshot();
    const treasury = this.treasury.snapshot();
    const rpcFailover =
      this.lastSnapshot?.rpcFailover ??
      ({
        configured: this.config.rpcFallback.url !== undefined,
        fallbackActive: false,
        roles: [],
      } satisfies RpcFailoverMetrics);
    const roster = this.lastSnapshot?.roster ?? { roles: [] };
    const health = this.healthSummary(indexer, ingestionMetrics, rpc, api, process, swapOps, trafficOps, rpcFailover, explorer);
    health.alerts = [
      {
        level: "info",
        component: "monitor",
        message: "Metrics warming up — row counts still loading",
      },
      ...health.alerts,
    ];
    if (health.status === "healthy") health.status = "degraded";
    const backfill = await this.backfillMetrics(indexer, database, explorer);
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
    const indexer = await this.indexerMetrics(chainHead, ingestion.blocksPerMin);
    const rpc = this.metrics.rpcSnapshot();
    const api = this.metrics.apiSnapshot();
    const [rpcUsage, rpcFailover, roster, swapCoverage24hPercent, nativeUsd, explorer] = await Promise.all([
      this.rpcUsage(),
      this.rpcFailover(),
      this.roleRoster(),
      this.swapCoverage24hPercent(),
      withTimeout(this.price.getNativeUsd(), COUNT_TIMEOUT_MS, this.lastSnapshot?.market.nativeUsd ?? null),
      this.explorerMetrics(chainHead),
    ]);
    const ingestionMetrics = {
      swapsPerMin: ingestion.swapsPerMin,
      blocksPerMin: ingestion.blocksPerMin,
      swapCoverage24hPercent,
    };
    const market = { nativeUsd };
    const config = this.configSummary();
    const capacity = this.capacityHints(process, system, storage, database.swaps);
    const peaks = this.peakTracker.snapshot();
    const swapOps = this.swapOps.snapshot();
    const trafficOps = this.trafficOps.snapshot();
    const treasury = this.treasury.snapshot();
    const health = this.healthSummary(indexer, ingestionMetrics, rpc, api, process, swapOps, trafficOps, rpcFailover, explorer);
    const backfill = await this.backfillMetrics(indexer, database, explorer);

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
  private async timedCount(
    key: string,
    fn: () => Promise<number>,
    fallback: number,
  ): Promise<number> {
    const existing = this.countJobs.get(key);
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
    const confirmations = this.config.indexer.confirmations;
    const target = chainHead != null ? Math.max(0, chainHead - confirmations) : null;

    let blocksBehind: number | null = null;
    let synced: boolean | null = null;
    if (chainHead != null && indexedBlock != null) {
      blocksBehind = Math.max(0, chainHead - indexedBlock);
      synced = blocksBehind <= confirmations + 5;
    }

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

    let backfillProgressPercent: number | null = null;
    let backfillBlocksRemaining: number | null = null;
    let backfillComplete: boolean | null = null;
    let backfillEtaSec: number | null = null;
    if (cfg.coreIndexerEnabled && chainHead != null && target != null) {
      if (indexedBlock == null) {
        backfillComplete = false;
        backfillProgressPercent = 0;
        backfillBlocksRemaining = Math.min(cfg.backfillBlocks, target);
      } else if (synced === true) {
        backfillComplete = true;
        backfillProgressPercent = 100;
        backfillBlocksRemaining = 0;
      } else {
        backfillComplete = false;
        backfillBlocksRemaining = Math.max(0, target - indexedBlock);
        // Progress across the operational catch-up band the indexer lives within:
        // [head - band, head]. Being `band` behind head = 0%, caught up = 100%.
        // The band is the lag tolerance (maxLagBlocks) beyond which the safety
        // valve fast-forwards, falling back to the cold-start window. The old
        // formula measured only the last `backfillBlocks` and so pinned at 0%
        // whenever the indexer fell further behind than that window.
        const band = Math.max(1, cfg.maxLagBlocks > 0 ? cfg.maxLagBlocks : cfg.backfillBlocks);
        const behind = Math.max(0, target - indexedBlock);
        backfillProgressPercent = Math.max(0, Math.min(100, ((band - behind) / band) * 100));
        if (backfillBlocksRemaining > 0 && blocksPerMin != null && blocksPerMin > 0.1) {
          backfillEtaSec = Math.round((backfillBlocksRemaining / blocksPerMin) * 60);
        }
      }
    }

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
      blocksBehind,
      synced,
      lastIndexedTs,
      decoderVersion: EXPLORER_DECODER_VERSION,
      blocksPerMin,
      ingestBlocksFlushedTotal,
      ingestBlocksFlushedAt,
      ingestBlocksPerMin,
      backfillProgressPercent,
      backfillBlocksRemaining,
      backfillComplete,
      backfillEtaSec,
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
  private explorerBackfillTask(explorer: ExplorerMetrics): BackfillTask {
    const status: BackfillTask["status"] =
      explorer.indexedBlock == null ? "pending" : explorer.synced ? "complete" : "running";
    return {
      ...TASK_DEFS["explorer-ingestion"],
      id: "explorer-ingestion",
      status,
      progressPercent: explorer.synced ? 100 : explorer.backfillProgressPercent,
      current: explorer.indexedBlock,
      total: explorer.chainHead,
      detail:
        explorer.indexedBlock == null
          ? "Waiting for first indexed block"
          : explorer.synced
            ? "Caught up to chain head"
            : explorer.blocksBehind != null
              ? `${explorer.blocksBehind.toLocaleString()} blocks behind head`
              : null,
      etaSec: explorer.backfillEtaSec,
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
  ): Promise<BackfillMetrics> {
    await this.seedCompletedFromMeta(database);

    const chainEta = this.chainIngestionEtaSec(indexer);
    const chainTask: BackfillTask = {
      ...TASK_DEFS["chain-ingestion"],
      id: "chain-ingestion",
      status:
        indexer.backfillComplete && indexer.synced
          ? "complete"
          : indexer.backfillProgressPercent != null || indexer.synced === false
            ? "running"
            : "pending",
      progressPercent: indexer.backfillComplete
        ? indexer.synced
          ? 100
          : null
        : indexer.backfillProgressPercent,
      current: indexer.backfillFloorReached,
      total: indexer.chainHead,
      detail:
        indexer.backfillComplete
          ? indexer.synced
            ? "History window fully indexed"
            : indexer.blocksBehind != null
              ? `${indexer.blocksBehind.toLocaleString()} blocks behind head`
              : "Catching up to chain head"
          : indexer.backfillBlocksRemaining != null
            ? `${indexer.backfillBlocksRemaining.toLocaleString()} blocks remaining`
            : null,
      etaSec: chainEta,
    };

    // Explorer full-block ingestion only appears as a pipeline job when its
    // engine is enabled — otherwise there is genuinely no backfill to show.
    const extras: BackfillTask[] = [chainTask];
    if (explorer.coreIndexerEnabled) {
      extras.push(this.explorerBackfillTask(explorer));
      if (explorer.receiptBackfillEnabled) extras.push(this.receiptBackfillTask(explorer));
    }

    const tasks = this.backfillTracker.snapshot(extras);
    this.ensureDerivedTasks(tasks, database);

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
  private ensureDerivedTasks(tasks: BackfillTask[], database: DatabaseMetrics): void {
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
      tasks.push({
        id: "token-listings",
        ...def,
        status,
        progressPercent: status === "complete" ? 100 : null,
        current: null,
        total: null,
        detail,
        etaSec: null,
      });
    }

    sortBackfillTasks(tasks);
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
    let rpcHost = this.config.rpcUrl;
    try {
      rpcHost = new URL(this.config.rpcUrl).host;
    } catch {
      // keep raw string if not a valid URL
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
  ): HealthSummary {
    const alerts: Alert[] = [];
    let score = 100;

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
      const headAgeSec = Math.floor(Date.now() / 1000) - this.cachedHeadTs;
      if (headAgeSec > CHAIN_HEAD_STALE_SEC) {
        alerts.push({
          level: "critical",
          component: "rpc",
          message:
            `CHAIN HEAD IS STALE — the node's newest block is ${formatHeadAge(headAgeSec)} old. ` +
            `The node has stopped following the chain (check the parent-chain RPC balance/key ` +
            `and the sequencer feed) or the chain halted. Lag figures are meaningless until this clears.`,
        });
        score -= 40;
      }
    }

    const failover = rpcFailoverAlerts(rpcFailover, Date.now());
    alerts.push(...failover.alerts);
    score -= failover.penalty;

    // Lag alerting is CONFIG-RELATIVE (see lagPolicy.ts): lag inside the band
    // the skip-ahead valve is designed to hold is healthy, warn means outside
    // the band, and critical means the valve is demonstrably losing — not that
    // one dense window peaked the sawtooth.
    const ixLag = indexerLagThresholds(MAX_LIVE_CATCHUP_BLOCKS);
    if (indexer.synced === false) {
      const behind = indexer.blocksBehind ?? 0;
      if (behind > ixLag.alertBlocks) {
        alerts.push({
          level: "critical",
          component: "indexer",
          message:
            `Indexer is ${behind.toLocaleString()} blocks behind head — ` +
            `far past the ${MAX_LIVE_CATCHUP_BLOCKS.toLocaleString()}-block skip-ahead valve (self-healing is losing)`,
        });
        score -= 35;
      } else if (behind > ixLag.warnBlocks) {
        alerts.push({
          level: "warn",
          component: "indexer",
          message:
            `Indexer is ${behind.toLocaleString()} blocks behind head ` +
            `(skip-ahead valve fires at ${MAX_LIVE_CATCHUP_BLOCKS.toLocaleString()})`,
        });
        score -= 15;
      }
    }

    // Explorer lag, same philosophy: after a fast-forward the designed band is
    // maxLagBlocks + backfillBlocks behind — sitting in it is healthy.
    if (explorer.coreIndexerEnabled && explorer.synced === false && explorer.blocksBehind != null) {
      const exLag = explorerLagThresholds(
        this.config.explorer.maxLagBlocks,
        this.config.explorer.backfillBlocks,
      );
      if (explorer.blocksBehind > exLag.alertBlocks) {
        alerts.push({
          level: "critical",
          component: "explorer",
          message:
            `Explorer is ${explorer.blocksBehind.toLocaleString()} blocks behind head — ` +
            `multiples past its fast-forward band (self-healing is losing)`,
        });
        score -= 25;
      } else if (explorer.blocksBehind > exLag.warnBlocks) {
        alerts.push({
          level: "warn",
          component: "explorer",
          message:
            `Explorer is ${explorer.blocksBehind.toLocaleString()} blocks behind head — ` +
            `outside its designed catch-up band`,
        });
        score -= 10;
      }
    }

    // INGESTION-OUTCOME rules (2026-08-12 incident). Lag alerting above judges
    // the WATERMARK, and the watermark can lie: the jump-loop rode head−5000
    // for ~a day with zero rows landing and everything green. These rules
    // require the outcome — blocks actually committed — and go critical when
    // the outcome counter sits frozen while the head-gap says there is work.
    const nowMs = Date.now();
    const exStalledMs = this.explorerIngestStall.observeCounter(
      explorer.coreIndexerEnabled ? explorer.ingestBlocksFlushedTotal : null,
      nowMs,
    );
    if (
      exStalledMs != null &&
      exStalledMs >= INGEST_STALL_MS &&
      explorer.blocksBehind != null &&
      explorer.blocksBehind > INGEST_STALL_MIN_GAP_BLOCKS
    ) {
      alerts.push({
        level: "critical",
        component: "explorer",
        message:
          `Explorer ingestion stopped — no blocks committed in ${formatStallMinutes(exStalledMs)} ` +
          `while ${explorer.blocksBehind.toLocaleString()} blocks behind head ` +
          `(watermark motion is not ingestion)`,
      });
      score -= 35;
    }
    // Symmetric rule for the DEX pipeline: ingestion.blocksPerMin is already
    // outcome-based (LogPoller records blocks it actually processed, in this
    // process), but nothing alerted when it flatlined while lag grew.
    const dexStalledMs = this.dexIngestStall.observeMovement(ingestion.blocksPerMin > 0, nowMs);
    if (
      dexStalledMs >= INGEST_STALL_MS &&
      indexer.blocksBehind != null &&
      indexer.blocksBehind > INGEST_STALL_MIN_GAP_BLOCKS
    ) {
      alerts.push({
        level: "critical",
        component: "indexer",
        message:
          `DEX ingestion stopped — 0 blocks/min for ${formatStallMinutes(dexStalledMs)} ` +
          `while ${indexer.blocksBehind.toLocaleString()} blocks behind head`,
      });
      score -= 35;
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

  private async indexerMetrics(chainHead: number | null, blocksPerMin: number): Promise<IndexerMetrics> {
    const lastProcessedBlock = (await this.repositories.meta.getNumber(META_LAST_BLOCK)) ?? null;
    const backfillFloorReached = (await this.repositories.meta.getNumber(META_BACKFILL_FLOOR)) ?? null;
    const backfillTargetFloor =
      chainHead !== null ? Math.max(0, chainHead - this.config.indexer.backfillBlocks) : null;

    let blocksBehind: number | null = null;
    let synced: boolean | null = null;
    let syncEtaSec: number | null = null;

    if (chainHead !== null && lastProcessedBlock !== null) {
      blocksBehind = Math.max(0, chainHead - lastProcessedBlock);
      synced = blocksBehind <= this.config.indexer.confirmations + 5;
      if (!synced && blocksBehind > 0 && blocksPerMin > 0.1) {
        syncEtaSec = Math.round((blocksBehind / blocksPerMin) * 60);
      }
    }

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
        lastFailoverReason: rec.lastFailoverReason ?? null,
        lastRecoveryAt: rec.lastRecoveryAt ?? null,
        updatedAt: rec.updatedAt,
        stale: now - rec.updatedAt > RPC_FAILOVER_STALE_MS,
        fallbackErroring: rec.fallbackErroring === true,
        consecutiveFallbackFailures:
          typeof rec.consecutiveFallbackFailures === "number" ? rec.consecutiveFallbackFailures : 0,
        lastFallbackFailureAt:
          typeof rec.lastFallbackFailureAt === "number" ? rec.lastFallbackFailureAt : null,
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
}

interface CountJob {
  at: number;
  value: number;
  inflight?: Promise<number>;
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
