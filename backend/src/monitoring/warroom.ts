/**
 * War Room payload builder — shapes MetricsService's in-process snapshot into
 * the small JSON the /warroom map polls (GET /warroom.json), and derives the
 * per-node health tints the page paints.
 *
 * Ported from the web app's lib/warroom (health.ts + dto.ts) when the map moved
 * to :9090 where internal tools live. Lag thresholds mirror MetricsService's own
 * alerting (warn past 100 blocks behind, critical past 5000) so the map never
 * disagrees with the ops dashboard about what "lagging" means.
 *
 * SECURITY, ABSOLUTE: the snapshot's `config.rpcHost` normally carries just the
 * RPC host, but it falls back to the RAW (keyed) RPC URL when URL parsing fails
 * upstream. This payload is whitelist-constructed field by field — no snapshot
 * object is ever spread — the RPC endpoint is reduced to a derived provider
 * label, and every forwarded string is scrubbed of URL-shaped substrings plus
 * every secret-adjacent term. Teammates' browsers must never cache credentials.
 */

import type { AlertLevel, BackfillStatus, MetricsSnapshot } from "./types";

/* --------------------------------- types ----------------------------------- */

export type RpcProvider = "hosted" | "self-hosted-node";

export type NodeStatus = "ok" | "warn" | "alert" | "down" | "standby";

export type WarRoomNodeId =
  | "rpc"
  | "archive"
  | "indexer"
  | "explorer"
  | "postgres"
  | "sqlite"
  | "redis"
  | "api"
  | "web"
  | "browser";

export const WARROOM_NODE_IDS: readonly WarRoomNodeId[] = [
  "rpc",
  "archive",
  "indexer",
  "explorer",
  "postgres",
  "sqlite",
  "redis",
  "api",
  "web",
  "browser",
];

export const LAG_WARN_BLOCKS = 100;
export const LAG_ALERT_BLOCKS = 5000;

/** RPC budget share (actual, %) that earns a warning tint. */
export const RPC_BUDGET_WARN_PERCENT = 80;

export interface WarRoomAlert {
  level: AlertLevel;
  component: string;
  message: string;
}

export interface WarRoomOpStat {
  label: string;
  count: number;
  errors: number;
  avgMs: number;
}

export interface WarRoomTask {
  id: string;
  category: string;
  label: string;
  status: BackfillStatus;
  progressPercent: number | null;
  detail: string | null;
  etaSec: number | null;
}

export interface WarRoomTableCount {
  table: string;
  rows: number;
}

/** The data half of the payload — numbers for the cards and the detail panel. */
export interface WarRoomData {
  chainId: number | null;
  /** Derived label only — the RPC host/URL itself never leaves this module. */
  provider: RpcProvider;
  health: { status: "healthy" | "degraded" | "unhealthy"; score: number };
  alerts: WarRoomAlert[];
  rpc: {
    callsPerMin: number;
    avgMs: number;
    totalCalls: number;
    totalErrors: number;
    rateLimitHits: number;
    monthlyCapped: boolean;
    budgetUsedActualPercent: number | null;
    projected30dPercent: number | null;
    byOp: WarRoomOpStat[];
  };
  indexer: {
    chainHead: number | null;
    lastProcessedBlock: number | null;
    blocksBehind: number | null;
    synced: boolean | null;
    blocksPerMin: number;
    swapsPerMin: number;
    backfillActive: number;
    backfillTasks: WarRoomTask[];
    cpuPercent: number;
    rssBytes: number;
    uptimeSec: number;
  };
  explorer: {
    enabled: boolean;
    coreIndexerEnabled: boolean;
    chainHead: number | null;
    indexedBlock: number | null;
    lag: number | null;
    blocksPerMin: number | null;
    receiptsMissing: number;
    receiptsEnrichedPercent: number | null;
    relationshipsBehind: number | null;
    historyProgressPercent: number | null;
    addressQueueLength: number;
    dbBackend: "sqlite" | "postgres";
    counts: {
      blocks: number;
      transactions: number;
      tokenTransfers: number;
      nativeTransfers: number;
      contractCreations: number;
      relationships: number;
    };
  };
  stores: {
    dexBackend: "sqlite" | "postgres";
    explorerBackend: "sqlite" | "postgres";
    dexTables: WarRoomTableCount[];
    explorerTables: WarRoomTableCount[];
    sqliteBytes: number;
  };
  api: {
    requestsPerMin: number;
    avgLatencyMs: number;
    totalRequests: number;
    totalErrors: number;
    tokens: number;
    pairs: number;
    swaps: number;
    nativeUsd: number | null;
  };
  web: {
    connected: boolean;
    trafficPerMin: number;
    errorRatePercent: number | null;
    pressure: "normal" | "elevated" | "high" | "critical";
    uniqueIpsPerMin: number;
    swapAttemptsPerMin: number;
    swapSuccessRatePercent: number | null;
  };
}

export interface WarRoomNodeState {
  status: NodeStatus;
  statusText: string;
  alerts: Array<{ level: AlertLevel; message: string }>;
}

export interface WarRoomEdgeFlag {
  id: string;
  active: boolean;
}

/** The complete shape GET /warroom.json returns. */
export interface WarRoomPayload extends WarRoomData {
  generatedAt: number;
  nodes: Record<WarRoomNodeId, WarRoomNodeState>;
  edges: WarRoomEdgeFlag[];
}

/* ------------------------------ secret scrub -------------------------------- */

/**
 * Terms derived from the RPC endpoint that must never reach the browser: the
 * raw string, its parsed host, AND every path segment (the segment IS the API
 * key on keyed endpoints). Short fragments are skipped so common words are not
 * shredded out of alert copy.
 */
export function redactTermsFor(rpcHostRaw: string): string[] {
  const schemeless = rpcHostRaw.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
  const [host = "", ...pathParts] = schemeless.split(/[/?#]/);
  return [rpcHostRaw, host, ...pathParts].filter((t) => t.length >= 8);
}

/**
 * Strip URL-shaped substrings (scheme://…) and every known secret-adjacent
 * term before a string may cross to the browser, then length-clamp. Belt and
 * braces: no field we forward SHOULD contain a URL, and after this none CAN
 * carry a keyed one — schemed or not.
 */
export function scrubText(value: string, redactTerms: readonly string[], max: number): string {
  let out = value.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, "[url]");
  for (const term of redactTerms) {
    if (term) out = out.split(term).join("[redacted]");
  }
  return out.slice(0, max);
}

/* ------------------------------- derivations -------------------------------- */

const SELF_HOSTED_HOSTS = ["127.0.0.1:8547", "localhost:8547", "[::1]:8547"];

/**
 * Reduce the monitor's RPC endpoint to a provider label. The input may be a
 * bare host OR (URL-parse fallback path) a full keyed URL — either way only
 * the derived label leaves this function. The dormant archive slot flips live
 * the moment this reports the loopback Nitro node.
 */
export function deriveRpcProvider(rpcHostRaw: string): RpcProvider {
  const host = rpcHostRaw.toLowerCase();
  return SELF_HOSTED_HOSTS.some((h) => host.includes(h)) ? "self-hosted-node" : "hosted";
}

/** Which map node each backend alert component belongs to. */
const ALERT_NODE: Record<string, WarRoomNodeId> = {
  indexer: "indexer",
  backfill: "indexer",
  process: "indexer",
  data: "indexer",
  monitor: "indexer",
  rpc: "rpc",
  api: "api",
  swap: "web",
  traffic: "web",
  explorer: "explorer",
};

export function alertsForNode(data: WarRoomData, nodeId: WarRoomNodeId): WarRoomAlert[] {
  return data.alerts.filter((a) => (ALERT_NODE[a.component] ?? "indexer") === nodeId);
}

function worstLevel(alerts: WarRoomAlert[]): "critical" | "warn" | null {
  if (alerts.some((a) => a.level === "critical")) return "critical";
  if (alerts.some((a) => a.level === "warn")) return "warn";
  return null;
}

function lagStatus(lag: number | null): NodeStatus {
  if (lag == null) return "ok";
  if (lag > LAG_ALERT_BLOCKS) return "alert";
  if (lag > LAG_WARN_BLOCKS) return "warn";
  return "ok";
}

function merge(...statuses: NodeStatus[]): NodeStatus {
  if (statuses.includes("alert")) return "alert";
  if (statuses.includes("warn")) return "warn";
  return "ok";
}

function fromAlerts(level: "critical" | "warn" | null): NodeStatus {
  return level === "critical" ? "alert" : level === "warn" ? "warn" : "ok";
}

/**
 * Derive one node's status from real signals only. Unlike the web-app version
 * this runs in the monitored process itself, so "unreachable" only exists for
 * subsystems that are switched off in this deployment.
 */
export function nodeStatus(data: WarRoomData, nodeId: WarRoomNodeId): NodeStatus {
  switch (nodeId) {
    case "indexer":
      return merge(
        lagStatus(data.indexer.blocksBehind),
        fromAlerts(worstLevel(alertsForNode(data, "indexer"))),
      );
    case "explorer": {
      if (!data.explorer.enabled && !data.explorer.coreIndexerEnabled) return "down";
      return merge(
        lagStatus(data.explorer.lag),
        fromAlerts(worstLevel(alertsForNode(data, "explorer"))),
      );
    }
    case "rpc": {
      const budget = data.rpc.budgetUsedActualPercent;
      const budgetStatus: NodeStatus =
        budget != null && budget >= 100
          ? "alert"
          : budget != null && budget >= RPC_BUDGET_WARN_PERCENT
            ? "warn"
            : "ok";
      const rateLimited: NodeStatus = data.rpc.rateLimitHits > 0 ? "warn" : "ok";
      return merge(budgetStatus, rateLimited, fromAlerts(worstLevel(alertsForNode(data, "rpc"))));
    }
    case "archive":
      return data.provider === "self-hosted-node" ? "ok" : "standby";
    case "api":
      return fromAlerts(worstLevel(alertsForNode(data, "api")));
    case "web": {
      const pressure = data.web.pressure;
      const pressureStatus: NodeStatus =
        pressure === "critical" ? "alert" : pressure === "high" ? "warn" : "ok";
      return merge(pressureStatus, fromAlerts(worstLevel(alertsForNode(data, "web"))));
    }
    case "postgres":
    case "sqlite":
    case "redis":
    case "browser":
      return "ok";
  }
}

/** Honest one-word status label rendered next to each card title. */
export function statusLabel(status: NodeStatus): string {
  switch (status) {
    case "ok":
      return "nominal";
    case "warn":
      return "degraded";
    case "alert":
      return "critical";
    case "down":
      return "unreachable";
    case "standby":
      return "standing by";
  }
}

/**
 * Which schematic edges carry live flow right now. Active edges get the
 * directional dash-drift; dormant ones stay as static faint dashes. Edge ids
 * must match the `data-edge` attributes in warroomPage.ts.
 */
export function edgeActivity(data: WarRoomData): WarRoomEdgeFlag[] {
  const hostedFeeding = data.provider === "hosted" && data.rpc.callsPerMin > 0;
  const archiveFeeding = data.provider === "self-hosted-node";
  const indexerWriting = data.indexer.blocksPerMin > 0 || data.indexer.swapsPerMin > 0;
  const explorerWriting = (data.explorer.blocksPerMin ?? 0) > 0;
  const apiServing = data.api.requestsPerMin > 0;
  const webServing = data.web.trafficPerMin > 0;
  return [
    { id: "rpc-indexer", active: hostedFeeding },
    { id: "rpc-explorer", active: hostedFeeding },
    { id: "archive-indexer", active: archiveFeeding },
    { id: "archive-explorer", active: archiveFeeding },
    { id: "indexer-postgres", active: indexerWriting },
    { id: "indexer-sqlite", active: false },
    { id: "explorer-postgres", active: explorerWriting },
    { id: "postgres-api", active: apiServing },
    { id: "api-web", active: apiServing },
    { id: "redis-web", active: false },
    { id: "web-browser", active: webServing },
  ];
}

/* --------------------------------- builder ---------------------------------- */

const MAX_OPS = 24;
const MAX_TASKS = 40;
const MAX_ALERTS = 20;

/** Fixed table lists — names are OURS; only the row counts come from the snapshot. */
const DEX_TABLES = [
  "tokens",
  "pairs",
  "swaps",
  "launches",
  "candles",
  "pairHourly",
  "tokenListings",
  "traderStats",
  "swapArchive",
] as const;

const EXPLORER_TABLES = [
  "blocks",
  "transactions",
  "tokenTransfers",
  "nativeTransfers",
  "contractCreations",
  "relationships",
] as const;

/** Whitelist-construct the data half of the payload from the typed snapshot. */
export function buildWarRoomData(snap: MetricsSnapshot): WarRoomData {
  const redact = redactTermsFor(snap.config.rpcHost);
  const scrub = (s: string, max: number): string => scrubText(s, redact, max);

  return {
    chainId: snap.config.chainId,
    provider: deriveRpcProvider(snap.config.rpcHost),
    health: { status: snap.health.status, score: snap.health.score },
    alerts: snap.health.alerts.slice(0, MAX_ALERTS).map((a) => ({
      level: a.level,
      component: scrub(a.component, 32),
      message: scrub(a.message, 200),
    })),
    rpc: {
      callsPerMin: snap.rpc.callsPerMin,
      avgMs: snap.rpc.avgMs,
      totalCalls: snap.rpc.totalCalls,
      totalErrors: snap.rpc.totalErrors,
      rateLimitHits: snap.rpc.rateLimitHits,
      monthlyCapped: snap.rpcUsage.monthlyCap > 0,
      budgetUsedActualPercent: snap.rpcUsage.budgetUsedActualPercent,
      projected30dPercent: snap.rpcUsage.budgetUsedPercent,
      byOp: snap.rpc.byOp.slice(0, MAX_OPS).map((op) => ({
        label: scrub(op.label, 64),
        count: op.count,
        errors: op.errors,
        avgMs: op.avgMs,
      })),
    },
    indexer: {
      chainHead: snap.indexer.chainHead,
      lastProcessedBlock: snap.indexer.lastProcessedBlock,
      blocksBehind: snap.indexer.blocksBehind,
      synced: snap.indexer.synced,
      blocksPerMin: snap.ingestion.blocksPerMin,
      swapsPerMin: snap.ingestion.swapsPerMin,
      backfillActive: snap.backfill.activeCount,
      backfillTasks: snap.backfill.tasks.slice(0, MAX_TASKS).map((t) => ({
        id: scrub(t.id, 64),
        category: scrub(t.category, 32),
        label: scrub(t.label, 80),
        status: t.status,
        progressPercent: t.progressPercent,
        detail: t.detail == null ? null : scrub(t.detail, 140),
        etaSec: t.etaSec,
      })),
      cpuPercent: snap.process.cpuPercent,
      rssBytes: snap.process.memory.rssBytes,
      uptimeSec: snap.process.uptimeSec,
    },
    explorer: {
      enabled: snap.explorer.enabled,
      coreIndexerEnabled: snap.explorer.coreIndexerEnabled,
      chainHead: snap.explorer.chainHead,
      indexedBlock: snap.explorer.indexedBlock,
      lag: snap.explorer.blocksBehind,
      blocksPerMin: snap.explorer.blocksPerMin,
      receiptsMissing: snap.explorer.receiptsMissing,
      receiptsEnrichedPercent: snap.explorer.receiptsEnrichedPercent,
      relationshipsBehind: snap.explorer.relationships.blocksBehind,
      historyProgressPercent: snap.explorer.history.progressPercent,
      addressQueueLength: snap.explorer.addressBackfill.queueLength,
      dbBackend: snap.explorer.dbBackend,
      counts: {
        blocks: snap.explorer.counts.blocks,
        transactions: snap.explorer.counts.transactions,
        tokenTransfers: snap.explorer.counts.tokenTransfers,
        nativeTransfers: snap.explorer.counts.nativeTransfers,
        contractCreations: snap.explorer.counts.contractCreations,
        relationships: snap.explorer.counts.relationships,
      },
    },
    stores: {
      dexBackend: snap.config.dexDbBackend,
      explorerBackend: snap.explorer.dbBackend,
      dexTables: DEX_TABLES.map((table) => ({ table, rows: snap.database[table] })),
      explorerTables: EXPLORER_TABLES.map((table) => ({
        table,
        rows: snap.explorer.counts[table],
      })),
      sqliteBytes: snap.storage.databaseBytes,
    },
    api: {
      requestsPerMin: snap.api.requestsPerMin,
      avgLatencyMs: snap.api.avgLatencyMs,
      totalRequests: snap.api.totalRequests,
      totalErrors: snap.api.totalErrors,
      tokens: snap.database.tokens,
      pairs: snap.database.pairs,
      swaps: snap.database.swaps,
      nativeUsd: snap.market.nativeUsd,
    },
    web: {
      connected: snap.trafficOps.connected,
      trafficPerMin: snap.trafficOps.rates.requestsPerMin,
      errorRatePercent: snap.trafficOps.errorRatePercent,
      pressure: snap.trafficOps.pressure,
      uniqueIpsPerMin: snap.trafficOps.rates.uniqueIpsPerMin,
      swapAttemptsPerMin: snap.swapOps.rates.attemptsPerMin,
      swapSuccessRatePercent: snap.swapOps.successRatePercent,
    },
  };
}

/** Full /warroom.json payload: data + per-node statuses + edge activity. */
export function buildWarRoomPayload(snap: MetricsSnapshot, now = Date.now()): WarRoomPayload {
  const data = buildWarRoomData(snap);
  const nodes = {} as Record<WarRoomNodeId, WarRoomNodeState>;
  for (const id of WARROOM_NODE_IDS) {
    const status = nodeStatus(data, id);
    nodes[id] = {
      status,
      statusText: statusLabel(status),
      alerts: alertsForNode(data, id).map((a) => ({ level: a.level, message: a.message })),
    };
  }
  return { generatedAt: now, ...data, nodes, edges: edgeActivity(data) };
}
