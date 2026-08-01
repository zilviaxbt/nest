/**
 * War Room DTO — the ONLY shape the browser ever sees.
 *
 * Everything here is whitelist-constructed field by field in lib/warroom/dto.ts
 * from the upstream payloads (ops monitor metrics.json + backend REST). The
 * monitor payload includes backend config — with the keyed RPC URL — so no
 * upstream object may ever be spread or forwarded. Only derived, non-secret
 * values cross this boundary (e.g. `provider: "hosted"`, never the RPC host).
 */

export type RpcProvider = "hosted" | "self-hosted-node";

export type WarRoomAlertLevel = "info" | "warn" | "critical";

/** Backend alert component slugs we recognise; anything else folds to "other". */
export type WarRoomAlertComponent =
  | "indexer"
  | "backfill"
  | "rpc"
  | "api"
  | "process"
  | "data"
  | "monitor"
  | "swap"
  | "traffic"
  | "explorer"
  | "other";

export interface WarRoomAlert {
  level: WarRoomAlertLevel;
  component: WarRoomAlertComponent;
  message: string;
}

/** Per-operation rollup (RPC ops), mirrored from the monitor's OpStats. */
export interface WarRoomOpStat {
  label: string;
  count: number;
  errors: number;
  avgMs: number;
}

export type WarRoomTaskStatus = "pending" | "running" | "complete" | "skipped" | "failed";

/** One backfill / catch-up campaign from the ops monitor. */
export interface WarRoomBackfillTask {
  id: string;
  category: string;
  label: string;
  status: WarRoomTaskStatus;
  /** 0–100 when known; null means indeterminate. */
  progressPercent: number | null;
  detail: string | null;
  etaSec: number | null;
}

export interface WarRoomRpc {
  /** Monitor was reachable and reported RPC stats. */
  reachable: boolean;
  /** Derived label only — the host/URL itself is never forwarded. */
  provider: RpcProvider | null;
  monthlyCapped: boolean;
  callsPerMin: number | null;
  avgMs: number | null;
  totalCalls: number | null;
  totalErrors: number | null;
  rateLimitHits: number | null;
  /** Actual share of the monthly provider cap used so far (may exceed 100). */
  budgetUsedActualPercent: number | null;
  /** Projected 30-day share of the monthly cap at the current rate. */
  projected30dPercent: number | null;
  byOp: WarRoomOpStat[];
}

export interface WarRoomIndexer {
  /** Monitor or backend /stats answered. */
  reachable: boolean;
  chainHead: number | null;
  lastProcessedBlock: number | null;
  blocksBehind: number | null;
  synced: boolean | null;
  blocksPerMin: number | null;
  swapsPerMin: number | null;
  backfillActive: number | null;
  backfillTasks: WarRoomBackfillTask[];
  processCpuPercent: number | null;
  processRssBytes: number | null;
  uptimeSec: number | null;
}

export interface WarRoomExplorer {
  reachable: boolean;
  chainHead: number | null;
  indexedBlock: number | null;
  lag: number | null;
  blockCount: number | null;
  transactionCount: number | null;
  blocksPerMin: number | null;
  receiptsMissing: number | null;
  relationshipsBehind: number | null;
  historyProgressPercent: number | null;
  /** Feature flags from /explorer/health (booleans only). */
  flags: Record<string, boolean>;
}

export interface WarRoomTableCount {
  table: string;
  rows: number;
}

export interface WarRoomStores {
  /** Monitor answered with table counts. */
  reachable: boolean;
  dexBackend: "sqlite" | "postgres" | null;
  explorerBackend: "sqlite" | "postgres" | null;
  dexTables: WarRoomTableCount[];
  explorerTables: WarRoomTableCount[];
  /** On-disk size of the SQLite DEX-meta remnant. */
  sqliteBytes: number | null;
}

export interface WarRoomApi {
  /** Backend REST (:4000) answered /stats or /health. */
  reachable: boolean;
  uptimeSec: number | null;
  tokens: number | null;
  pairs: number | null;
  swaps: number | null;
  nativeUsd: number | null;
  requestsPerMin: number | null;
  avgLatencyMs: number | null;
  totalRequests: number | null;
  totalErrors: number | null;
}

export type WarRoomTrafficPressure = "normal" | "elevated" | "high" | "critical";

export interface WarRoomWeb {
  trafficPerMin: number | null;
  errorRatePercent: number | null;
  pressure: WarRoomTrafficPressure | null;
}

export interface WarRoomSnapshot {
  generatedAt: number;
  chainId: number | null;
  monitorReachable: boolean;
  healthStatus: "healthy" | "degraded" | "unhealthy" | null;
  healthScore: number | null;
  alerts: WarRoomAlert[];
  rpc: WarRoomRpc;
  indexer: WarRoomIndexer;
  explorer: WarRoomExplorer;
  stores: WarRoomStores;
  api: WarRoomApi;
  web: WarRoomWeb;
}
