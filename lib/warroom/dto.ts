/**
 * DTO shaping for the War Room aggregation route.
 *
 * SECURITY, ABSOLUTE: the ops monitor's metrics.json includes backend config —
 * `config.rpcHost` normally carries just the RPC host, but the monitor falls
 * back to the RAW (keyed) RPC URL when URL parsing fails there. Every value
 * from every upstream is therefore treated as tainted:
 *
 *   - the snapshot is whitelist-CONSTRUCTED field by field — no upstream object
 *     is ever spread, and no string is forwarded without `safeText` scrubbing;
 *   - the RPC endpoint is reduced to a derived label ("hosted" |
 *     "self-hosted-node") and the host/URL itself never leaves this module;
 *   - every string that does cross (labels, alert messages, task details) has
 *     URL-shaped substrings removed and is length-clamped.
 *
 * Everything is defensive against malformed payloads: wrong types coerce to
 * null, and all-null inputs still produce a complete snapshot so the page can
 * render "unreachable" honestly with the backend fully down.
 */

import type {
  RpcProvider,
  WarRoomAlert,
  WarRoomAlertComponent,
  WarRoomAlertLevel,
  WarRoomBackfillTask,
  WarRoomOpStat,
  WarRoomSnapshot,
  WarRoomTableCount,
  WarRoomTaskStatus,
  WarRoomTrafficPressure,
} from "./types";

export interface WarRoomUpstreams {
  /** GET {monitor}/metrics.json — MetricsSnapshot, or null when unreachable. */
  monitor: unknown;
  /** GET {api}/stats — counts + chainHead, or null. */
  stats: unknown;
  /** GET {api}/explorer/health, or null. */
  explorerHealth: unknown;
  /** GET {api}/health — { status, uptime }, or null. */
  apiHealth: unknown;
  /** Injectable clock for tests. */
  now?: number;
}

/* ------------------------- defensive access helpers ------------------------ */

type Raw = Record<string, unknown>;

function rec(v: unknown): Raw | null {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Raw) : null;
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function bool(v: unknown): boolean | null {
  return typeof v === "boolean" ? v : null;
}

/**
 * Terms the current build() call knows to be secret-adjacent — the monitor's
 * RPC host (which on the fallback path is a full keyed URL). safeText redacts
 * them even when they appear WITHOUT a scheme (an alert message quoting
 * "host.dwellir.com/sk-live-…" has no scheme and would sail past the URL
 * regex). Set per-snapshot by {@link buildWarRoomSnapshot}; module-level state
 * is safe here because build is synchronous.
 */
let redactTerms: string[] = [];

/**
 * Strip URL-shaped substrings (scheme://…) and every known secret-adjacent
 * term before a string may cross to the browser, then length-clamp. Belt and
 * braces: no field we forward SHOULD contain a URL, and after this none CAN
 * carry a keyed one — schemed or not.
 */
function safeText(v: unknown, max: number): string | null {
  if (typeof v !== "string" || v.length === 0) return null;
  let out = v.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, "[url]");
  for (const term of redactTerms) {
    if (term) out = out.split(term).join("[redacted]");
  }
  return out.slice(0, max);
}

function clampPercent(v: unknown): number | null {
  const n = num(v);
  return n == null ? null : Math.max(0, Math.min(100, n));
}

function oneOf<T extends string>(v: unknown, allowed: readonly T[]): T | null {
  return typeof v === "string" && (allowed as readonly string[]).includes(v) ? (v as T) : null;
}

/* ------------------------------ derivations -------------------------------- */

const SELF_HOSTED_HOSTS = ["127.0.0.1:8547", "localhost:8547", "[::1]:8547"];

/**
 * Reduce the monitor's RPC endpoint to a provider label. The input may be a
 * bare host OR (monitor fallback path) a full keyed URL — either way only the
 * derived label leaves this function.
 */
export function deriveRpcProvider(rpcHostRaw: unknown): RpcProvider | null {
  if (typeof rpcHostRaw !== "string" || rpcHostRaw.length === 0) return null;
  const host = rpcHostRaw.toLowerCase();
  return SELF_HOSTED_HOSTS.some((h) => host.includes(h)) ? "self-hosted-node" : "hosted";
}

const TASK_STATUSES: readonly WarRoomTaskStatus[] = [
  "pending",
  "running",
  "complete",
  "skipped",
  "failed",
];

const ALERT_LEVELS: readonly WarRoomAlertLevel[] = ["info", "warn", "critical"];

const ALERT_COMPONENTS: readonly WarRoomAlertComponent[] = [
  "indexer",
  "backfill",
  "rpc",
  "api",
  "process",
  "data",
  "monitor",
  "swap",
  "traffic",
  "explorer",
];

const PRESSURES: readonly WarRoomTrafficPressure[] = ["normal", "elevated", "high", "critical"];

const MAX_OPS = 24;
const MAX_TASKS = 40;
const MAX_ALERTS = 20;
const MAX_FLAGS = 16;

function mapOpStats(v: unknown): WarRoomOpStat[] {
  if (!Array.isArray(v)) return [];
  return v.slice(0, MAX_OPS).flatMap((entry): WarRoomOpStat[] => {
    const r = rec(entry);
    if (!r) return [];
    return [
      {
        label: safeText(r.label, 64) ?? "op",
        count: num(r.count) ?? 0,
        errors: num(r.errors) ?? 0,
        avgMs: num(r.avgMs) ?? 0,
      },
    ];
  });
}

function mapBackfillTasks(v: unknown): WarRoomBackfillTask[] {
  if (!Array.isArray(v)) return [];
  return v.slice(0, MAX_TASKS).flatMap((entry, i): WarRoomBackfillTask[] => {
    const r = rec(entry);
    if (!r) return [];
    return [
      {
        id: safeText(r.id, 64) ?? `task-${i}`,
        category: safeText(r.category, 32) ?? "other",
        label: safeText(r.label, 80) ?? "Backfill",
        status: oneOf(r.status, TASK_STATUSES) ?? "pending",
        progressPercent: clampPercent(r.progressPercent),
        detail: safeText(r.detail, 140),
        etaSec: num(r.etaSec),
      },
    ];
  });
}

function mapAlerts(v: unknown): WarRoomAlert[] {
  if (!Array.isArray(v)) return [];
  return v.slice(0, MAX_ALERTS).flatMap((entry): WarRoomAlert[] => {
    const r = rec(entry);
    if (!r) return [];
    return [
      {
        level: oneOf(r.level, ALERT_LEVELS) ?? "info",
        component: oneOf(r.component, ALERT_COMPONENTS) ?? "other",
        message: safeText(r.message, 200) ?? "",
      },
    ];
  });
}

function mapFlags(v: unknown): Record<string, boolean> {
  const r = rec(v);
  if (!r) return {};
  const out: Record<string, boolean> = {};
  for (const [key, value] of Object.entries(r).slice(0, MAX_FLAGS)) {
    const k = safeText(key, 32);
    if (k && typeof value === "boolean") out[k] = value;
  }
  return out;
}

/** Fixed table list — names are OURS, only the row counts come from upstream. */
function tableCounts(source: Raw | null, tables: readonly string[]): WarRoomTableCount[] {
  if (!source) return [];
  return tables.flatMap((table): WarRoomTableCount[] => {
    const rows = num(source[table]);
    return rows == null ? [] : [{ table, rows }];
  });
}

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

/* --------------------------------- builder --------------------------------- */

export function buildWarRoomSnapshot(inputs: WarRoomUpstreams): WarRoomSnapshot {
  const mon = rec(inputs.monitor);
  const st = rec(inputs.stats);
  const exh = rec(inputs.explorerHealth);
  const aph = rec(inputs.apiHealth);

  const monConfig = rec(mon?.config);
  // Arm safeText with the one secret this module actually holds: the RPC host
  // (a full keyed URL on the monitor's fallback path). The raw string, its
  // parsed host, AND every path segment (the segment IS the API key on keyed
  // endpoints) are redacted from every forwarded string — closing the
  // schemeless-URL gap the scheme regex alone leaves open, including a bare
  // "host/key" quoted mid-sentence.
  const rpcHostRaw = typeof monConfig?.rpcHost === "string" ? monConfig.rpcHost : "";
  const schemeless = rpcHostRaw.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
  const [rpcHostParsed = "", ...rpcPathParts] = schemeless.split(/[/?#]/);
  redactTerms = [rpcHostRaw, rpcHostParsed, ...rpcPathParts].filter((t) => t.length >= 8);
  const monIndexer = rec(mon?.indexer);
  const monIngestion = rec(mon?.ingestion);
  const monBackfill = rec(mon?.backfill);
  const monRpc = rec(mon?.rpc);
  const monRpcUsage = rec(mon?.rpcUsage);
  const monApi = rec(mon?.api);
  const monProcess = rec(mon?.process);
  const monDatabase = rec(mon?.database);
  const monStorage = rec(mon?.storage);
  const monExplorer = rec(mon?.explorer);
  const monExplorerCounts = rec(monExplorer?.counts);
  const monHealth = rec(mon?.health);
  const monTraffic = rec(mon?.trafficOps);

  const chainHead = num(monIndexer?.chainHead) ?? num(st?.chainHead);
  const lastProcessedBlock = num(monIndexer?.lastProcessedBlock) ?? num(st?.lastProcessedBlock);
  const derivedBehind =
    chainHead != null && lastProcessedBlock != null
      ? Math.max(0, chainHead - lastProcessedBlock)
      : null;

  const explorerHead = num(exh?.chainHead) ?? num(monExplorer?.chainHead);
  const explorerIndexed = num(exh?.indexedBlock) ?? num(monExplorer?.indexedBlock);
  const explorerDerivedLag =
    explorerHead != null && explorerIndexed != null
      ? Math.max(0, explorerHead - explorerIndexed)
      : null;

  return {
    generatedAt: inputs.now ?? Date.now(),
    chainId: num(monConfig?.chainId) ?? num(st?.chainId) ?? num(exh?.chainId),
    monitorReachable: mon != null,
    healthStatus: oneOf(monHealth?.status, ["healthy", "degraded", "unhealthy"] as const),
    healthScore: clampPercent(monHealth?.score),
    alerts: mapAlerts(monHealth?.alerts),

    rpc: {
      reachable: monRpc != null,
      provider: deriveRpcProvider(monConfig?.rpcHost),
      monthlyCapped: (num(monRpcUsage?.monthlyCap) ?? 0) > 0,
      callsPerMin: num(monRpc?.callsPerMin),
      avgMs: num(monRpc?.avgMs),
      totalCalls: num(monRpc?.totalCalls),
      totalErrors: num(monRpc?.totalErrors),
      rateLimitHits: num(monRpc?.rateLimitHits),
      budgetUsedActualPercent: num(monRpcUsage?.budgetUsedActualPercent),
      projected30dPercent: num(monRpcUsage?.budgetUsedPercent),
      byOp: mapOpStats(monRpc?.byOp),
    },

    indexer: {
      reachable: mon != null || st != null,
      chainHead,
      lastProcessedBlock,
      blocksBehind: num(monIndexer?.blocksBehind) ?? derivedBehind,
      synced: bool(monIndexer?.synced),
      blocksPerMin: num(monIngestion?.blocksPerMin),
      swapsPerMin: num(monIngestion?.swapsPerMin),
      backfillActive: num(monBackfill?.activeCount),
      backfillTasks: mapBackfillTasks(monBackfill?.tasks),
      processCpuPercent: num(monProcess?.cpuPercent),
      processRssBytes: num(rec(monProcess?.memory)?.rssBytes),
      uptimeSec: num(monProcess?.uptimeSec),
    },

    explorer: {
      reachable: exh != null || monExplorer != null,
      chainHead: explorerHead,
      indexedBlock: explorerIndexed,
      lag: num(exh?.lag) ?? num(monExplorer?.blocksBehind) ?? explorerDerivedLag,
      blockCount: num(exh?.blockCount) ?? num(monExplorerCounts?.blocks),
      transactionCount: num(exh?.transactionCount) ?? num(monExplorerCounts?.transactions),
      blocksPerMin: num(monExplorer?.blocksPerMin),
      receiptsMissing: num(monExplorer?.receiptsMissing),
      relationshipsBehind: num(rec(monExplorer?.relationships)?.blocksBehind),
      historyProgressPercent: clampPercent(rec(monExplorer?.history)?.progressPercent),
      flags: mapFlags(exh?.flags),
    },

    stores: {
      reachable: monDatabase != null || monExplorerCounts != null,
      dexBackend: oneOf(monConfig?.dexDbBackend, ["sqlite", "postgres"] as const),
      explorerBackend: oneOf(monExplorer?.dbBackend, ["sqlite", "postgres"] as const),
      dexTables: tableCounts(monDatabase, DEX_TABLES),
      explorerTables: tableCounts(monExplorerCounts, EXPLORER_TABLES),
      sqliteBytes: num(monStorage?.databaseBytes),
    },

    api: {
      reachable: st != null || aph != null,
      uptimeSec: num(aph?.uptime),
      tokens: num(st?.tokens),
      pairs: num(st?.pairs),
      swaps: num(st?.swaps),
      nativeUsd: num(st?.nativeUsd),
      requestsPerMin: num(monApi?.requestsPerMin),
      avgLatencyMs: num(monApi?.avgLatencyMs),
      totalRequests: num(monApi?.totalRequests),
      totalErrors: num(monApi?.totalErrors),
    },

    web: {
      trafficPerMin: num(rec(monTraffic?.rates)?.requestsPerMin),
      errorRatePercent: num(monTraffic?.errorRatePercent),
      pressure: oneOf(monTraffic?.pressure, PRESSURES),
    },
  };
}
