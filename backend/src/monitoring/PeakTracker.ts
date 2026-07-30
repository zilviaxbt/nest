import type { Database } from "../database";
import type { ILifecycle, ILogger } from "../interfaces";
import { suggestVcpu, VCPU_ELEVATED_THRESHOLD } from "./capacity";
import type { PeakMetrics, PeakSample, ProcessMetrics, SpikeEvent, SystemMetrics } from "./types";

/** Metric keys stored in the `metrics_peaks` table (one row each). */
const PEAK_CPU = "cpu_percent";
const PEAK_RSS = "rss_bytes";
const PEAK_HOST_RAM = "host_ram_percent";
const PEAK_LOOP_P99 = "loop_p99_ms";
const PEAK_VCPU = "suggested_vcpu";
/** Special row that records when tracking first began. */
const PEAK_SINCE = "__since__";

const PEAK_KEYS = [PEAK_CPU, PEAK_RSS, PEAK_HOST_RAM, PEAK_LOOP_P99, PEAK_VCPU] as const;

/**
 * CPU% at/above which a "spike episode" is considered active. Aligned with the
 * capacity planner's elevated threshold so a logged spike always corresponds to
 * the moment the recommendation jumps toward 4 vCPU.
 */
const SPIKE_ENTER_PERCENT = VCPU_ELEVATED_THRESHOLD;
/** CPU% must fall below this to close an episode (hysteresis, avoids flapping). */
const SPIKE_EXIT_PERCENT = 55;
/** Only log/record a fresh CPU peak once it clears this floor (ignore idle noise). */
const CPU_PEAK_LOG_FLOOR = 50;
/** Keep at most this many spike episodes for the dashboard log. */
const MAX_SPIKES = 100;
/** Number of spikes surfaced in a snapshot (newest first). */
const SNAPSHOT_SPIKES = 25;
/** Drop spike rows older than this many days. */
const SPIKE_RETENTION_DAYS = 30;

interface PeakRow {
  metric: string;
  value: number;
  ts: number;
}

interface SpikeRow {
  ts: number;
  ended_ts: number;
  duration_ms: number;
  cpu_percent: number;
  rss_bytes: number;
  host_ram_percent: number;
  loop_p99_ms: number;
  suggested_vcpu: number;
}

/** A spike episode still in progress; peaks accumulate until CPU drops back. */
interface OpenEpisode {
  startTs: number;
  lastAboveTs: number;
  cpuPercent: number;
  rssBytes: number;
  hostRamPercent: number;
  loopP99Ms: number;
  suggestedVcpu: number;
}

/**
 * Tracks the highest usage values ever reached (CPU, RAM, event-loop delay, and
 * recommended vCPU) plus a log of recent CPU spike episodes.
 *
 * Why this exists: the live snapshot only reflects the instant it is polled, so
 * the short bursts that spin up the fans — and briefly push the capacity planner
 * from 1 toward 4 vCPU — are invisible unless you happen to be watching. This
 * tracker is fed by the {@link SystemProbe}'s ~2s sampling loop (independent of
 * whether anyone has the dashboard open), remembers the worst it has seen, and
 * persists peaks + spikes to SQLite so they survive restarts.
 */
export class PeakTracker implements ILifecycle {
  private readonly logger: ILogger;
  private readonly upsertPeakStmt;
  private readonly insertSpikeStmt;
  private readonly pruneSpikeStmt;

  private since = Date.now();
  private readonly peaks = new Map<string, PeakSample>();
  /** Recent spike episodes, newest first. */
  private recentSpikes: SpikeEvent[] = [];
  private episode: OpenEpisode | null = null;

  constructor(database: Database, logger: ILogger) {
    this.logger = logger.child("peaks");
    const db = database.db;

    this.upsertPeakStmt = db.prepare(`
      INSERT INTO metrics_peaks (metric, value, ts) VALUES (@metric, @value, @ts)
      ON CONFLICT(metric) DO UPDATE SET value = @value, ts = @ts
    `);
    this.insertSpikeStmt = db.prepare(`
      INSERT OR REPLACE INTO metrics_spikes (
        ts, ended_ts, duration_ms, cpu_percent, rss_bytes,
        host_ram_percent, loop_p99_ms, suggested_vcpu
      ) VALUES (
        @ts, @ended_ts, @duration_ms, @cpu_percent, @rss_bytes,
        @host_ram_percent, @loop_p99_ms, @suggested_vcpu
      )
    `);
    this.pruneSpikeStmt = db.prepare(`DELETE FROM metrics_spikes WHERE ts < @cutoff`);

    this.loadFromDb(db);
  }

  public async start(): Promise<void> {
    this.logger.info("Peak tracker ready", {
      since: new Date(this.since).toISOString(),
      peakCpu: this.peaks.get(PEAK_CPU)?.value ?? 0,
      spikesLogged: this.recentSpikes.length,
    });
  }

  public async stop(): Promise<void> {
    // Persist an in-flight episode so a spike ending at shutdown isn't lost.
    if (this.episode) this.closeEpisode(Date.now());
  }

  /**
   * Fold one probe sample into the peaks + spike log. Called at the probe's
   * cadence (~2s). Cheap: a few comparisons, and a DB write only when a new peak
   * is set or a spike episode ends.
   */
  public observe(process: ProcessMetrics, system: SystemMetrics): void {
    const now = Date.now();
    const cpu = process.cpuPercent;
    const rss = process.memory.rssBytes;
    const hostRam = system.usedMemPercent;
    const loopP99 = process.eventLoopDelayMs.p99;
    const vcpu = suggestVcpu(cpu, system.cpuCount);

    this.recordPeak(PEAK_RSS, rss, now);
    this.recordPeak(PEAK_HOST_RAM, hostRam, now);
    this.recordPeak(PEAK_LOOP_P99, loopP99, now);
    if (this.recordPeak(PEAK_VCPU, vcpu, now) && vcpu > 1) {
      this.logger.info("Capacity planner reached a new peak recommendation", {
        suggestedVcpu: vcpu,
        cpuPercent: cpu,
      });
    }
    if (this.recordPeak(PEAK_CPU, cpu, now) && cpu >= CPU_PEAK_LOG_FLOOR) {
      this.logger.info("New process CPU peak", {
        cpuPercent: cpu,
        rssMb: Math.round(rss / 1048576),
        suggestedVcpu: vcpu,
      });
    }

    this.trackSpike(now, cpu, rss, hostRam, loopP99, vcpu);
  }

  /** All-time peaks + recent spike log for the dashboard. */
  public snapshot(): PeakMetrics {
    return {
      since: this.since,
      cpuPercent: this.peakOf(PEAK_CPU),
      rssBytes: this.peakOf(PEAK_RSS),
      hostRamPercent: this.peakOf(PEAK_HOST_RAM),
      loopP99Ms: this.peakOf(PEAK_LOOP_P99),
      suggestedVcpu: this.peakOf(PEAK_VCPU),
      recentSpikes: this.spikesForSnapshot(),
    };
  }

  private peakOf(metric: string): PeakSample {
    return this.peaks.get(metric) ?? { value: 0, at: 0 };
  }

  /** Include the still-open episode (as a provisional entry) at the top. */
  private spikesForSnapshot(): SpikeEvent[] {
    const closed = this.recentSpikes.slice(0, SNAPSHOT_SPIKES);
    if (!this.episode) return closed;
    const open = this.episodeToEvent(this.episode, this.episode.lastAboveTs);
    return [open, ...closed].slice(0, SNAPSHOT_SPIKES);
  }

  /** Update a peak if the value is a new high; returns true when it was raised. */
  private recordPeak(metric: string, value: number, at: number): boolean {
    const current = this.peaks.get(metric);
    if (current && value <= current.value) return false;
    this.peaks.set(metric, { value, at });
    this.persistPeak(metric, value, at);
    return true;
  }

  private trackSpike(
    now: number,
    cpu: number,
    rss: number,
    hostRam: number,
    loopP99: number,
    vcpu: number,
  ): void {
    if (this.episode) {
      // Accumulate the worst values seen during the ongoing episode.
      const e = this.episode;
      e.cpuPercent = Math.max(e.cpuPercent, cpu);
      e.rssBytes = Math.max(e.rssBytes, rss);
      e.hostRamPercent = Math.max(e.hostRamPercent, hostRam);
      e.loopP99Ms = Math.max(e.loopP99Ms, loopP99);
      e.suggestedVcpu = Math.max(e.suggestedVcpu, vcpu);
      if (cpu >= SPIKE_EXIT_PERCENT) {
        e.lastAboveTs = now;
      } else {
        // Ended: close on the last sample that was still elevated.
        this.closeEpisode(e.lastAboveTs);
      }
      return;
    }

    if (cpu >= SPIKE_ENTER_PERCENT) {
      this.episode = {
        startTs: now,
        lastAboveTs: now,
        cpuPercent: cpu,
        rssBytes: rss,
        hostRamPercent: hostRam,
        loopP99Ms: loopP99,
        suggestedVcpu: vcpu,
      };
    }
  }

  private closeEpisode(endedTs: number): void {
    const e = this.episode;
    if (!e) return;
    this.episode = null;
    const event = this.episodeToEvent(e, endedTs);
    this.recentSpikes.unshift(event);
    if (this.recentSpikes.length > MAX_SPIKES) this.recentSpikes.length = MAX_SPIKES;
    this.persistSpike(event);
    this.logger.info("CPU spike ended", {
      peakCpuPercent: event.cpuPercent,
      durationSec: Math.round(event.durationMs / 1000),
      peakRssMb: Math.round(event.rssBytes / 1048576),
      peakHostRamPercent: Math.round(event.hostRamPercent),
      peakSuggestedVcpu: event.suggestedVcpu,
    });
  }

  private episodeToEvent(e: OpenEpisode, endedTs: number): SpikeEvent {
    return {
      ts: e.startTs,
      endedTs,
      durationMs: Math.max(0, endedTs - e.startTs),
      cpuPercent: e.cpuPercent,
      rssBytes: e.rssBytes,
      hostRamPercent: e.hostRamPercent,
      loopP99Ms: e.loopP99Ms,
      suggestedVcpu: e.suggestedVcpu,
    };
  }

  private persistPeak(metric: string, value: number, ts: number): void {
    try {
      this.upsertPeakStmt.run({ metric, value, ts });
    } catch (err) {
      this.logger.warn("Failed to persist peak", {
        metric,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private persistSpike(event: SpikeEvent): void {
    try {
      this.insertSpikeStmt.run({
        ts: event.ts,
        ended_ts: event.endedTs,
        duration_ms: event.durationMs,
        cpu_percent: event.cpuPercent,
        rss_bytes: event.rssBytes,
        host_ram_percent: event.hostRamPercent,
        loop_p99_ms: event.loopP99Ms,
        suggested_vcpu: event.suggestedVcpu,
      });
      const cutoff = Date.now() - SPIKE_RETENTION_DAYS * 86400 * 1000;
      this.pruneSpikeStmt.run({ cutoff });
    } catch (err) {
      this.logger.warn("Failed to persist spike", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private loadFromDb(db: Database["db"]): void {
    try {
      const rows = db.prepare(`SELECT metric, value, ts FROM metrics_peaks`).all() as PeakRow[];
      for (const row of rows) {
        if (row.metric === PEAK_SINCE) {
          this.since = row.ts;
          continue;
        }
        if ((PEAK_KEYS as readonly string[]).includes(row.metric)) {
          this.peaks.set(row.metric, { value: row.value, at: row.ts });
        }
      }
      // First-ever run: stamp the tracking start so "since" is meaningful.
      if (!rows.some((r) => r.metric === PEAK_SINCE)) {
        this.since = Date.now();
        this.persistPeak(PEAK_SINCE, 0, this.since);
      }

      const spikeRows = db
        .prepare(`SELECT * FROM metrics_spikes ORDER BY ts DESC LIMIT @limit`)
        .all({ limit: MAX_SPIKES }) as SpikeRow[];
      this.recentSpikes = spikeRows.map(toSpikeEvent);
    } catch (err) {
      this.logger.warn("Failed to load persisted peaks/spikes", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

function toSpikeEvent(row: SpikeRow): SpikeEvent {
  return {
    ts: row.ts,
    endedTs: row.ended_ts,
    durationMs: row.duration_ms,
    cpuPercent: row.cpu_percent,
    rssBytes: row.rss_bytes,
    hostRamPercent: row.host_ram_percent,
    loopP99Ms: row.loop_p99_ms,
    suggestedVcpu: row.suggested_vcpu,
  };
}
