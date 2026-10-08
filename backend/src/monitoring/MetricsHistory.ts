import type { Database } from "../database";
import type { ILifecycle, ILogger } from "../interfaces";
import { BackgroundWork } from "../lifecycle/BackgroundWork";
import type { MonitorConfig } from "../types";
import { KNOWN_WINDOWS } from "./knownWindows";
import type { MetricsService } from "./MetricsService";
import type { MetricsHistoryPoint, MetricsHistoryResponse } from "./types";

/** How often a snapshot is persisted (ms). */
const SAMPLE_INTERVAL_MS = 30_000;
/** Drop points older than this many days. */
const RETENTION_DAYS = 7;
/** Prune stale rows every N samples to avoid running DELETE on every insert. */
const PRUNE_EVERY_SAMPLES = 20;

interface HistoryRow {
  ts: number;
  health_score: number;
  cpu_percent: number;
  rss_bytes: number;
  loop_p99_ms: number;
  rpc_per_min: number;
  api_per_min: number;
  swaps_per_min: number;
  blocks_per_min: number;
  db_bytes: number;
  blocks_behind: number | null;
  swap_attempts_per_min: number;
  swap_failures_per_min: number;
  swap_rate_limited_per_min: number;
  traffic_req_per_min: number;
  traffic_err_per_min: number;
  traffic_unique_ips_per_min: number;
  traffic_top_ip_share: number;
  treasury_total_usd: number | null;
  treasury_native_usd: number | null;
  treasury_nest_usd: number | null;
  node_exec_head: number | null;
  chain_tip: number | null;
  head_age_sec: number | null;
  dex_watermark: number | null;
  explorer_watermark: number | null;
  behind_tip: number | null;
  gap_pending_blocks: number | null;
  explorer_gap_blocks: number | null;
  live_blocks_per_min: number | null;
  replay_blocks_per_min: number | null;
}

/** Chain-state columns, in INSERT/SELECT order (all nullable). */
const CHAIN_COLUMNS = [
  "node_exec_head",
  "chain_tip",
  "head_age_sec",
  "dex_watermark",
  "explorer_watermark",
  "behind_tip",
  "gap_pending_blocks",
  "explorer_gap_blocks",
  "live_blocks_per_min",
  "replay_blocks_per_min",
] as const;

/**
 * Persists condensed metrics snapshots to SQLite so dashboard charts survive
 * backend restarts and browser refreshes.
 *
 * Uses the existing nest.db file (separate table) — no extra services, no new
 * dependencies. A background timer samples every 30s; reads are cheap indexed
 * scans over a bounded retention window (7 days).
 */
export class MetricsHistory implements ILifecycle {
  private readonly logger: ILogger;
  private readonly insertStmt;
  private readonly queryStmt;
  private readonly pruneStmt;
  private timer: NodeJS.Timeout | undefined;
  private kick: NodeJS.Timeout | undefined;
  /** The sample in flight, for stop() to wait on. */
  private readonly background = new BackgroundWork();
  private samplesSincePrune = 0;
  private recording = false;
  /** The chain-state columns this file's table actually has. */
  private readonly chainCols: ReadonlyArray<(typeof CHAIN_COLUMNS)[number]>;

  constructor(
    database: Database,
    private readonly metrics: MetricsService,
    private readonly monitor: MonitorConfig,
    logger: ILogger,
  ) {
    this.logger = logger.child("metrics-history");
    const db = database.db;
    // Roles that open the file without migrating (explorer / api since the
    // indexer left box B) still construct this class: naming a column their
    // table lacks would make prepare() throw at boot. Use what the table has.
    const present = new Set(
      (db.prepare("PRAGMA table_info(metrics_history)").all() as Array<{ name: string }>).map((c) => c.name),
    );
    const chainCols = CHAIN_COLUMNS.filter((c) => present.has(c));
    const chainInsertCols = chainCols.map((c) => `, ${c}`).join("");
    const chainInsertVals = chainCols.map((c) => `, @${c}`).join("");

    this.insertStmt = db.prepare(`
      INSERT OR REPLACE INTO metrics_history (
        ts, health_score, cpu_percent, rss_bytes, loop_p99_ms,
        rpc_per_min, api_per_min, swaps_per_min, blocks_per_min,
        db_bytes, blocks_behind,
        swap_attempts_per_min, swap_failures_per_min, swap_rate_limited_per_min,
        traffic_req_per_min, traffic_err_per_min, traffic_unique_ips_per_min, traffic_top_ip_share,
        treasury_total_usd, treasury_native_usd, treasury_nest_usd${chainInsertCols}
      ) VALUES (
        @ts, @health_score, @cpu_percent, @rss_bytes, @loop_p99_ms,
        @rpc_per_min, @api_per_min, @swaps_per_min, @blocks_per_min,
        @db_bytes, @blocks_behind,
        @swap_attempts_per_min, @swap_failures_per_min, @swap_rate_limited_per_min,
        @traffic_req_per_min, @traffic_err_per_min, @traffic_unique_ips_per_min, @traffic_top_ip_share,
        @treasury_total_usd, @treasury_native_usd, @treasury_nest_usd${chainInsertVals}
      )
    `);
    this.chainCols = chainCols;

    this.queryStmt = db.prepare(`
      SELECT ts, health_score, cpu_percent, rss_bytes, loop_p99_ms,
             rpc_per_min, api_per_min, swaps_per_min, blocks_per_min,
             db_bytes, blocks_behind,
             swap_attempts_per_min, swap_failures_per_min, swap_rate_limited_per_min,
             traffic_req_per_min, traffic_err_per_min, traffic_unique_ips_per_min, traffic_top_ip_share,
             treasury_total_usd, treasury_native_usd, treasury_nest_usd${chainInsertCols}
      FROM metrics_history
      WHERE ts >= @since
      ORDER BY ts ASC
    `);

    this.pruneStmt = db.prepare(`DELETE FROM metrics_history WHERE ts < @cutoff`);
  }

  public async start(): Promise<void> {
    if (!this.monitor.enabled) return;
    // Defer first snapshot — COUNT(*) on multi-million swap rows + RPC head
    // must not compete with Express binding.
    this.background.reset();
    this.timer = setInterval(() => this.background.run(() => this.record()), SAMPLE_INTERVAL_MS);
    this.timer.unref?.();
    this.kick = setTimeout(() => this.background.run(() => this.record()), 15_000);
    this.logger.info("Metrics history recorder started", {
      intervalSec: SAMPLE_INTERVAL_MS / 1000,
      retentionDays: RETENTION_DAYS,
    });
  }

  /** Resolves once the sample in flight is stored (its snapshot reads both stores). */
  public async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    if (this.kick) {
      clearTimeout(this.kick);
      this.kick = undefined;
    }
    await this.background.settle();
    this.logger.info("Metrics history recorder stopped");
  }

  /** Return stored points for the last N hours (capped at retention window). */
  public query(hours: number): MetricsHistoryResponse {
    const cappedHours = Math.max(0.25, Math.min(hours, RETENTION_DAYS * 24));
    const since = Date.now() - cappedHours * 3600 * 1000;
    const rows = this.queryStmt.all({ since }) as HistoryRow[];
    return {
      hours: cappedHours,
      intervalSec: SAMPLE_INTERVAL_MS / 1000,
      retentionDays: RETENTION_DAYS,
      points: rows.map(toPoint),
      windows: KNOWN_WINDOWS.map((w) => ({ id: w.id, fromUtc: w.fromUtc, toUtc: w.toUtc, note: w.note })),
    };
  }

  private async record(): Promise<void> {
    if (this.recording) return;
    this.recording = true;
    try {
      const snap = await this.metrics.snapshot();
      const ts = snap.timestamp;
      const chain = snap.chain;
      const chainValues: Record<(typeof CHAIN_COLUMNS)[number], number | null> = {
        node_exec_head: intOrNull(chain?.node.executedHead),
        chain_tip: intOrNull(chain?.node.consensusTip),
        head_age_sec: intOrNull(chain?.node.headAgeSec),
        dex_watermark: intOrNull(snap.indexer.lastProcessedBlock),
        explorer_watermark: intOrNull(snap.explorer.indexedBlock),
        behind_tip: intOrNull(chain?.node.behindTip),
        gap_pending_blocks: intOrNull(chain?.gaps.dex.pendingBlocks),
        explorer_gap_blocks: intOrNull(chain?.gaps.explorer?.pendingBlocks),
        live_blocks_per_min: numOrNull(snap.ingestion.liveBlocksPerMin),
        replay_blocks_per_min: numOrNull(snap.ingestion.replayBlocksPerMin),
      };
      this.insertStmt.run({
        ...Object.fromEntries(this.chainCols.map((c) => [c, chainValues[c]])),
        ts,
        health_score: snap.health.score,
        cpu_percent: snap.process.cpuPercent,
        rss_bytes: snap.process.memory.rssBytes,
        loop_p99_ms: snap.process.eventLoopDelayMs.p99,
        rpc_per_min: snap.rpc.callsPerMin,
        api_per_min: snap.api.requestsPerMin,
        swaps_per_min: snap.ingestion.swapsPerMin,
        blocks_per_min: snap.ingestion.blocksPerMin,
        db_bytes: snap.storage.databaseBytes,
        blocks_behind: snap.indexer.blocksBehind,
        swap_attempts_per_min: snap.swapOps.rates.attemptsPerMin,
        swap_failures_per_min: snap.swapOps.rates.failuresPerMin,
        swap_rate_limited_per_min: snap.swapOps.rates.rateLimitedPerMin,
        traffic_req_per_min: snap.trafficOps.rates.requestsPerMin,
        traffic_err_per_min: snap.trafficOps.rates.errorsPerMin,
        traffic_unique_ips_per_min: snap.trafficOps.rates.uniqueIpsPerMin,
        traffic_top_ip_share: snap.trafficOps.topIpSharePercent,
        treasury_total_usd: snap.treasury.totalUsd,
        treasury_native_usd: snap.treasury.native.valueUsd,
        treasury_nest_usd: snap.treasury.nest.valueUsd,
      });

      this.samplesSincePrune += 1;
      if (this.samplesSincePrune >= PRUNE_EVERY_SAMPLES) {
        this.samplesSincePrune = 0;
        const cutoff = Date.now() - RETENTION_DAYS * 86400 * 1000;
        const result = this.pruneStmt.run({ cutoff });
        if (result.changes > 0) {
          this.logger.debug("Pruned old metrics history", { removed: result.changes });
        }
      }
    } catch (err) {
      this.background.logFailure(this.logger, "warn", "Failed to record metrics history point", {
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.recording = false;
    }
  }
}

function toPoint(row: HistoryRow): MetricsHistoryPoint {
  return {
    ts: row.ts,
    healthScore: row.health_score,
    cpuPercent: row.cpu_percent,
    rssMb: row.rss_bytes / 1048576,
    loopP99Ms: row.loop_p99_ms,
    rpcPerMin: row.rpc_per_min,
    apiPerMin: row.api_per_min,
    swapsPerMin: row.swaps_per_min,
    blocksPerMin: row.blocks_per_min,
    dbMb: row.db_bytes / 1048576,
    blocksBehind: row.blocks_behind,
    swapAttemptsPerMin: row.swap_attempts_per_min ?? 0,
    swapFailuresPerMin: row.swap_failures_per_min ?? 0,
    swapRateLimitedPerMin: row.swap_rate_limited_per_min ?? 0,
    trafficReqPerMin: row.traffic_req_per_min ?? 0,
    trafficErrPerMin: row.traffic_err_per_min ?? 0,
    trafficUniqueIpsPerMin: row.traffic_unique_ips_per_min ?? 0,
    trafficTopIpSharePercent: row.traffic_top_ip_share ?? 0,
    treasuryTotalUsd: row.treasury_total_usd ?? null,
    treasuryNativeUsd: row.treasury_native_usd ?? null,
    treasuryNestUsd: row.treasury_nest_usd ?? null,
    nodeExecHead: row.node_exec_head ?? null,
    chainTip: row.chain_tip ?? null,
    headAgeSec: row.head_age_sec ?? null,
    dexWatermark: row.dex_watermark ?? null,
    explorerWatermark: row.explorer_watermark ?? null,
    behindTip: row.behind_tip ?? null,
    gapPendingBlocks: row.gap_pending_blocks ?? null,
    explorerGapBlocks: row.explorer_gap_blocks ?? null,
    liveBlocksPerMin: row.live_blocks_per_min ?? null,
    replayBlocksPerMin: row.replay_blocks_per_min ?? null,
  };
}

function intOrNull(v: number | null | undefined): number | null {
  return v == null || !Number.isFinite(v) ? null : Math.round(v);
}

function numOrNull(v: number | null | undefined): number | null {
  return v == null || !Number.isFinite(v) ? null : v;
}
