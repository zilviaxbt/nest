import os from "node:os";
import { statSync } from "node:fs";
import { monitorEventLoopDelay, type IntervalHistogram } from "node:perf_hooks";

import type { ILifecycle, ILogger } from "../interfaces";
import type { ProcessMetrics, StorageMetrics, SystemMetrics } from "./types";

const NS_PER_MS = 1_000_000;

/**
 * Samples host + process resource usage.
 *
 * A couple of metrics can't be read as an instantaneous value: CPU usage and
 * event-loop delay only make sense as a rate/distribution over an interval. So
 * this probe runs a small background timer that periodically computes those and
 * caches the result. Everything else (memory, free RAM, disk) is read live when
 * a snapshot is requested, since those are cheap point-in-time values.
 */
/** Notified after each fresh sample so peak/spike tracking sees every ~2s tick. */
export type SampleListener = (process: ProcessMetrics, system: SystemMetrics) => void;

export class SystemProbe implements ILifecycle {
  private readonly logger: ILogger;
  private readonly loopDelay: IntervalHistogram;
  private timer: NodeJS.Timeout | undefined;
  private sampleListener: SampleListener | undefined;

  private lastCpu = process.cpuUsage();
  private lastCpuAt = process.hrtime.bigint();

  private cpuPercent = 0;
  private loopMeanMs = 0;
  private loopMaxMs = 0;
  private loopP99Ms = 0;

  constructor(
    logger: ILogger,
    private readonly sampleIntervalMs = 2000,
  ) {
    this.logger = logger.child("probe");
    // resolution: how often the timer measures loop delay internally (ms).
    this.loopDelay = monitorEventLoopDelay({ resolution: 20 });
  }

  /**
   * Register a listener invoked after every internal sample (~2s). Used by the
   * peak/spike tracker so short bursts are captured even when no one is polling
   * the dashboard. At most one listener is supported.
   */
  public onSample(listener: SampleListener): void {
    this.sampleListener = listener;
  }

  public async start(): Promise<void> {
    this.loopDelay.enable();
    this.timer = setInterval(() => this.sample(), this.sampleIntervalMs);
    // Don't let this timer keep the process alive on its own.
    this.timer.unref?.();
    this.logger.info("System probe started", { sampleIntervalMs: this.sampleIntervalMs });
  }

  public async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    this.loopDelay.disable();
    this.logger.info("System probe stopped");
  }

  /** Recompute the interval-based metrics (CPU %, event-loop delay). */
  private sample(): void {
    const now = process.hrtime.bigint();
    const elapsedMs = Number(now - this.lastCpuAt) / NS_PER_MS;
    const cpu = process.cpuUsage(this.lastCpu);
    this.lastCpu = process.cpuUsage();
    this.lastCpuAt = now;

    if (elapsedMs > 0) {
      // cpuUsage is in microseconds of CPU time; convert to % of one core.
      const cpuMs = (cpu.user + cpu.system) / 1000;
      this.cpuPercent = (cpuMs / elapsedMs) * 100;
    }

    this.loopMeanMs = this.loopDelay.mean / NS_PER_MS;
    this.loopMaxMs = this.loopDelay.max / NS_PER_MS;
    this.loopP99Ms = this.loopDelay.percentile(99) / NS_PER_MS;
    // Reset so each reading reflects the most recent window, not all of history.
    this.loopDelay.reset();

    // Feed the fresh reading to the peak/spike tracker. Wrapped so a listener
    // fault can never kill the sampling timer.
    if (this.sampleListener) {
      try {
        this.sampleListener(this.processMetrics(), this.systemMetrics());
      } catch (err) {
        this.logger.warn("Sample listener threw", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  /** Point-in-time process resource usage. */
  public processMetrics(): ProcessMetrics {
    const mem = process.memoryUsage();
    return {
      pid: process.pid,
      nodeVersion: process.version,
      uptimeSec: process.uptime(),
      cpuPercent: round(this.cpuPercent),
      memory: {
        rssBytes: mem.rss,
        heapUsedBytes: mem.heapUsed,
        heapTotalBytes: mem.heapTotal,
        externalBytes: mem.external,
      },
      eventLoopDelayMs: {
        mean: round(this.loopMeanMs),
        max: round(this.loopMaxMs),
        p99: round(this.loopP99Ms),
      },
    };
  }

  /** Point-in-time host resource usage. */
  public systemMetrics(): SystemMetrics {
    const cpus = os.cpus();
    const total = os.totalmem();
    const free = os.freemem();
    // Windows reports a meaningless [0,0,0] load average, so hide it there.
    const load = os.platform() === "win32" ? null : os.loadavg()[0] ?? null;
    return {
      platform: os.platform(),
      arch: os.arch(),
      cpuCount: cpus.length,
      cpuModel: cpus[0]?.model?.trim() ?? "unknown",
      loadAvg1: load,
      totalMemBytes: total,
      freeMemBytes: free,
      usedMemPercent: total > 0 ? round(((total - free) / total) * 100) : 0,
    };
  }

  /** On-disk size of the SQLite database (main file + WAL + SHM sidecars). */
  public storageMetrics(databasePath: string): StorageMetrics {
    const main = fileSize(databasePath);
    const wal = fileSize(`${databasePath}-wal`);
    const shm = fileSize(`${databasePath}-shm`);
    return {
      databasePath,
      databaseBytes: main + wal + shm,
      components: { mainBytes: main, walBytes: wal, shmBytes: shm },
    };
  }
}

function fileSize(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

function round(n: number): number {
  return Math.round(n * 100) / 100;
}
