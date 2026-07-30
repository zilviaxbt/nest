import type { Database } from "../database";
import type { ILifecycle, ILogger } from "../interfaces";
import type { MonitorConfig } from "../types";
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
}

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
  private samplesSincePrune = 0;
  private recording = false;

  constructor(
    database: Database,
    private readonly metrics: MetricsService,
    private readonly monitor: MonitorConfig,
    logger: ILogger,
  ) {
    this.logger = logger.child("metrics-history");
    const db = database.db;

    this.insertStmt = db.prepare(`
      INSERT OR REPLACE INTO metrics_history (
        ts, health_score, cpu_percent, rss_bytes, loop_p99_ms,
        rpc_per_min, api_per_min, swaps_per_min, blocks_per_min,
        db_bytes, blocks_behind,
        swap_attempts_per_min, swap_failures_per_min, swap_rate_limited_per_min,
        traffic_req_per_min, traffic_err_per_min, traffic_unique_ips_per_min, traffic_top_ip_share,
        treasury_total_usd, treasury_native_usd, treasury_nest_usd
      ) VALUES (
        @ts, @health_score, @cpu_percent, @rss_bytes, @loop_p99_ms,
        @rpc_per_min, @api_per_min, @swaps_per_min, @blocks_per_min,
        @db_bytes, @blocks_behind,
        @swap_attempts_per_min, @swap_failures_per_min, @swap_rate_limited_per_min,
        @traffic_req_per_min, @traffic_err_per_min, @traffic_unique_ips_per_min, @traffic_top_ip_share,
        @treasury_total_usd, @treasury_native_usd, @treasury_nest_usd
      )
    `);

    this.queryStmt = db.prepare(`
      SELECT ts, health_score, cpu_percent, rss_bytes, loop_p99_ms,
             rpc_per_min, api_per_min, swaps_per_min, blocks_per_min,
             db_bytes, blocks_behind,
             swap_attempts_per_min, swap_failures_per_min, swap_rate_limited_per_min,
             traffic_req_per_min, traffic_err_per_min, traffic_unique_ips_per_min, traffic_top_ip_share,
             treasury_total_usd, treasury_native_usd, treasury_nest_usd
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
    this.timer = setInterval(() => void this.record(), SAMPLE_INTERVAL_MS);
    this.timer.unref?.();
    setTimeout(() => void this.record(), 15_000);
    this.logger.info("Metrics history recorder started", {
      intervalSec: SAMPLE_INTERVAL_MS / 1000,
      retentionDays: RETENTION_DAYS,
    });
  }

  public async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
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
    };
  }

  private async record(): Promise<void> {
    if (this.recording) return;
    this.recording = true;
    try {
      const snap = await this.metrics.snapshot();
      const ts = snap.timestamp;
      this.insertStmt.run({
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
      this.logger.warn("Failed to record metrics history point", {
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
  };
}
