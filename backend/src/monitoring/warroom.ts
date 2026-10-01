/**
 * War Room payload builder — shapes MetricsService's in-process snapshot into
 * the small JSON the /warroom map polls (GET /warroom.json), and derives the
 * per-node health tints the page paints.
 *
 * Ported from the web app's lib/warroom (health.ts + dto.ts) when the map moved
 * to :9090 where internal tools live. Lag tints are CONFIG-RELATIVE (see
 * lagPolicy.ts) and share their formulas with MetricsService's alerting, so the
 * map never disagrees with the ops dashboard about what "lagging" means.
 *
 * The schematic's node/edge/column lists live HERE ({@link WARROOM_NODES},
 * {@link WARROOM_EDGES}, {@link WARROOM_COLUMNS}) and warroomPage.ts derives
 * its layout from them — one definition, no hand-sync between the data's ids
 * and the page's markup.
 *
 * SECURITY, ABSOLUTE: the snapshot's `config.rpcHost` carries just the RPC host
 * (or a placeholder when RPC_URL does not parse), but this module still treats
 * it as possibly the RAW (keyed) RPC URL: the browser-bound scrub must not
 * depend on every snapshot producer getting that right. This payload is
 * whitelist-constructed field by field — no snapshot
 * object is ever spread — the RPC endpoint is reduced to a derived provider
 * label, and every forwarded string is scrubbed of URL-shaped substrings plus
 * every secret-adjacent term. Teammates' browsers must never cache credentials.
 */

import { NODE_WORDS, PIPELINE_WORDS } from "./chainState";
import { explorerLagThresholds, indexerLagThresholds, type LagThresholds } from "./lagPolicy";
import type {
  AlertLevel,
  BackfillStatus,
  GapLedgerMetrics,
  GapLedgerState,
  MetricsSnapshot,
  NodeSyncState,
  PipelineState,
  PipelineSyncMetrics,
  SourceState,
} from "./types";

/* ------------------------- shared schematic definition ----------------------- */

/**
 * The single source of truth for the map's shape. warroomPage.ts merges these
 * with its hand-tuned geometry (and throws at build time on any mismatch), and
 * the payload builder emits statuses/edges keyed by the same ids.
 */
/**
 * Which MACHINE each subsystem lives on. "node VM" and "box B" are the two
 * real boxes since the 2026-08-25 indexer move; "vendor" is the hosted RPC
 * provider's infrastructure; "anywhere" is the audience. This static field is
 * the map's default — the roster reports (per-role, live) are the runtime
 * truth the detail panels show, so a future role move shows up as a
 * disagreement here before anyone edits this file.
 */
export type WarRoomBox = "node VM" | "box B" | "vendor" | "anywhere";

const NODE_DEFS = [
  {
    id: "rpc",
    column: 0,
    title: "Hosted RPC",
    sub: "hosted fallback",
    panelTitle: "Hosted RPC fallback",
    box: "vendor",
  },
  {
    // The self-hosted Nitro archive node. Primary since the 2026-08 cutover;
    // since the indexer moved onto the node VM (2026-08-25) the indexer reads
    // it over localhost while the explorer still crosses the tunnel. The
    // hosted endpoint above is the armed fallback the breaker swings to.
    id: "archive",
    column: 0,
    title: "Nitro archive",
    sub: "self-hosted node",
    panelTitle: "Nitro archive node",
    box: "node VM",
  },
  {
    id: "indexer",
    column: 1,
    title: "Indexer",
    sub: "LogPoller → batched flush · :9090 monitor",
    panelTitle: "Indexer role",
    box: "node VM",
  },
  {
    id: "explorer",
    column: 1,
    title: "Explorer",
    sub: "CoreIndexer · relationships · NFTs",
    panelTitle: "Explorer role",
    box: "box B",
  },
  {
    id: "postgres",
    column: 2,
    title: "Postgres",
    sub: "nest-pg · shared store",
    panelTitle: "Postgres · nest-pg",
    box: "box B",
  },
  {
    id: "api",
    column: 3,
    title: "REST API",
    sub: ":4000 · Analytics + Explorer reads",
    panelTitle: "REST API :4000",
    box: "box B",
  },
  {
    id: "redis",
    column: 3,
    title: "Redis",
    sub: "nest-redis · cache · rate limits · social",
    panelTitle: "Redis · nest-redis",
    box: "box B",
  },
  {
    id: "web",
    column: 4,
    title: "Web app",
    sub: "Next.js :3000 · BFF · SSR · social stores",
    panelTitle: "Web app",
    box: "box B",
  },
  {
    id: "browser",
    column: 5,
    title: "Browser",
    sub: "the audience",
    panelTitle: "Browser",
    box: "anywhere",
  },
] as const;

export type WarRoomNodeId = (typeof NODE_DEFS)[number]["id"];

export interface WarRoomNodeDef {
  readonly id: WarRoomNodeId;
  /** 0-based schematic column (sources → audience); the page derives x from it. */
  readonly column: number;
  /** Card title. */
  readonly title: string;
  /** Default subtitle painted before the first payload arrives. */
  readonly sub: string;
  /** Detail-panel heading. */
  readonly panelTitle: string;
  /** Which machine this subsystem lives on (static default; roster is live truth). */
  readonly box: WarRoomBox;
}

export const WARROOM_NODES: readonly WarRoomNodeDef[] = NODE_DEFS;

export const WARROOM_NODE_IDS: readonly WarRoomNodeId[] = WARROOM_NODES.map((n) => n.id);

/** Column captions, indexed by {@link WarRoomNodeDef.column}. */
export const WARROOM_COLUMNS: readonly string[] = [
  "sources",
  "ingest roles",
  "stores",
  "serving",
  "product",
  "audience",
];

const EDGE_DEFS = [
  { id: "rpc-indexer", from: "rpc", to: "indexer" },
  { id: "rpc-explorer", from: "rpc", to: "explorer" },
  { id: "archive-indexer", from: "archive", to: "indexer" },
  { id: "archive-explorer", from: "archive", to: "explorer" },
  { id: "indexer-postgres", from: "indexer", to: "postgres" },
  { id: "explorer-postgres", from: "explorer", to: "postgres" },
  { id: "postgres-api", from: "postgres", to: "api" },
  { id: "api-web", from: "api", to: "web" },
  { id: "redis-web", from: "redis", to: "web" },
  { id: "web-browser", from: "web", to: "browser" },
] as const satisfies readonly { id: string; from: WarRoomNodeId; to: WarRoomNodeId }[];

export type WarRoomEdgeId = (typeof EDGE_DEFS)[number]["id"];

export interface WarRoomEdgeDef {
  readonly id: WarRoomEdgeId;
  readonly from: WarRoomNodeId;
  readonly to: WarRoomNodeId;
}

export const WARROOM_EDGES: readonly WarRoomEdgeDef[] = EDGE_DEFS;

/* --------------------------------- types ----------------------------------- */

export type RpcProvider = "hosted" | "self-hosted-node";

export type NodeStatus = "ok" | "warn" | "alert" | "down" | "standby";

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

/** One role process on the fleet roster: which box it runs on, what it started. */
export interface WarRoomRosterRole {
  role: string;
  /** Operator box label (NEST_BOX_LABEL / hostname) — scrubbed like all copy. */
  box: string;
  host: string;
  pid: number;
  nodeVersion: string;
  startedAt: number;
  /** Lifecycle components the process reported starting (bounded). */
  jobs: string[];
  updatedAt: number;
  /** True when the role stopped reporting (process likely down). */
  stale: boolean;
}

/** One process role's failover-breaker mode, for the source cards' chips. */
export interface WarRoomSourceRole {
  role: string;
  mode: "primary" | "fallback";
  /** True when the role stopped reporting (process likely down). */
  stale: boolean;
}

/**
 * The source rail's truth: which endpoint is the configured PRIMARY, and what
 * the cross-process failover breaker says about who is serving right now.
 * Derived from config + rpcFailover — never hardcoded prose.
 */
export interface WarRoomSources {
  /** Where the backend's RPC_URL points — the configured primary. */
  primary: RpcProvider;
  /** A fallback endpoint is configured (the breaker is armed). */
  fallbackConfigured: boolean;
  /** Any non-stale role is currently serving from the fallback. */
  fallbackActive: boolean;
  /** Every non-stale reporting role is on the fallback (full failover). */
  fullFallback: boolean;
  /** Failover is partial: some roles on fallback, some still on primary. */
  mixed: boolean;
  /** Per-role breaker modes (indexer / explorer / api), for mixed-state chips. */
  roles: WarRoomSourceRole[];
  /** Breaker trips summed across reporting roles (process lifetimes). */
  tripsTotal: number;
  lastFailoverAt: number | null;
  lastRecoveryAt: number | null;
  /** Most recent trip's op + error (scrubbed), for the detail panel. */
  lastFailoverReason: string | null;
}

/** One ingest pipeline as the map shows it (whitelisted from chain.pipelines). */
export interface WarRoomPipeline {
  state: PipelineState;
  /** "live" / "waiting on node" / "catching up" / "parked above node" / "stalled". */
  word: string;
  sentence: string;
  numbers: string | null;
  watermark: number | null;
  sourceKind: "node" | "fallback" | null;
  vsNode: number | null;
  vsTip: number | null;
  vsSource: number | null;
  committedBlocksPerMin: number | null;
  lastCommitAt: number | null;
  resumesAtBlock: number | null;
  resumeEtaSec: number | null;
}

/** One gap ledger (whitelisted from chain.gaps). */
export interface WarRoomLedger {
  state: GapLedgerState;
  sentence: string;
  numbers: string | null;
  pendingRanges: number | null;
  pendingBlocks: number | null;
  parkedRanges: number | null;
  parkedBlocks: number | null;
  drainableBlocks: number | null;
  blockedBlocks: number | null;
  drainBlocksPerMin: number | null;
  etaSec: number | null;
}

/** The chain-state block of the payload: four sentences plus their numbers. */
export interface WarRoomChain {
  node: {
    state: NodeSyncState;
    /** "following" / "re-executing" / "frozen" / "unreachable" / "unknown". */
    word: string;
    sentence: string;
    numbers: string | null;
    executedHead: number | null;
    consensusTip: number | null;
    tipKnown: boolean;
    behindTip: number | null;
    headAgeSec: number | null;
    execBlocksPerSec: number | null;
    chainBlocksPerSec: number | null;
    etaToTipSec: number | null;
    probeError: string | null;
  };
  pipelines: { dex: WarRoomPipeline; explorer: WarRoomPipeline | null };
  gaps: { dex: WarRoomLedger; explorer: WarRoomLedger | null };
  sources: Array<{ role: string; state: SourceState; text: string }>;
  windows: Array<{ id: string; fromUtc: string; toUtc: string; active: boolean; note: string }>;
  summary: { headline: string; worst: "good" | "info" | "warn" | "bad" };
  /** The archive card's two stat slots: "executed {H}" / "tip {T} · {exec} blk/s". */
  archiveSlots: { executed: string; tip: string };
}

/** The data half of the payload — numbers for the cards and the detail panel. */
export interface WarRoomData {
  chainId: number | null;
  /** Derived label only — the RPC host/URL itself never leaves this module. */
  provider: RpcProvider;
  /** Source-rail state (primary vs fallback), derived from config + breaker. */
  sources: WarRoomSources;
  /** Config-relative lag tint thresholds (shared with MetricsService alerts). */
  thresholds: {
    indexer: LagThresholds;
    explorer: LagThresholds;
  };
  health: { status: "healthy" | "degraded" | "unhealthy"; score: number };
  alerts: WarRoomAlert[];
  rpc: {
    callsPerMin: number;
    avgMs: number;
    totalCalls: number;
    totalErrors: number;
    /** Rolling-window error rate — drives tints; totals are info context. */
    errorsPerMin: number;
    rateLimitHits: number;
    /** Rolling-window 429 rate — drives tints; totals are info context. */
    rateLimitHitsPerMin: number;
    monthlyCapped: boolean;
    budgetUsedActualPercent: number | null;
    projected30dPercent: number | null;
    byOp: WarRoomOpStat[];
  };
  /** Node / pipeline / ledger / source state; null for snapshots built without it. */
  chain: WarRoomChain | null;
  indexer: {
    chainHead: number | null;
    lastProcessedBlock: number | null;
    blocksBehind: number | null;
    synced: boolean | null;
    blocksPerMin: number;
    /** Live-tail share of blocksPerMin (null on older snapshots). */
    liveBlocksPerMin: number | null;
    /** Gap-replay share of blocksPerMin. */
    replayBlocksPerMin: number | null;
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
    /**
     * The SQLite rollback file's size. Postgres owns both datasets since
     * 2026-08-16; the file stays only as the documented rollback path, so it
     * is a detail-panel line now, not a map node.
     */
    sqliteBytes: number;
  };
  /** Fleet roster: per-role box/host/jobs reports (see RoleRosterReporter). */
  roster: WarRoomRosterRole[];
  api: {
    requestsPerMin: number;
    avgLatencyMs: number;
    totalRequests: number;
    totalErrors: number;
    /** Rolling-window 5xx rate — drives tints; totals are info context. */
    errorsPerMin: number;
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
  /**
   * indexer-postgres only: which loop is writing. Gap replay writes look
   * exactly like a flowing live tail otherwise; the page draws replay static.
   */
  mode?: "live" | "replay" | null;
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

/** The Nitro node's RPC port — the marker that an endpoint is OUR archive node. */
const NITRO_PORT = "8547";

/** RFC1918 private IPv4 — covers the WireGuard tunnel + LAN addressing. */
function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) {
    return false;
  }
  const [a, b] = parts;
  return a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}

/**
 * Reduce the monitor's RPC endpoint to a provider label. The input may be a
 * bare host OR (URL-parse fallback path) a full keyed URL — either way only
 * the derived label leaves this function. Self-hosted means the Nitro archive
 * node: loopback while it lived on-box, or a private-network address (the
 * WireGuard tunnel) serving the Nitro port now that it runs off-site. The
 * address itself is NEVER rendered anywhere.
 */
export function deriveRpcProvider(rpcHostRaw: string): RpcProvider {
  const schemeless = rpcHostRaw.toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
  const host = schemeless.split(/[/?#]/)[0] ?? "";
  if (SELF_HOSTED_HOSTS.some((h) => host.includes(h))) return "self-hosted-node";
  const m = /^(\d{1,3}(?:\.\d{1,3}){3}):(\d+)$/.exec(host);
  if (m && m[2] === NITRO_PORT && isPrivateIpv4(m[1])) return "self-hosted-node";
  return "hosted";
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

/**
 * The source node currently carrying the backend's RPC load — where alerts
 * about "the RPC" belong. During failover that is the hosted card even when
 * the self-hosted node is the configured primary.
 */
export function activeSourceNode(data: WarRoomData): WarRoomNodeId {
  if (data.sources.fallbackActive) return "rpc";
  return data.provider === "self-hosted-node" ? "archive" : "rpc";
}

export function alertsForNode(data: WarRoomData, nodeId: WarRoomNodeId): WarRoomAlert[] {
  const active = activeSourceNode(data);
  return data.alerts.filter((a) => {
    const target = ALERT_NODE[a.component] ?? "indexer";
    return (target === "rpc" ? active : target) === nodeId;
  });
}

function worstLevel(alerts: WarRoomAlert[]): "critical" | "warn" | null {
  if (alerts.some((a) => a.level === "critical")) return "critical";
  if (alerts.some((a) => a.level === "warn")) return "warn";
  return null;
}

function lagStatus(lag: number | null, t: LagThresholds): NodeStatus {
  if (lag == null) return "ok";
  if (lag > t.alertBlocks) return "alert";
  if (lag > t.warnBlocks) return "warn";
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

/** The ingest role's pipeline when the snapshot carries a known state. */
function knownPipeline(data: WarRoomData, nodeId: "indexer" | "explorer"): WarRoomPipeline | null {
  const p = nodeId === "indexer" ? data.chain?.pipelines.dex : data.chain?.pipelines.explorer;
  return p && p.state !== "unknown" ? p : null;
}

/**
 * An ingest role's tint from its pipeline state: live and waiting-on-node are
 * fine (nothing to ingest is not a fault), catching-up is judged by the
 * config-relative lag against its own source, parked warns, stalled alerts.
 */
function pipelineStatus(p: WarRoomPipeline, t: LagThresholds): NodeStatus {
  switch (p.state) {
    case "catching-up":
      return lagStatus(p.vsSource, t);
    case "parked-above-node":
      return "warn";
    case "stalled":
      return "alert";
    default:
      return "ok";
  }
}

function nodeSyncStatus(state: NodeSyncState): NodeStatus {
  if (state === "frozen" || state === "unreachable") return "alert";
  if (state === "catching-up") return "warn";
  return "ok";
}

/**
 * Derive one node's status from real signals only. Unlike the web-app version
 * this runs in the monitored process itself, so "unreachable" only exists for
 * subsystems that are switched off in this deployment.
 */
export function nodeStatus(data: WarRoomData, nodeId: WarRoomNodeId): NodeStatus {
  switch (nodeId) {
    case "indexer": {
      const p = knownPipeline(data, "indexer");
      return merge(
        p ? pipelineStatus(p, data.thresholds.indexer) : lagStatus(data.indexer.blocksBehind, data.thresholds.indexer),
        fromAlerts(worstLevel(alertsForNode(data, "indexer"))),
      );
    }
    case "explorer": {
      if (!data.explorer.enabled && !data.explorer.coreIndexerEnabled) return "down";
      const p = knownPipeline(data, "explorer");
      return merge(
        p ? pipelineStatus(p, data.thresholds.explorer) : lagStatus(data.explorer.lag, data.thresholds.explorer),
        fromAlerts(worstLevel(alertsForNode(data, "explorer"))),
      );
    }
    case "rpc": {
      // Serving when it is the configured primary, or when the breaker has
      // swung any role onto it. Otherwise it sits armed on retainer.
      const serving = data.provider === "hosted" || data.sources.fallbackActive;
      if (!serving) return "standby";
      const budget = data.rpc.budgetUsedActualPercent;
      const budgetStatus: NodeStatus =
        budget != null && budget >= 100
          ? "alert"
          : budget != null && budget >= RPC_BUDGET_WARN_PERCENT
            ? "warn"
            : "ok";
      const rateLimited: NodeStatus = data.rpc.rateLimitHitsPerMin > 0 ? "warn" : "ok";
      // Failover itself is degraded-by-redundancy: the product is up, so warn —
      // the loud treatment is the card's FAILOVER badge, not a false "critical".
      const failedOver: NodeStatus = data.sources.fallbackActive ? "warn" : "ok";
      return merge(
        failedOver,
        budgetStatus,
        rateLimited,
        fromAlerts(worstLevel(alertsForNode(data, "rpc"))),
      );
    }
    case "archive": {
      if (data.provider !== "self-hosted-node") return "standby";
      if (data.sources.fullFallback) return "alert"; // primary lost — everything failed over
      if (data.sources.mixed) return "warn"; // some roles failed over
      return merge(
        nodeSyncStatus(data.chain?.node.state ?? "unknown"),
        fromAlerts(worstLevel(alertsForNode(data, "archive"))),
      );
    }
    case "api":
      return fromAlerts(worstLevel(alertsForNode(data, "api")));
    case "web": {
      const pressure = data.web.pressure;
      const pressureStatus: NodeStatus =
        pressure === "critical" ? "alert" : pressure === "high" ? "warn" : "ok";
      return merge(pressureStatus, fromAlerts(worstLevel(alertsForNode(data, "web"))));
    }
    case "postgres":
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
 * Status words for the two source cards — they describe ROLE (primary /
 * fallback / failed over), which the generic labels cannot. Everything else
 * keeps {@link statusLabel}.
 */
export function sourceStatusText(data: WarRoomData, nodeId: WarRoomNodeId, status: NodeStatus): string {
  const src = data.sources;
  if (nodeId === "archive" && data.provider === "self-hosted-node") {
    if (src.fullFallback) return "failed over";
    if (src.mixed) return "partial failover";
    const node = data.chain?.node.state;
    if (node !== undefined && node !== "unknown") return NODE_WORDS[node];
    return status === "ok" ? "primary" : statusLabel(status);
  }
  if (nodeId === "rpc" && data.provider === "self-hosted-node") {
    if (src.fallbackActive) return "failover active";
    return src.fallbackConfigured ? "on retainer" : "not configured";
  }
  return statusLabel(status);
}

/**
 * The ingest roles say what their pipeline is doing instead of "nominal":
 * "live" / "waiting on node" / "catching up" / "parked above node" /
 * "stalled". When a routed alert makes the card worse than its pipeline
 * state alone, the generic word leads so the tint and the text agree.
 */
export function ingestStatusText(data: WarRoomData, nodeId: "indexer" | "explorer", status: NodeStatus): string {
  const p = knownPipeline(data, nodeId);
  if (!p || status === "down") return statusLabel(status);
  const own = pipelineStatus(p, nodeId === "indexer" ? data.thresholds.indexer : data.thresholds.explorer);
  return status === own ? p.word : `${statusLabel(status)} · ${p.word}`;
}

/**
 * Which schematic edges carry live flow right now. Active edges get the
 * directional dash-drift; dormant ones stay as static faint dashes. Emitted
 * from {@link WARROOM_EDGES}, so the ids can never drift from the page markup.
 */
export function edgeActivity(data: WarRoomData): WarRoomEdgeFlag[] {
  const src = data.sources;
  const selfPrimary = data.provider === "self-hosted-node";
  // Who feeds the ingest roles: the primary, unless the breaker has swung load
  // onto the hosted fallback. In a mixed state both feeds carry roles.
  const hostedFeeding =
    (!selfPrimary && data.rpc.callsPerMin > 0) || (selfPrimary && src.fallbackActive);
  const archiveFeeding = selfPrimary && !src.fullFallback;
  const indexerWriting = data.indexer.blocksPerMin > 0 || data.indexer.swapsPerMin > 0;
  const explorerWriting = (data.explorer.blocksPerMin ?? 0) > 0;
  const apiServing = data.api.requestsPerMin > 0;
  const webServing = data.web.trafficPerMin > 0;
  const activity: Record<WarRoomEdgeId, boolean> = {
    "rpc-indexer": hostedFeeding,
    "rpc-explorer": hostedFeeding,
    "archive-indexer": archiveFeeding,
    "archive-explorer": archiveFeeding,
    "indexer-postgres": indexerWriting,
    "explorer-postgres": explorerWriting,
    "postgres-api": apiServing,
    "api-web": apiServing,
    "redis-web": false,
    "web-browser": webServing,
  };
  const live = (data.indexer.liveBlocksPerMin ?? 0) > 0;
  const replay = (data.indexer.replayBlocksPerMin ?? 0) > 0;
  const writeMode: WarRoomEdgeFlag["mode"] = live ? "live" : replay ? "replay" : null;
  return WARROOM_EDGES.map((e) =>
    e.id === "indexer-postgres"
      ? { id: e.id, active: activity[e.id], mode: writeMode }
      : { id: e.id, active: activity[e.id] },
  );
}

/* --------------------------------- builder ---------------------------------- */

const MAX_OPS = 24;
const MAX_TASKS = 40;
const MAX_ALERTS = 20;
const MAX_SOURCE_ROLES = 8;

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

/** Roster rows the payload will carry — plenty for 3 roles + a dev "all". */
const MAX_ROSTER_ROLES = 8;
const MAX_ROSTER_JOBS = 48;

function maxOrNull(values: Array<number | null>): number | null {
  let max: number | null = null;
  for (const v of values) {
    if (v != null && (max == null || v > max)) max = v;
  }
  return max;
}

/** Source-rail truth from config + the cross-process failover breaker. */
function deriveSources(
  snap: MetricsSnapshot,
  scrub: (s: string, max: number) => string,
): WarRoomSources {
  const primary = deriveRpcProvider(snap.config.rpcHost);
  const fo = snap.rpcFailover;
  const live = fo.roles.filter((r) => !r.stale);
  const fallbackActive = fo.fallbackActive;
  const fullFallback =
    fallbackActive && live.length > 0 && live.every((r) => r.mode === "fallback");
  const latestTrip = fo.roles
    .filter((r) => r.lastFailoverAt != null && r.lastFailoverReason)
    .sort((a, b) => (b.lastFailoverAt ?? 0) - (a.lastFailoverAt ?? 0))[0];
  return {
    primary,
    fallbackConfigured: fo.configured,
    fallbackActive,
    fullFallback,
    mixed: fallbackActive && !fullFallback,
    roles: fo.roles.slice(0, MAX_SOURCE_ROLES).map((r) => ({
      role: scrub(r.role, 16),
      mode: r.mode,
      stale: r.stale,
    })),
    tripsTotal: fo.roles.reduce((a, r) => a + r.failoverCount, 0),
    lastFailoverAt: maxOrNull(fo.roles.map((r) => r.lastFailoverAt)),
    lastRecoveryAt: maxOrNull(fo.roles.map((r) => r.lastRecoveryAt)),
    lastFailoverReason:
      latestTrip?.lastFailoverReason == null ? null : scrub(latestTrip.lastFailoverReason, 140),
  };
}

const MAX_SENTENCE = 400;
const MAX_NUMBERS = 240;
const MAX_CHAIN_ROLES = 8;
const MAX_WINDOWS = 8;

function grouped(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

/** Field-by-field copy of chain.pipelines.* — every string scrubbed. */
function pipelineData(
  p: PipelineSyncMetrics,
  scrub: (s: string, max: number) => string,
): WarRoomPipeline {
  return {
    state: p.state,
    word: PIPELINE_WORDS[p.state] ?? p.state,
    sentence: scrub(p.sentence, MAX_SENTENCE),
    numbers: p.numbers == null ? null : scrub(p.numbers, MAX_NUMBERS),
    watermark: p.watermark,
    sourceKind: p.sourceKind,
    vsNode: p.vsNode,
    vsTip: p.vsTip,
    vsSource: p.vsSource,
    committedBlocksPerMin: p.committedBlocksPerMin,
    lastCommitAt: p.lastCommitAt,
    resumesAtBlock: p.resumesAtBlock,
    resumeEtaSec: p.resumeEtaSec,
  };
}

function ledgerData(g: GapLedgerMetrics, scrub: (s: string, max: number) => string): WarRoomLedger {
  return {
    state: g.state,
    sentence: scrub(g.sentence, MAX_SENTENCE),
    numbers: g.numbers == null ? null : scrub(g.numbers, MAX_NUMBERS),
    pendingRanges: g.pendingRanges,
    pendingBlocks: g.pendingBlocks,
    parkedRanges: g.parkedRanges,
    parkedBlocks: g.parkedBlocks,
    drainableBlocks: g.drainableBlocks,
    blockedBlocks: g.blockedBlocks,
    drainBlocksPerMin: g.drainBlocksPerMin,
    etaSec: g.etaSec,
  };
}

/** Whitelisted chain-state block; null when the snapshot predates it. */
function chainData(
  snap: MetricsSnapshot,
  scrub: (s: string, max: number) => string,
): WarRoomChain | null {
  const c = snap.chain;
  if (!c) return null;
  const n = c.node;
  const exec = n.execBlocksPerSec;
  return {
    node: {
      state: n.state,
      word: NODE_WORDS[n.state] ?? n.state,
      sentence: scrub(n.sentence, MAX_SENTENCE),
      numbers: n.numbers == null ? null : scrub(n.numbers, MAX_NUMBERS),
      executedHead: n.executedHead,
      consensusTip: n.consensusTip,
      tipKnown: n.tipKnown,
      behindTip: n.behindTip,
      headAgeSec: n.headAgeSec,
      execBlocksPerSec: exec,
      chainBlocksPerSec: n.chainBlocksPerSec,
      etaToTipSec: n.etaToTipSec,
      probeError: n.probeError == null ? null : scrub(n.probeError, 200),
    },
    pipelines: {
      dex: pipelineData(c.pipelines.dex, scrub),
      explorer: c.pipelines.explorer ? pipelineData(c.pipelines.explorer, scrub) : null,
    },
    gaps: {
      dex: ledgerData(c.gaps.dex, scrub),
      explorer: c.gaps.explorer ? ledgerData(c.gaps.explorer, scrub) : null,
    },
    sources: c.sources.roles.slice(0, MAX_CHAIN_ROLES).map((r) => ({
      role: scrub(r.role, 16),
      state: r.state,
      text: scrub(r.text, 300),
    })),
    windows: c.windows.slice(0, MAX_WINDOWS).map((w) => ({
      id: scrub(w.id, 32),
      fromUtc: scrub(w.fromUtc, 5),
      toUtc: scrub(w.toUtc, 5),
      active: w.active,
      note: scrub(w.note, 160),
    })),
    summary: { headline: scrub(c.summary.headline, MAX_SENTENCE), worst: c.summary.worst },
    archiveSlots: {
      executed: n.executedHead !== null ? `executed ${grouped(n.executedHead)}` : "executed —",
      tip:
        (n.consensusTip !== null ? `tip ${grouped(n.consensusTip)}` : "tip unknown") +
        (exec !== null ? ` · ${exec.toFixed(1)} blk/s` : ""),
    },
  };
}

/** Whitelist-construct the data half of the payload from the typed snapshot. */
export function buildWarRoomData(snap: MetricsSnapshot): WarRoomData {
  const redact = redactTermsFor(snap.config.rpcHost);
  const scrub = (s: string, max: number): string => scrubText(s, redact, max);
  const sources = deriveSources(snap, scrub);

  return {
    chainId: snap.config.chainId,
    provider: sources.primary,
    sources,
    chain: chainData(snap, scrub),
    thresholds: {
      indexer: indexerLagThresholds(snap.config.indexerSkipAheadBlocks),
      explorer: explorerLagThresholds(
        snap.config.explorerMaxLagBlocks,
        snap.config.explorerBackfillBlocks,
      ),
    },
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
      errorsPerMin: snap.rpc.errorsPerMin,
      rateLimitHits: snap.rpc.rateLimitHits,
      rateLimitHitsPerMin: snap.rpc.rateLimitHitsPerMin,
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
      liveBlocksPerMin: snap.ingestion.liveBlocksPerMin ?? null,
      replayBlocksPerMin: snap.ingestion.replayBlocksPerMin ?? null,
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
    roster: snap.roster.roles.slice(0, MAX_ROSTER_ROLES).map((r) => ({
      role: scrub(r.role, 16),
      box: scrub(r.box, 32),
      host: scrub(r.host, 48),
      pid: r.pid,
      nodeVersion: scrub(r.nodeVersion, 16),
      startedAt: r.startedAt,
      jobs: r.jobs.slice(0, MAX_ROSTER_JOBS).map((j) => scrub(j, 48)),
      updatedAt: r.updatedAt,
      stale: r.stale,
    })),
    api: {
      requestsPerMin: snap.api.requestsPerMin,
      avgLatencyMs: snap.api.avgLatencyMs,
      totalRequests: snap.api.totalRequests,
      totalErrors: snap.api.totalErrors,
      errorsPerMin: snap.api.errorsPerMin,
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
      statusText:
        id === "rpc" || id === "archive"
          ? sourceStatusText(data, id, status)
          : id === "indexer" || id === "explorer"
            ? ingestStatusText(data, id, status)
            : statusLabel(status),
      alerts: alertsForNode(data, id).map((a) => ({ level: a.level, message: a.message })),
    };
  }
  return { generatedAt: now, ...data, nodes, edges: edgeActivity(data) };
}
