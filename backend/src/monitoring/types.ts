/**
 * Shapes for the health/usage snapshot the monitoring dashboard renders.
 *
 * These are intentionally plain, JSON-friendly numbers (bytes, seconds,
 * milliseconds) so the browser dashboard can format them however it likes and
 * so the same payload can later be scraped by an external tool if desired.
 */

/** Per-operation rollup (used for both RPC ops and API routes). */
export interface OpStats {
  /** Human label (e.g. "getLogs" or "GET /api/tokens"). */
  label: string;
  /** Total number of calls since startup. */
  count: number;
  /** How many of those failed (RPC error or HTTP >= 500). */
  errors: number;
  /** Mean duration in milliseconds. */
  avgMs: number;
}

export interface RpcMetrics {
  totalCalls: number;
  totalErrors: number;
  /** Failed RPC calls per minute over a rolling 60s window (drives the alert). */
  errorsPerMin: number;
  rateLimitHits: number;
  /** Rate-limit (429) hits per minute over a rolling 60s window (drives the alert). */
  rateLimitHitsPerMin: number;
  /**
   * Deterministic contract reverts (benign probes — pair discovery calls
   * getReserves/slot0 on contracts that may not be pools). Counted in
   * totalCalls, EXCLUDED from totalErrors/errorsPerMin so the failure alert
   * reflects transport/server health only.
   */
  totalReverts: number;
  /** Deterministic reverts per minute over a rolling 60s window. */
  revertsPerMin: number;
  /** Smoothed calls-per-minute over a rolling 60s window. */
  callsPerMin: number;
  /** Mean duration across all RPC calls, ms. */
  avgMs: number;
  /** Calls the FALLBACK endpoint served per minute (rolling 60s; this process only). */
  fallbackCallsPerMin?: number;
  /** Of those, failed calls per minute — the "fallback provider erroring" signal. */
  fallbackErrorsPerMin?: number;
  byOp: OpStats[];
}

/** One process/role's contribution to the aggregate RPC usage counter. */
export interface RpcUsageRoleStat {
  /** Process role that produced these calls ("indexer" | "explorer" | "api" | "all"). */
  role: string;
  /** Persistent cumulative RPC calls attributed to this role (survives restarts). */
  totalCalls: number;
  /** This role's current calls/min (0 when its last report is stale). */
  callsPerMin: number;
  /** When this role last flushed its counter (unix ms). */
  updatedAt: number;
  /** True when the role hasn't reported recently (process likely down). */
  stale: boolean;
}

/**
 * Self-tracked upstream RPC usage, aggregated across every backend process via
 * the shared meta store. Lets the dashboard project consumption against a
 * monthly provider cap (e.g. Dwellir's 25M responses/mo) without depending on
 * the provider's own dashboard. Counts only calls made through the indexing
 * chain client (block/log/receipt ingestion + head polling), not the separate
 * swap-path RPC clients.
 */
export interface RpcUsageMetrics {
  /** When usage tracking first began (unix ms), or null if never recorded. */
  trackingSince: number | null;
  /** Aggregate persistent cumulative calls across all roles since tracking began. */
  totalCalls: number;
  /** Aggregate current calls/min across all non-stale roles. */
  callsPerMin: number;
  /** Projected calls in 24h at the current rate. */
  callsPerDayProjected: number;
  /** Projected calls over 30 days at the current rate. */
  projected30dCalls: number;
  /** Configured monthly provider cap (responses/mo); 0 when uncapped. */
  monthlyCap: number;
  /** projected30dCalls / monthlyCap * 100, or null when uncapped. */
  budgetUsedPercent: number | null;
  /** totalCalls / monthlyCap * 100 — ACTUAL usage so far, or null when uncapped. */
  budgetUsedActualPercent: number | null;
  /** True when an operator offset is aligning the total to the provider's counter. */
  aligned: boolean;
  /** Per-role breakdown, highest total first. */
  roles: RpcUsageRoleStat[];
}

/** One process/role's RPC failover breaker state. */
export interface RpcFailoverRoleStat {
  /** Process role that owns this breaker ("indexer" | "explorer" | "api" | "all"). */
  role: string;
  /** Which endpoint the role is currently serving from. */
  mode: "primary" | "fallback";
  /** Epoch ms when the current mode was entered. */
  since: number;
  /** Breaker trips over the process lifetime. */
  failoverCount: number;
  lastFailoverAt: number | null;
  /** Op + error that tripped the breaker (endpoint URLs never appear here). */
  lastFailoverReason: string | null;
  lastRecoveryAt: number | null;
  /** When this role last flushed its state (unix ms). */
  updatedAt: number;
  /** True when the role hasn't reported recently (process likely down). */
  stale: boolean;
  /** The role's fallback calls are failing in a row: it has no working failover. */
  fallbackErroring: boolean;
  /** Fallback calls failed in a row (0 for a role reporting without the field). */
  consecutiveFallbackFailures: number;
  lastFallbackFailureAt: number | null;
  /** When the role last read both heads for a lag comparison (null: never, or an older build). */
  lastLagProbeAt: number | null;
  /** The heads of that comparison, as one pair. */
  primaryHead: number | null;
  fallbackHead: number | null;
  /** Trips caused by the primary lagging the fallback (0 for a role reporting without the field). */
  lagTripsTotal: number;
  /**
   * The fallback's same-chain check (null for a role reporting without it).
   * Nothing is served from a fallback until "verified"; "mismatch" means it
   * serves another chain and failover is disabled.
   */
  fallbackChainCheck: "unverified" | "verified" | "mismatch" | null;
  /** The chain id the fallback answered, and the one it had to match. */
  fallbackChainId: number | null;
  expectedChainId: number | null;
  /** Trips the breaker wanted and refused because the fallback was not verified. */
  refusedFailovers: number;
  lastRefusedAt: number | null;
  /** The refused trip's reason (scrubbed). */
  lastRefusedReason: string | null;
  /** Block reads handed back to the caller because an endpoint they needed had not reached the block. */
  beyondHeadRefusals: number;
}

/**
 * RPC failover state aggregated across every backend process via the shared
 * meta store (each role runs its own breaker). Drives the "RPC FALLBACK MODE"
 * ops alert; empty roles + configured=false means no fallback endpoint is set
 * and the subsystem is inert.
 */
export interface RpcFailoverMetrics {
  /** Whether a fallback endpoint is configured in THIS (dashboard) process. */
  configured: boolean;
  /** True when any non-stale role is currently serving from the fallback. */
  fallbackActive: boolean;
  /** Per-role breaker state, fallback-mode roles first. */
  roles: RpcFailoverRoleStat[];
}

/** One process/role's fleet-roster report: which box it runs on, which jobs it started. */
export interface RoleRosterEntry {
  role: string;
  /** OS hostname of the machine the process runs on. */
  host: string;
  /** Operator-friendly box name (NEST_BOX_LABEL), hostname when unset. */
  box: string;
  pid: number;
  nodeVersion: string;
  /** Process boot (unix ms). */
  startedAt: number;
  /** Constructor names of every lifecycle component the process started. */
  jobs: string[];
  /**
   * Build contracts the process advertises (RoleRosterReporter's
   * ROLE_CAPABILITIES, e.g. `explorer-storage/2`); empty for a build older
   * than the field. Data only: not rendered.
   */
  capabilities?: string[];
  /** When this role last flushed its report (unix ms). */
  updatedAt: number;
  /** True when the role hasn't reported recently (process likely down). */
  stale: boolean;
}

/**
 * Fleet roster aggregated across every backend process via the shared meta
 * store — the "what runs where" answer since the 2026-08-25 indexer move put
 * the roles on different machines.
 */
export interface RoleRosterMetrics {
  roles: RoleRosterEntry[];
}

export interface ApiMetrics {
  totalRequests: number;
  totalErrors: number;
  /** 5xx responses per minute over a rolling 60s window (drives the alert). */
  errorsPerMin: number;
  /** Smoothed requests-per-minute over a rolling 60s window. */
  requestsPerMin: number;
  avgLatencyMs: number;
  byRoute: OpStats[];
}

export interface ProcessMetrics {
  pid: number;
  nodeVersion: string;
  uptimeSec: number;
  /** Percentage of a single CPU core used by this process (can exceed 100). */
  cpuPercent: number;
  memory: {
    /** Resident set size — the real RAM the process holds. */
    rssBytes: number;
    heapUsedBytes: number;
    heapTotalBytes: number;
    externalBytes: number;
  };
  /** Event-loop delay in ms — how long work waits before Node can run it. */
  eventLoopDelayMs: {
    mean: number;
    max: number;
    p99: number;
  };
}

export interface SystemMetrics {
  platform: string;
  arch: string;
  cpuCount: number;
  cpuModel: string;
  /** 1-minute load average, or null on platforms that don't report it (Windows). */
  loadAvg1: number | null;
  totalMemBytes: number;
  freeMemBytes: number;
  usedMemPercent: number;
}

export interface StorageMetrics {
  databasePath: string;
  /** Total bytes on disk for the DB (main file + WAL + SHM). */
  databaseBytes: number;
  components: {
    mainBytes: number;
    walBytes: number;
    shmBytes: number;
  };
}

export interface DatabaseMetrics {
  tokens: number;
  pairs: number;
  swaps: number;
  launches: number;
  candles: number;
  pairHourly: number;
  tokenListings: number;
  traderStats: number;
  swapArchive: number;
}

export interface IngestionMetrics {
  /** Smoothed swaps/min over a rolling 60s window. */
  swapsPerMin: number;
  /**
   * Smoothed blocks/min over a rolling 60s window — ALL LogPoller loops (live
   * tail + gap replay + history backfill). Not a live-tail signal; see the
   * split rates below.
   */
  blocksPerMin: number;
  /** Live-tail share of blocksPerMin. Optional until the snapshot builder fills it. */
  liveBlocksPerMin?: number;
  /** Gap-replay share of blocksPerMin. */
  replayBlocksPerMin?: number;
  /** Backward history-backfill share of blocksPerMin. */
  historyBlocksPerMin?: number;
  /** When the live tail last committed a range (unix ms), null since boot. */
  lastLiveCommitAt?: number | null;
  /** How much of the last 24h is covered by retained swap data (0–100). */
  swapCoverage24hPercent: number | null;
}

/** What Metrics.ingestionSnapshot() returns: the in-process rolling rates. */
export interface IngestionRateSnapshot {
  swapsPerMin: number;
  /** Sum of the three per-source rates (unchanged meaning from before the split). */
  blocksPerMin: number;
  liveBlocksPerMin: number;
  replayBlocksPerMin: number;
  historyBlocksPerMin: number;
  /** When the live tail last committed a non-empty range (unix ms), null since boot. */
  lastLiveCommitAt: number | null;
}

export interface IndexerMetrics {
  chainId: number | null;
  chainHead: number | null;
  lastProcessedBlock: number | null;
  /** chainHead - lastProcessedBlock, or null if either is unknown. */
  blocksBehind: number | null;
  /** Estimated seconds until caught up (live tail lag). */
  syncEtaSec: number | null;
  /** Estimated seconds until history backfill reaches target floor. */
  backfillEtaSec: number | null;
  /** True when the indexer has effectively caught up to the chain head. */
  synced: boolean | null;
  /** Target floor block for history backfill (head - BACKFILL_BLOCKS). */
  backfillTargetFloor: number | null;
  /** Lowest block reached by the backfill loop (from meta). */
  backfillFloorReached: number | null;
  /** True when history backfill has reached the target floor. */
  backfillComplete: boolean | null;
  /** 0–100 progress through the configured backfill window. */
  backfillProgressPercent: number | null;
  /** Blocks remaining until backfill reaches target floor. */
  backfillBlocksRemaining: number | null;
  /** Mirror of chain.pipelines.dex.state (optional until the builder fills it). */
  state?: PipelineState | null;
  /** Signed: node executed head − watermark (negative = watermark ahead of the node). */
  vsNode?: number | null;
  /** Signed: consensus tip − watermark. */
  vsTip?: number | null;
}

/** One explorer history table as the partition manager last described it. */
export interface ExplorerStorageTableMetrics {
  table: string;
  mode: "plain" | "partitioned" | "missing" | "other";
  /** Attached, not detach-pending leaves. */
  leaves: number;
  runwayBlocks: number | null;
  runwayHours: number | null;
  bytes: number | null;
  /** The next leaf to retire and what holds it, if anything. */
  next: string | null;
  heldBy: string[];
  detachPendingSince: number | null;
  violations: string[];
  staleCheck: { c: number | null; distance: number | null; level: string } | null;
  /** Children of `<t>_tail` (a copy-back in progress): reported only. */
  copyback: string[];
}

/**
 * Explorer Plan A storage, from the partition manager's status record
 * (`monitor:partitions:explorer`, explorer role) and CoreIndexer's
 * `explorer:partition_miss_at` stamp. No catalog read happens here.
 */
export interface ExplorerStorageMetrics {
  /** False when the explorer has never written a record (a build without the manager). */
  reporting: boolean;
  /** The manager's last finished pass (the record's lastPassAt) is younger than EXPLORER_PARTITIONS_STALE_MS. */
  fresh: boolean;
  /** Age of that pass (ms); null without a record. */
  ageMs: number | null;
  /** EXPLORER_PARTITION_MANAGER_ENABLED as the manager reported it. */
  enabled: boolean;
  /** plain: every table plain; partitioned: every table partitioned; mixed: in between (a cutover in progress). */
  mode: "plain" | "partitioned" | "mixed" | "unknown";
  width: number | null;
  tables: ExplorerStorageTableMetrics[];
  /** The last window that failed on a missing partition (unix ms), or null. */
  lastMissAt: number | null;
  lastError: string | null;
  /** One line for the dashboard, beside the explorer-prune switch. Status labels only (proposed copy). */
  line: string;
  /** Signals this state raises (design §7 and amendment A4); healthSummary turns them into alerts. */
  issues: Array<{ level: "critical" | "warn"; message: string }>;
}

/**
 * Bounded history backfill: a one-shot loop that walks BACKWARD from the live
 * window floor down to `head - windowBlocks`, then stops. Distinct from the live
 * tail (which walks forward toward the head).
 */
export interface ExplorerHistoryBackfill {
  /** EXPLORER_HISTORY_BACKFILL_BLOCKS — 0 means the history loop is disabled. */
  windowBlocks: number;
  /** Lowest block the history loop has reached (explorerBackfillFloor meta), or null. */
  floor: number | null;
  /** Target floor to reach = head - windowBlocks, or null when unknown. */
  targetFloor: number | null;
  /** True when floor <= targetFloor (the configured window is fully indexed). */
  complete: boolean | null;
  /** Blocks still to walk down to the target floor. */
  remaining: number | null;
  /** 0–100 progress across the configured history window. */
  progressPercent: number | null;
}

/** Relationship (counterparty graph) aggregation progress vs the live watermark. */
export interface ExplorerRelationshipStatus {
  /** Highest block the aggregator has processed (explorerRelBlock meta), or null. */
  block: number | null;
  /** liveWatermark - block: how far the aggregator trails ingestion. */
  blocksBehind: number | null;
}

/** One recent on-demand address-backfill job for the ops dashboard. */
export interface AddressBackfillRecentJob {
  address: string;
  status: string;
  txsFound: number;
  blocksDone: number;
  blocksTotal: number;
  /** When this entry was last updated (unix ms). */
  at: number;
}

/** On-demand address-history backfill queue health. */
export interface ExplorerAddressBackfill {
  /** EXPLORER_ADDRESS_BACKFILL_ENABLED. */
  enabled: boolean;
  /** Addresses currently waiting in the queue. */
  queueLength: number;
  /** Most recent jobs, newest first (bounded). */
  recent: AddressBackfillRecentJob[];
}

/**
 * Nest Explorer indexing health for the ops dashboard. The Explorer + Nest Maps
 * share one normalized-data pipeline (the CoreIndexer); this surfaces how far it
 * has ingested and how much data it holds. `coreIndexerEnabled` is false when the
 * ingestion engine is switched off (read API can still be enabled).
 */
export interface ExplorerMetrics {
  /** EXPLORER_ENABLED — the read API + services are mounted. */
  enabled: boolean;
  /** EXPLORER_CORE_INDEXER_ENABLED — the ingestion engine is running. */
  coreIndexerEnabled: boolean;
  chainId: number | null;
  chainHead: number | null;
  /** Highest block the explorer indexer has processed (meta watermark). */
  indexedBlock: number | null;
  /** chainHead - indexedBlock, or null when unknown. */
  blocksBehind: number | null;
  /** True when the explorer indexer has effectively caught up to the head. */
  synced: boolean | null;
  /** Timestamp (unix sec) of the newest indexed block, or null. */
  lastIndexedTs: number | null;
  /** Decoder version stamped onto stored logs. */
  decoderVersion: number;
  /**
   * WATERMARK-derived rate (blocks/min) between snapshots. This is a
   * MECHANISM signal: the 2026-08-12 jump-loop kept it looking alive while
   * zero rows landed. Kept for context; health rules must use the outcome
   * fields below.
   */
  blocksPerMin: number | null;
  /**
   * Cumulative live blocks actually COMMITTED by the core indexer (the
   * explorer:ingest:blocks_flushed outcome counter, flushed inside the commit
   * transaction), or null when the counter has never been written.
   */
  ingestBlocksFlushedTotal: number | null;
  /** When the outcome counter was last flushed (unix ms), or null. */
  ingestBlocksFlushedAt: number | null;
  /** OUTCOME-derived ingestion rate (blocks/min) between snapshots, or null. */
  ingestBlocksPerMin: number | null;
  /** 0–100 progress through the configured explorer backfill window. */
  backfillProgressPercent: number | null;
  /** Blocks remaining until the explorer catches up to the head. */
  backfillBlocksRemaining: number | null;
  /** True when the explorer has caught up (no active backfill). */
  backfillComplete: boolean | null;
  /** Estimated seconds until the explorer catches up. */
  backfillEtaSec: number | null;
  /** EXPLORER_RECEIPT_BACKFILL_ENABLED — the gas/fee/status enricher is running. */
  receiptBackfillEnabled: boolean;
  /** Transactions still missing receipt data (gas used / fee / status). */
  receiptsMissing: number;
  /** 0–100 share of transactions that have receipt data, or null when unknown. */
  receiptsEnrichedPercent: number | null;
  /** Storage backend for the normalized explorer tables. */
  dbBackend: "sqlite" | "postgres";
  /** Bounded backward history backfill progress (separate from the live tail). */
  history: ExplorerHistoryBackfill;
  /** Counterparty-graph aggregation progress vs the live watermark. */
  relationships: ExplorerRelationshipStatus;
  /** On-demand address-history backfill queue. */
  addressBackfill: ExplorerAddressBackfill;
  /** Row counts across the normalized explorer tables. */
  counts: {
    blocks: number;
    transactions: number;
    tokenTransfers: number;
    nativeTransfers: number;
    contractCreations: number;
    relationships: number;
  };
  /**
   * Explorer Plan A storage: the partition manager's status record
   * (`monitor:partitions:explorer`), read like the healer's. Absent before
   * the first read and on builds without the manager.
   */
  storage?: ExplorerStorageMetrics | null;
  /** Mirror of chain.pipelines.explorer.state (optional until the builder fills it). */
  state?: PipelineState | null;
  /** Signed: node executed head − watermark (negative = watermark ahead of the node). */
  vsNode?: number | null;
  /** Signed: consensus tip − watermark. */
  vsTip?: number | null;
}

/* ------------------------------------------------------------------------- */
/*  Chain & catch-up: truthful node / pipeline / ledger / source state        */
/* ------------------------------------------------------------------------- */

/** The self-hosted node's own sync state (eth_syncing on the PRIMARY client). */
export type NodeSyncState = "following" | "catching-up" | "frozen" | "unreachable" | "unknown";

/** One ingestion pipeline's position against its source and the tip. */
export type PipelineState =
  | "live"
  | "waiting-on-node"
  | "catching-up"
  | "parked-above-node"
  | "stalled"
  | "off"
  | "unknown";

/** A gap ledger's drain state. */
export type GapLedgerState = "clear" | "draining" | "held" | "blocked-by-node" | "idle" | "unknown";

/** One role's RPC source as its breaker record describes it. */
export type SourceState = "primary" | "fallback" | "reset-by-restart" | "stale";

/** Display tone for a state word ("dim" = no data / not applicable). */
export type ChainTone = "good" | "info" | "warn" | "bad" | "dim";

export interface NodeSyncMetrics {
  state: NodeSyncState;
  /** One plain sentence: what is happening. Shared by alerts, dashboard and warroom. */
  sentence: string;
  /** The numbers behind the sentence, or null when there are none. */
  numbers: string | null;
  /** eth_syncing answered with an object (true), false (false), or not at all (null). */
  syncing: boolean | null;
  /** H — the node's executed head. */
  executedHead: number | null;
  /** T — executionSyncTarget − messageOffset while syncing; H when the node reports synced and its head is fresh; null when unknown. */
  consensusTip: number | null;
  /** consensusMaxMessageCount as reported (sits a constant few above the target). */
  tipRaw: number | null;
  /** True only when T came from an eth_syncing object. */
  tipKnown: boolean;
  /** messageOfLastBlock − blockNum (0 on this chain so far). */
  messageOffset: number | null;
  /** Signed T − H. */
  behindTip: number | null;
  /** Unix seconds of the executed head's block. */
  headTs: number | null;
  headAgeSec: number | null;
  execBlocksPerSec: number | null;
  chainBlocksPerSec: number | null;
  netBlocksPerSec: number | null;
  /** (T − H) / net while net > 0; null when not closing. */
  etaToTipSec: number | null;
  /** When the probe last ran (unix ms). */
  sampledAt: number | null;
  /** Last probe error (must be scrubbed of endpoint URLs before it reaches a snapshot). */
  probeError: string | null;
}

export interface PipelineSyncMetrics {
  id: "dex" | "explorer";
  role: "indexer" | "explorer";
  state: PipelineState;
  sentence: string;
  numbers: string | null;
  /** W — the pipeline's live watermark. */
  watermark: number | null;
  /**
   * S — the head of the endpoint this role reads (node, or the fallback).
   * S, vsNode, vsTip and vsSource are as of the snapshot instant: H and T are
   * the node probe's sample projected at their measured rates, so they can
   * differ from `node.executedHead` / `node.consensusTip` by one probe interval.
   */
  sourceHead: number | null;
  sourceKind: "node" | "fallback" | null;
  /** Signed H − W: negative means the watermark is AHEAD of the node's executed head. */
  vsNode: number | null;
  /** Signed T − W. */
  vsTip: number | null;
  /** max(0, S − W): what the legacy `blocksBehind` now means. */
  vsSource: number | null;
  /** Live-tail commit rate (explorer: the blocks_flushed outcome counter). */
  committedBlocksPerMin: number | null;
  lastCommitAt: number | null;
  /** W + 1 while parked above the node. */
  resumesAtBlock: number | null;
  /** (W − H) / execBlocksPerSec while parked above the node. */
  resumeEtaSec: number | null;
  /** Best evidence of when the watermark was set ahead (the breaker's last trip). */
  parkedSince: number | null;
  /** Breaker trip reason (scrubbed). */
  parkedReason: string | null;
}

export interface GapLedgerMetrics {
  state: GapLedgerState;
  sentence: string;
  numbers: string | null;
  pendingRanges: number | null;
  pendingBlocks: number | null;
  parkedRanges: number | null;
  parkedBlocks: number | null;
  oldestPendingFrom: number | null;
  newestPendingTo: number | null;
  /** Pending blocks at or below the node's executed head. */
  drainableBlocks: number | null;
  /** Pending blocks above the node's executed head — approximate (the aggregate is cached). */
  blockedBlocks: number | null;
  drainBlocksPerMin: number | null;
  etaSec: number | null;
  updatedAt: number | null;
}

/** One replay gate as GapReplayer last saw it. */
export interface ReplayGateMetrics {
  dex: "pass" | "hold";
  dexLag: number | null;
  dexYield: number;
  dexResume: number;
  /** null when no explorer gate is wired into this process. */
  explorer: "pass" | "hold" | "stood-down" | null;
  explorerLag: number | null;
  explorerYield: number;
  explorerResume: number;
  /** Which gate the replayer is blocked in right now, if any. */
  waitingOn: "dex" | "explorer" | null;
  /** Since when it has been blocked in that gate (unix ms). */
  waitingSince: number | null;
  /** Newest gate observation (unix ms). */
  at: number | null;
}

export interface ReplayStatusMetrics {
  /** When this replayer was constructed (unix ms) — the idle clock's origin before any chunk. */
  startedAt: number;
  activeRange: { from: number; to: number } | null;
  chunkFrom: number | null;
  chunkSize: number;
  lastChunkAt: number | null;
  chunksPerMin: number;
  gate: ReplayGateMetrics;
  lastParkAt: number | null;
  /** Raw chunk error that parked a gap — scrub before it leaves the process. */
  lastParkReason: string | null;
  /** The ledger summary the replayer itself last read (each pass and every 5 chunks). */
  backlog: { pendingRanges: number; pendingBlocks: number; parkedRanges: number; at: number } | null;
}

export interface SourceRoleMetrics {
  role: string;
  state: SourceState;
  text: string;
  mode: "primary" | "fallback" | null;
  since: number | null;
  primaryKind: "self-hosted-node" | "hosted" | null;
  primaryHead: number | null;
  fallbackHead: number | null;
  headLagBlocks: number | null;
  probedAt: number | null;
  priorFallback: { since: number; reason: string | null; resetAt: number } | null;
  stale: boolean;
}

/** A recurring UTC window that explains otherwise-alarming shapes. */
export interface KnownWindow {
  id: string;
  /** "HH:MM" UTC, inclusive. */
  fromUtc: string;
  /** "HH:MM" UTC, exclusive. */
  toUtc: string;
  active: boolean;
  note: string;
}

/** The explorer gap healer's own record (written by the explorer role, read here). */
export interface ExplorerHealerMetrics {
  /** The healer's sticky lag gate: false while it yields to the explorer live tail. */
  active: boolean;
  lastLag: number | null;
  range: { from: number; to: number } | null;
  /** Blocks healed since the explorer process started. */
  healedBlocksTotal: number;
  /** Blocks the healer set aside because the node cannot serve them (explorer_blocked_blocks). */
  blockedBlocks: number;
  /** Blocks the fallback RPC has filled, ever. */
  fallbackHealedBlocks: number;
  /** When it last filled one (unix ms); null when never. */
  lastFallbackHealAt: number | null;
  updatedAt: number;
  /** The healer had been silent past the stale line when the record was read (see silentMs). */
  stale: boolean;
  /** Snapshot time − updatedAt. */
  ageMs: number;
  /**
   * Snapshot time − the later of updatedAt and this process's first read of
   * the current run of owed explorer blocks, when the record names no range
   * (the healer re-stamps only while it holds one); otherwise ageMs. The
   * stale line and the "not reporting" warn are judged on it.
   */
  silentMs: number;
}

export interface ChainListingsMetrics {
  lastRunAt: number | null;
  lastOutcome: "ok" | "skipped-no-rate" | "refused-empty" | "error" | null;
  lastOkAt: number | null;
  rows: number | null;
  consecutiveSkips: number;
  nextDueAt: number | null;
}

export interface ChainCatchUpMetrics {
  node: NodeSyncMetrics;
  pipelines: { dex: PipelineSyncMetrics; explorer: PipelineSyncMetrics | null };
  gaps: {
    dex: GapLedgerMetrics;
    explorer: GapLedgerMetrics | null;
    replay: ReplayStatusMetrics | null;
    /** Absent from builds before the healer record; null when the explorer role has not written one. */
    healer?: ExplorerHealerMetrics | null;
  };
  sources: { roles: SourceRoleMetrics[]; anyFallback: boolean; anyReset: boolean };
  listings: ChainListingsMetrics | null;
  windows: KnownWindow[];
  summary: { headline: string; worst: "good" | "info" | "warn" | "bad" };
}

export type BackfillCategory = "ingestion" | "aggregates" | "metadata" | "launches";

export type BackfillStatus = "pending" | "running" | "complete" | "skipped" | "failed";

/** One background backfill / catch-up job surfaced on the dashboard. */
export interface BackfillTask {
  id: string;
  category: BackfillCategory;
  label: string;
  description: string;
  status: BackfillStatus;
  /** 0–100 when known; null means indeterminate (spinner-style bar). */
  progressPercent: number | null;
  current: number | null;
  total: number | null;
  detail: string | null;
  /** Estimated seconds remaining; null when unknown or not running. */
  etaSec: number | null;
}

export interface BackfillMetrics {
  tasks: BackfillTask[];
  /** True when every task is complete or skipped. */
  allComplete: boolean;
  /** Count of tasks still running or pending. */
  activeCount: number;
}

/**
 * Which layer rejected a swap request with a rate limit. `nest-api` is our own
 * per-IP/per-wallet sliding window; `uniswap` is the upstream Trading API (429).
 */
export type SwapOpsLimiter = "nest-api" | "uniswap";

/** The lifecycle outcome a swap-ops event records. */
export type SwapOpsEventKind =
  | "attempt"
  | "success"
  | "failure"
  | "rate_limited"
  /** One HTTP call to the Uniswap Trading API (includes retries). */
  | "upstream_call";

/**
 * A single swap-widget event pushed from the Next.js swap API into Nest Ops.
 *
 * These originate in a DIFFERENT process (the public web app) and are shipped
 * over the private ingest endpoint. Fields are already sanitized on the sender
 * side (wallet addresses truncated, no secrets), but we defensively re-clamp on
 * ingest as well.
 */
export interface SwapOpsEventInput {
  /** Sender timestamp (unix ms). Defaults to receive time when absent. */
  ts?: number;
  kind: SwapOpsEventKind;
  /** Pipeline stage, e.g. "quote", "execute", "approval", "plan_advance", "upstream". */
  stage: string;
  /** API route the event came from, e.g. "/api/swap/quote". */
  route?: string;
  /** Stable machine error code (SwapErrorCode) when kind is failure/rate_limited. */
  code?: string;
  /** HTTP status we returned to the browser. */
  httpStatus?: number;
  /** Upstream provider HTTP status, when known (e.g. Uniswap 429/503). */
  upstreamStatus?: number;
  /** Which layer rate-limited the request (only for rate_limited events). */
  limiter?: SwapOpsLimiter;
  /** Execution provider, e.g. "uniswap". */
  provider?: string;
  /** Route classification, e.g. "SAME_CHAIN" | "CROSS_CHAIN". */
  routeKind?: string;
  /** Request correlation id (also present in server logs). */
  correlationId?: string;
  /** End-to-end handler duration in ms (or upstream round-trip for upstream_call). */
  durationMs?: number;
  /** Already-truncated wallet address (e.g. "0x1234…abcd"). */
  walletAddress?: string;
  /** User-safe message for the live feed. */
  message?: string;
  /** Normalized Uniswap path, e.g. "/quote" or "/plan/:id" (upstream_call). */
  upstreamPath?: string;
  /** HTTP method for the upstream call, e.g. "POST". */
  upstreamMethod?: string;
}

/** A stored swap-ops event (timestamp always resolved). */
export interface SwapOpsEvent extends SwapOpsEventInput {
  ts: number;
}

/** Count for a single error code. */
export interface SwapCodeStat {
  code: string;
  count: number;
}

/** Live Uniswap Trading API call metering (true HTTP RPS toward the key budget). */
export interface SwapUpstreamMetrics {
  /** Configured RPS budget from UNISWAP_API_RPS_LIMIT; 0 = uncapped display. */
  targetRps: number;
  /** Total Uniswap HTTP calls observed since monitor start. */
  callsTotal: number;
  callsOk: number;
  /** Upstream 419/429 responses. */
  callsRateLimited: number;
  /** Non-rate-limit upstream failures / network errors. */
  callsError: number;
  /** Average calls/sec over the rolling 60s window. */
  callsPerSec: number;
  /** Peak 1-second bucket in the rolling window. */
  peakCallsPerSec: number;
  /** callsPerSec / targetRps * 100, or null when uncapped. */
  budgetUsedPercent: number | null;
  /** peakCallsPerSec / targetRps * 100, or null when uncapped. */
  peakBudgetUsedPercent: number | null;
  /** Mean upstream round-trip latency (ms) across all observed calls. */
  avgLatencyMs: number;
  /** Per-path rollup (normalized Uniswap paths). */
  byPath: OpStats[];
  /** Most recent upstream_call events, newest first. */
  recent: SwapOpsEvent[];
}

/**
 * Aggregated swap-widget health for the ops dashboard. Populated from events
 * pushed by the web app; when no events have ever arrived, `connected` is false
 * and the dashboard shows a "waiting for traffic" state.
 */
export interface SwapOpsMetrics {
  /** True once at least one event has been ingested. */
  connected: boolean;
  /** When the most recent event was received (unix ms), or null. */
  lastEventAt: number | null;
  totals: {
    attempts: number;
    successes: number;
    failures: number;
    rateLimited: number;
    rateLimitedNestApi: number;
    rateLimitedUniswap: number;
  };
  rates: {
    attemptsPerMin: number;
    successPerMin: number;
    failuresPerMin: number;
    rateLimitedPerMin: number;
  };
  /** successes / (successes + failures + rateLimited), 0–100, or null if no outcomes. */
  successRatePercent: number | null;
  /** Failure + rate-limit breakdown by error code, most frequent first. */
  byCode: SwapCodeStat[];
  /** Per-stage rollup (count / errors / avg ms). */
  byStage: OpStats[];
  /** Per-route rollup (count / errors / avg ms). */
  byRoute: OpStats[];
  /** Most recent Nest handler events (excludes upstream_call), newest first. */
  recent: SwapOpsEvent[];
  /** Raw Uniswap Trading API HTTP call metering. */
  upstream: SwapUpstreamMetrics;
}

/**
 * Where a traffic event originated. `web` is the public Next.js app (pages +
 * `/api/*`); `nest-api` is this analytics backend's Express REST API.
 */
export type TrafficSource = "web" | "nest-api";

/**
 * Lifecycle of a single request observation.
 * - `hit` — request observed (may lack final status when from edge middleware)
 * - `error` — 4xx/5xx completed response
 * - `rate_limited` — our limiter returned 429
 * - `blocked` — WAF/abuse block (future edge / middleware rules)
 */
export type TrafficEventKind = "hit" | "error" | "rate_limited" | "blocked";

/** Coarse client class derived from User-Agent (no raw UA stored). */
export type TrafficUaClass = "browser" | "bot" | "script" | "unknown";

/**
 * A single site/API traffic observation pushed from Next.js or recorded
 * in-process by the Nest API. IPs are truncated before storage; no cookies,
 * bodies, or query strings are retained.
 */
export interface TrafficEventInput {
  ts?: number;
  source: TrafficSource;
  kind: TrafficEventKind;
  method?: string;
  /** Normalized path, e.g. "/api/tokens/:address" or "/nestmaps". */
  path: string;
  status?: number;
  durationMs?: number;
  /** Truncated client IP (last octet / suffix masked), for top-talker tables. */
  ip?: string;
  uaClass?: TrafficUaClass;
  /** Bytes of request Content-Length when known (abuse sizing). */
  bytesIn?: number;
  message?: string;
}

export interface TrafficEvent extends TrafficEventInput {
  ts: number;
}

/** One client IP's share of recent traffic (truncated). */
export interface TrafficIpStat {
  ip: string;
  count: number;
  /** Share of requests in the current rolling window (0–100). */
  sharePercent: number;
}

/**
 * Aggregated website + Nest API traffic for overload / flood detection.
 * Populated from Next.js ingest + in-process Nest API recording.
 */
export interface TrafficOpsMetrics {
  /** True once at least one event has been ingested. */
  connected: boolean;
  lastEventAt: number | null;
  totals: {
    requests: number;
    errors4xx: number;
    errors5xx: number;
    rateLimited: number;
    blocked: number;
    fromWeb: number;
    fromNestApi: number;
  };
  rates: {
    requestsPerMin: number;
    errorsPerMin: number;
    errors4xxPerMin: number;
    errors5xxPerMin: number;
    rateLimitedPerMin: number;
    blockedPerMin: number;
    /** Approximate distinct truncated IPs seen in the last minute. */
    uniqueIpsPerMin: number;
  };
  /** Dominant talker's share of traffic in the current IP window (0–100). */
  topIpSharePercent: number;
  /** 4xx+5xx / completed responses with status, or null when none. */
  errorRatePercent: number | null;
  pressure: "normal" | "elevated" | "high" | "critical";
  byPath: OpStats[];
  bySource: OpStats[];
  byUaClass: OpStats[];
  topIps: TrafficIpStat[];
  recent: TrafficEvent[];
}

export type AlertLevel = "info" | "warn" | "critical";

/** A single operational alert surfaced on the dashboard. */
export interface Alert {
  level: AlertLevel;
  component: string;
  message: string;
}

export type HealthStatus = "healthy" | "degraded" | "unhealthy";

/** Roll-up health used for the dashboard hero banner. */
export interface HealthSummary {
  status: HealthStatus;
  /** 0–100 score; higher is better. */
  score: number;
  alerts: Alert[];
}

/** Safe, non-secret config the ops dashboard can display. */
export interface ConfigSummary {
  chainId: number | null;
  rpcHost: string;
  apiPort: number;
  monitorPort: number;
  pollIntervalMs: number;
  logChunkSize: number;
  backfillBlocks: number;
  confirmations: number;
  rpcMaxConcurrency: number;
  rpcMaxRps: number;
  swapRetentionHours: number;
  candleRetentionDays: number;
  candleFineRetentionDays: number;
  dexDbBackend: "sqlite" | "postgres";
  launchIndexing: boolean;
  dexFactories: number;
  /**
   * LogPoller's live skip-ahead valve (MAX_LIVE_CATCHUP_BLOCKS): lag beyond
   * this fast-forwards the live cursor (gap recorded for replay). Lag alerting
   * is derived RELATIVE to this — see lagPolicy.ts.
   */
  indexerSkipAheadBlocks: number;
  /** EXPLORER_MAX_LAG_BLOCKS — explorer fast-forward valve (0 = disabled). */
  explorerMaxLagBlocks: number;
  /** EXPLORER_BACKFILL_BLOCKS — explorer cold-start / post-fast-forward window. */
  explorerBackfillBlocks: number;
}

/** On-chain pricing context for the analytics product. */
export interface MarketMetrics {
  nativeUsd: number | null;
}

/** Server sizing guidance derived from live usage. */
export interface CapacityHints {
  suggestedVcpu: number;
  suggestedRamGb: number;
  suggestedDiskGb: number;
  bytesPerSwap: number | null;
  notes: string[];
}

/** A single "highest reached" reading: the peak value and when it occurred. */
export interface PeakSample {
  /** The highest value observed since tracking began. */
  value: number;
  /** When that peak was reached (unix ms), or 0 if never observed. */
  at: number;
}

/**
 * One CPU "spike episode": a contiguous stretch where process CPU stayed above
 * the elevated threshold (the kind of burst that spins up the fans and makes the
 * capacity planner jump from 1 toward 4 vCPU). Values are the peaks reached
 * during the episode.
 */
export interface SpikeEvent {
  /** When CPU first crossed the elevated threshold (unix ms). */
  ts: number;
  /** When CPU dropped back below the threshold (unix ms). */
  endedTs: number;
  /** How long CPU stayed elevated (ms). */
  durationMs: number;
  /** Peak process CPU% during the episode (% of one core). */
  cpuPercent: number;
  /** Peak resident memory during the episode (bytes). */
  rssBytes: number;
  /** Peak host RAM usage during the episode (0–100). */
  hostRamPercent: number;
  /** Peak event-loop p99 delay during the episode (ms). */
  loopP99Ms: number;
  /** Highest vCPU the capacity planner recommended during the episode. */
  suggestedVcpu: number;
}

/**
 * All-time (since tracking began) usage peaks plus a log of recent CPU spikes.
 * Peaks are sampled at the probe's cadence (every ~2s) so short bursts between
 * dashboard polls are still captured, and they survive restarts (persisted).
 */
export interface PeakMetrics {
  /** When peak tracking began / was first recorded (unix ms). */
  since: number;
  /** Highest process CPU% ever reached. */
  cpuPercent: PeakSample;
  /** Highest resident memory (RSS) ever reached, in bytes. */
  rssBytes: PeakSample;
  /** Highest host RAM usage ever reached (0–100). */
  hostRamPercent: PeakSample;
  /** Highest event-loop p99 delay ever reached (ms). */
  loopP99Ms: PeakSample;
  /** Highest vCPU the capacity planner has ever recommended. */
  suggestedVcpu: PeakSample;
  /** Most recent CPU spike episodes, newest first (bounded). */
  recentSpikes: SpikeEvent[];
}

/** A single time-series point stored for dashboard chart history. */
export interface MetricsHistoryPoint {
  ts: number;
  healthScore: number;
  cpuPercent: number;
  rssMb: number;
  loopP99Ms: number;
  rpcPerMin: number;
  apiPerMin: number;
  swapsPerMin: number;
  blocksPerMin: number;
  dbMb: number;
  blocksBehind: number | null;
  /** Swap-widget attempts/min at sample time (web app, not on-chain ingestion). */
  swapAttemptsPerMin: number;
  /** Swap-widget failures/min at sample time. */
  swapFailuresPerMin: number;
  /** Swap-widget rate-limit hits/min at sample time. */
  swapRateLimitedPerMin: number;
  /** Site + Nest API requests/min at sample time. */
  trafficReqPerMin: number;
  /** Site + Nest API 4xx+5xx/min at sample time. */
  trafficErrPerMin: number;
  /** Distinct truncated IPs in the last minute. */
  trafficUniqueIpsPerMin: number;
  /** Top talker share of traffic (0–100). */
  trafficTopIpSharePercent: number;
  /** Treasury total value (USD) at sample time, or null if not tracked. */
  treasuryTotalUsd: number | null;
  /** Treasury native (ETH) value (USD) at sample time, or null. */
  treasuryNativeUsd: number | null;
  /** Treasury $NEST value (USD) at sample time, or null. */
  treasuryNestUsd: number | null;
  /** Node executed head H (null before the chain-state columns existed or when unsampled). */
  nodeExecHead: number | null;
  /** Consensus tip T. */
  chainTip: number | null;
  /** Age of the node's newest block, seconds. */
  headAgeSec: number | null;
  dexWatermark: number | null;
  explorerWatermark: number | null;
  /** Signed T − H. */
  behindTip: number | null;
  /** DEX gap ledger: pending blocks owed. */
  gapPendingBlocks: number | null;
  /** Explorer gap ledger: blocks owed. */
  explorerGapBlocks: number | null;
  /** Live-tail share of blocksPerMin. */
  liveBlocksPerMin: number | null;
  /** Gap-replay share of blocksPerMin. */
  replayBlocksPerMin: number | null;
}

export interface MetricsHistoryResponse {
  hours: number;
  intervalSec: number;
  retentionDays: number;
  points: MetricsHistoryPoint[];
  /** The recurring known windows (static definitions) for chart shading. */
  windows: Array<Pick<KnownWindow, "id" | "fromUtc" | "toUtc" | "note">>;
}

/** One asset held by the treasury, valued in USD. */
export interface TreasuryAssetMetrics {
  symbol: string;
  /** Human-readable balance. */
  balance: number;
  /** Base-unit integer string (wei-like). */
  balanceRaw: string;
  /** Unit price in USD, or null if unavailable. */
  priceUsd: number | null;
  /** balance * priceUsd, or null if unknown. */
  valueUsd: number | null;
}

/** Treasury wallet holdings tracked for the ops dashboard. */
export interface TreasuryMetrics {
  /** Whether treasury tracking is configured (address present). */
  enabled: boolean;
  /** The tracked treasury address, or null when disabled. */
  address: string | null;
  /** When balances were last refreshed from chain (unix ms), or null. */
  lastRefreshAt: number | null;
  /** Last refresh error message, if the most recent poll failed. */
  lastError: string | null;
  /** Native (ETH) holding. */
  native: TreasuryAssetMetrics;
  /** $NEST holding (zeroed when no token configured). */
  nest: TreasuryAssetMetrics;
  /** Combined USD value of tracked assets, or null if none could be valued. */
  totalUsd: number | null;
}

/** The complete snapshot returned by `GET /metrics.json`. */
export interface MetricsSnapshot {
  /** When this snapshot was BUILT (unix ms) — not when it was served. */
  timestamp: number;
  /**
   * Serve-time stamps, added at the cache return site (MetricsService.snapshot),
   * never at build. The 2026-08-20 lesson: the stale-while-revalidate cache
   * served a frozen snapshot for 17.8h while dashboards read green — the cache
   * must confess its own age, because every surface downstream trusts it.
   */
  snapshotAgeMs?: number;
  /** True when the served copy is older than the staleness budget (a critical
   * "snapshot is STALE" alert is injected into `health` alongside this). */
  stale?: boolean;
  health: HealthSummary;
  config: ConfigSummary;
  market: MarketMetrics;
  capacity: CapacityHints;
  /** All-time usage peaks + recent CPU spike log. */
  peaks: PeakMetrics;
  process: ProcessMetrics;
  system: SystemMetrics;
  storage: StorageMetrics;
  database: DatabaseMetrics;
  indexer: IndexerMetrics;
  ingestion: IngestionMetrics;
  backfill: BackfillMetrics;
  /** Nest Explorer / Nest Maps normalized-data indexing health. */
  explorer: ExplorerMetrics;
  /**
   * Node / pipeline / gap-ledger / source state against the node's executed
   * head and the consensus tip. Optional: builds before the chain-state
   * snapshot work (and older cached snapshots) carry none.
   */
  chain?: ChainCatchUpMetrics;
  rpc: RpcMetrics;
  /** Self-tracked upstream RPC usage vs the monthly provider cap. */
  rpcUsage: RpcUsageMetrics;
  /** Cross-process RPC failover breaker state ("RPC FALLBACK MODE" alert). */
  rpcFailover: RpcFailoverMetrics;
  /** Fleet roster: which box each role runs on + the jobs it started. */
  roster: RoleRosterMetrics;
  api: ApiMetrics;
  /** Swap-widget operations pushed from the public web app. */
  swapOps: SwapOpsMetrics;
  /** Website + Nest API traffic (volume, IPs, flood signals). */
  trafficOps: TrafficOpsMetrics;
  /** Treasury wallet holdings (native + $NEST), valued in USD. */
  treasury: TreasuryMetrics;
}
