import os from "node:os";

import type { ILifecycle, ILogger } from "../interfaces";
import type { IExplorerMeta } from "../database/repositories/explorer";

/** Shared meta key prefix; one key per process role (e.g. `monitor:roster:explorer`). */
export const ROLE_ROSTER_KEY_PREFIX = "monitor:roster:";
/** A role's report is treated as stale (process likely down) once older than this. */
export const ROLE_ROSTER_STALE_MS = 90_000;

/**
 * This build reads and writes the explorer's history tables on both table
 * shapes and applies retention floors (Explorer Plan A PR-1 and PR-2): every
 * write path is valid on a range-partitioned table, every count reads the
 * catalog only, and every user-facing read stops at the floor. The cutover
 * refuses to partition a table until each role's fresh roster record carries
 * it, because an older build on any role would scan or misread a
 * partitioned table (design §2.3, amendment A4).
 */
export const EXPLORER_STORAGE_CAPABILITY = "explorer-storage/2";

/** What every process running this build advertises in its roster record. */
export const ROLE_CAPABILITIES: readonly string[] = [EXPLORER_STORAGE_CAPABILITY];

/** JSON payload stored under each per-role roster key. */
export interface RoleRosterRecord {
  readonly role: string;
  /** OS hostname of the machine this process runs on. */
  readonly host: string;
  /** Operator-friendly box name (NEST_BOX_LABEL), falling back to the hostname. */
  readonly box: string;
  readonly pid: number;
  readonly nodeVersion: string;
  /** Process boot (unix ms). */
  readonly startedAt: number;
  /** Constructor names of every lifecycle component this process started. */
  readonly jobs: string[];
  /**
   * Contracts this build honors that other components check before acting
   * (e.g. {@link EXPLORER_STORAGE_CAPABILITY}). Absent from records written
   * by older builds, which therefore honor none of them.
   */
  readonly capabilities: string[];
  /** When this record was written (unix ms). */
  readonly updatedAt: number;
}

const MAX_JOBS = 64;

/**
 * Flushes this process's identity — which BOX it runs on and which jobs it
 * started — to the shared meta store, keyed by role, so the ops dashboard
 * (which runs only in the indexer process) can draw the whole fleet: role →
 * machine → job list. Same channel and staleness idiom as
 * {@link RpcFailoverReporter}; born with the 2026-08-25 indexer move, when
 * "which box is that running on?" stopped having a one-word answer.
 *
 * The job list is read through a thunk at flush time, not captured at
 * construction — the startables array is assembled after the reporters are.
 */
export class RoleRosterReporter implements ILifecycle {
  private readonly logger: ILogger;
  private readonly key: string;
  private readonly startedAt = Date.now();
  private timer: NodeJS.Timeout | undefined;
  private running = false;

  constructor(
    private readonly role: string,
    private readonly boxLabel: string | undefined,
    private readonly jobs: () => ILifecycle[],
    private readonly meta: IExplorerMeta,
    logger: ILogger,
    private readonly intervalMs = 30_000,
  ) {
    this.logger = logger.child("role-roster");
    this.key = `${ROLE_ROSTER_KEY_PREFIX}${role}`;
  }

  public async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    await this.flush();
    this.timer = setInterval(() => void this.flush(), Math.max(5_000, this.intervalMs));
    if (typeof this.timer.unref === "function") this.timer.unref();
  }

  public async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    // No goodbye write: the last record ages past ROLE_ROSTER_STALE_MS and the
    // dashboard renders the process as stale — same story as a crash, which is
    // the honest default for "not reporting".
  }

  private async flush(): Promise<void> {
    const host = os.hostname();
    const record: RoleRosterRecord = {
      role: this.role,
      host,
      box: this.boxLabel?.trim() || host,
      pid: process.pid,
      nodeVersion: process.version,
      startedAt: this.startedAt,
      jobs: [...new Set(this.jobs().map((j) => j.constructor.name))].slice(0, MAX_JOBS),
      capabilities: [...ROLE_CAPABILITIES],
      updatedAt: Date.now(),
    };
    try {
      await this.meta.set(this.key, JSON.stringify(record));
    } catch (err) {
      this.logger.debug("Could not persist role roster", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
