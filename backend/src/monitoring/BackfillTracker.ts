import type { BackfillUpdate, IBackfillTracker } from "../interfaces";
import type { BackfillCategory, BackfillStatus, BackfillTask } from "./types";

/** Static metadata for each known backfill job. */
const TASK_DEFS: Record<
  string,
  { category: BackfillCategory; label: string; description: string }
> = {
  "chain-ingestion": {
    category: "ingestion",
    label: "On-chain event ingestion",
    description: "Pairs, swaps, and liquidity events from blockchain logs",
  },
  "explorer-ingestion": {
    category: "ingestion",
    label: "Explorer full-block ingestion",
    description: "Blocks, txns, logs & transfers for Nest Explorer + Maps",
  },
  "explorer-receipts": {
    category: "ingestion",
    label: "Explorer receipt backfill",
    description: "Gas used, fee & status for indexed transactions",
  },
  "gap-backlog": {
    category: "ingestion",
    label: "Gap backlog drain",
    description: "Skipped block ranges being replayed into complete history",
  },
  "v4-init-prepass": {
    category: "ingestion",
    label: "v4 pool pre-registration",
    description: "v4 pools initialized inside skipped ranges, registered ahead of replay",
  },
  "v4-pools": {
    category: "ingestion",
    label: "v4 Initialize history",
    description: "One-time walk registering v4 pools created before enablement",
  },
  "v4-swap-reconcile": {
    category: "ingestion",
    label: "v4 swap reconciliation",
    description: "Refills v4 swaps dropped while their pool was not yet registered",
  },
  candles: {
    category: "aggregates",
    label: "OHLC candles",
    description: "Chart candlesticks built from retained swap history",
  },
  "pair-hourly": {
    category: "aggregates",
    label: "24h volume & price stats",
    description: "Hourly pair buckets for rolling volume and price change",
  },
  "trader-stats": {
    category: "aggregates",
    label: "Top traders rollup",
    description: "Per-pair trader volume leaderboard from swap history",
  },
  "swap-archive": {
    category: "aggregates",
    label: "Permanent swap archive",
    description: "Compact per-address swap history kept forever",
  },
  "token-listings": {
    category: "aggregates",
    label: "Token screener listings",
    description: "Pre-aggregated token rows for the screener API",
  },
  supply: {
    category: "metadata",
    label: "Token total supply",
    description: "ERC-20 supply reads for market cap / FDV",
  },
  "logo-onchain": {
    category: "metadata",
    label: "On-chain token logos",
    description: "logo() contract reads for tokens missing artwork",
  },
  "logo-dexscreener": {
    category: "metadata",
    label: "DexScreener logo fallback",
    description: "External logo URLs for tokens without on-chain artwork",
  },
  launches: {
    category: "launches",
    label: "Launchpad history",
    description: "Historical NOXA Fun launches beyond the live poller window",
  },
};

interface TaskState {
  status: BackfillStatus;
  progressPercent: number | null;
  current: number | null;
  total: number | null;
  detail: string | null;
  startedAtMs: number | null;
}

/**
 * In-memory progress registry for background backfill jobs.
 */
export class BackfillTracker implements IBackfillTracker {
  private readonly state = new Map<string, TaskState>();

  public update(id: string, update: BackfillUpdate): void {
    const prev = this.state.get(id) ?? defaultState();
    const next: TaskState = {
      status: update.status ?? prev.status,
      progressPercent: update.progressPercent !== undefined ? update.progressPercent : prev.progressPercent,
      current: update.current !== undefined ? update.current : prev.current,
      total: update.total !== undefined ? update.total : prev.total,
      detail: update.detail !== undefined ? update.detail : prev.detail,
      startedAtMs: prev.startedAtMs,
    };
    if (next.status === "running" && next.startedAtMs === null) {
      next.startedAtMs = Date.now();
    }
    this.state.set(id, next);
  }

  public start(id: string, total?: number | null, detail?: string): void {
    const prev = this.state.get(id);
    this.state.set(id, {
      ...(prev ?? defaultState()),
      status: "running",
      progressPercent: total ? 0 : null,
      current: 0,
      total: total ?? null,
      detail: detail ?? null,
      startedAtMs: Date.now(),
    });
  }

  public complete(id: string, detail?: string): void {
    this.update(id, {
      status: "complete",
      progressPercent: 100,
      detail: detail ?? null,
    });
  }

  public skip(id: string, detail?: string): void {
    this.update(id, {
      status: "skipped",
      progressPercent: 100,
      detail: detail ?? null,
    });
  }

  public fail(id: string, detail?: string): void {
    this.update(id, {
      status: "failed",
      detail: detail ?? null,
    });
  }

  public markComplete(id: string, detail?: string): void {
    if (this.state.get(id)?.status === "running") return;
    this.complete(id, detail);
  }

  public snapshot(extra: BackfillTask[] = []): BackfillTask[] {
    const tasks: BackfillTask[] = [...extra];
    const seen = new Set(extra.map((t) => t.id));

    for (const [id, state] of this.state) {
      if (seen.has(id)) continue;
      const def = TASK_DEFS[id];
      if (!def) continue;
      tasks.push(toTask(id, def, state));
    }

    return sortTasks(tasks);
  }
}

function defaultState(): TaskState {
  return {
    status: "pending",
    progressPercent: null,
    current: null,
    total: null,
    detail: null,
    startedAtMs: null,
  };
}

function computeEtaSec(state: TaskState): number | null {
  if (state.status !== "running" || state.startedAtMs === null) return null;
  const elapsedSec = (Date.now() - state.startedAtMs) / 1000;
  if (elapsedSec < 3) return null;

  if (
    state.progressPercent !== null &&
    state.progressPercent > 0.5 &&
    state.progressPercent < 100
  ) {
    return Math.round(elapsedSec * (100 / state.progressPercent - 1));
  }

  if (
    state.current !== null &&
    state.total !== null &&
    state.current > 0 &&
    state.total > state.current
  ) {
    const rate = state.current / elapsedSec;
    if (rate > 0) return Math.round((state.total - state.current) / rate);
  }

  return null;
}

function toTask(
  id: string,
  def: { category: BackfillCategory; label: string; description: string },
  state: TaskState,
): BackfillTask {
  return {
    id,
    ...def,
    status: state.status,
    progressPercent: state.progressPercent,
    current: state.current,
    total: state.total,
    detail: state.detail,
    etaSec: computeEtaSec(state),
  };
}

function sortTasks(tasks: BackfillTask[]): BackfillTask[] {
  const categoryOrder: BackfillCategory[] = ["ingestion", "aggregates", "metadata", "launches"];
  const statusOrder: Record<BackfillStatus, number> = {
    running: 0,
    failed: 1,
    pending: 2,
    complete: 3,
    skipped: 4,
  };
  return tasks.sort((a, b) => {
    const cat = categoryOrder.indexOf(a.category) - categoryOrder.indexOf(b.category);
    if (cat !== 0) return cat;
    return statusOrder[a.status] - statusOrder[b.status];
  });
}

export { TASK_DEFS };
