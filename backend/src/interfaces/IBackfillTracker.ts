import type { BackfillStatus, BackfillTask } from "../monitoring/types";

export interface BackfillUpdate {
  status?: BackfillStatus;
  progressPercent?: number | null;
  current?: number | null;
  total?: number | null;
  detail?: string | null;
}

/**
 * Optional write-side tracker for background backfill jobs.
 * Implementations must be cheap and never throw.
 */
export interface IBackfillTracker {
  update(id: string, update: BackfillUpdate): void;
  start(id: string, total?: number | null, detail?: string): void;
  complete(id: string, detail?: string): void;
  skip(id: string, detail?: string): void;
  fail(id: string, detail?: string): void;
  markComplete(id: string, detail?: string): void;
  snapshot(extra?: BackfillTask[]): BackfillTask[];
}
