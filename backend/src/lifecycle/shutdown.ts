import type { ILifecycle, ILogger } from "../interfaces";

/**
 * How long a stopping process waits for work already in flight (both groups
 * of {@link ShutdownPlan} share it). It must sit below pm2's kill_timeout in
 * ecosystem.config.cjs, with room for {@link SHUTDOWN_CLOSE_MS} and the exit
 * after it; shutdown.test.ts holds the file to that.
 */
export const SHUTDOWN_DRAIN_MS = 12_000;
/**
 * The least time the sinks and the detached work get once the components have
 * settled, however much of the drain budget the components used.
 */
export const SHUTDOWN_SINK_MIN_MS = 1_000;
/** After the drain, how long closing the pools may wait for clients still checked out. */
export const SHUTDOWN_CLOSE_MS = 3_000;

export interface ShutdownStep {
  /** For the logs: which component had not finished in time. */
  readonly name: string;
  readonly stop: () => Promise<void> | void;
}

/**
 * The order a process stops in. Each group's steps are all called at once, in
 * the order given (every component sees its stop signal in the same tick, so
 * none of them starts new work while another drains), and the group is
 * awaited as a whole.
 */
export interface ShutdownPlan {
  /** Every component but the sinks: their stop() resolves once their in-flight work has finished. */
  readonly components: readonly ShutdownStep[];
  /**
   * Stopped once `components` have settled: event handlers whose stop()
   * flushes what the producers (the poller, the gap replayer, the v4
   * reconciler) handed them. Stopping them after the producers means no flush
   * runs while a producer is still dispatching a window. Not stopped at all
   * when a component is still running at the drain deadline (see runShutdown).
   */
  readonly sinks: readonly ShutdownStep[];
  /**
   * Awaited once `components` have settled, after an overrun as well: work
   * the producers fired and did not wait for, which no replay starts again
   * (launch synthesis runs only for a pair seen for the first time).
   */
  readonly detached?: readonly ShutdownStep[];
  /** Run last, once the groups above have settled or the drain budget is spent: the database pools. */
  readonly close: readonly ShutdownStep[];
}

/**
 * Application's plan: every startable that is not a sink is a component, and
 * the sinks stop after them. Within each group the stop signals go out newest
 * first (the reverse of the start order), and `extra` components that are not
 * startables come after the startables.
 */
export function planShutdown(
  startables: readonly ILifecycle[],
  sinks: readonly ILifecycle[],
  extra: {
    readonly components?: readonly ShutdownStep[];
    readonly detached?: readonly ShutdownStep[];
    readonly close: readonly ShutdownStep[];
  },
): ShutdownPlan {
  const sinkSet = new Set<ILifecycle>(sinks);
  const newestFirst = [...startables].reverse();
  const step = (component: ILifecycle): ShutdownStep => ({
    name: component.constructor.name,
    stop: () => component.stop(),
  });
  return {
    components: [...newestFirst.filter((c) => !sinkSet.has(c)).map(step), ...(extra.components ?? [])],
    sinks: newestFirst.filter((c) => sinkSet.has(c)).map(step),
    detached: extra.detached ?? [],
    close: extra.close,
  };
}

export interface ShutdownBudget {
  readonly drainMs: number;
  readonly sinkMinMs: number;
  readonly closeMs: number;
}

export const DEFAULT_SHUTDOWN_BUDGET: ShutdownBudget = {
  drainMs: SHUTDOWN_DRAIN_MS,
  sinkMinMs: SHUTDOWN_SINK_MIN_MS,
  closeMs: SHUTDOWN_CLOSE_MS,
};

export interface ShutdownResult {
  /** Components, sinks and detached work still running when the drain budget ran out (none on a clean stop). */
  readonly unfinished: string[];
  /** Sinks left unflushed because a component overran the drain budget (what they held replays). */
  readonly skippedSinks: string[];
  /** Close steps still pending when their budget ran out. */
  readonly unclosed: string[];
  readonly elapsedMs: number;
}

/**
 * Errors that only mean "the store this work used was closed under it":
 * pg-pool once end() was called, better-sqlite3 once close() was. Nothing but
 * shutdown closes either, so work that outlived the drain budget is the only
 * way to meet one.
 */
const SHUTDOWN_ERROR_PATTERNS: readonly RegExp[] = [
  /Cannot use a pool after calling end on the pool/,
  /The database connection is not open/,
];

export function isShutdownError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  return SHUTDOWN_ERROR_PATTERNS.some((pattern) => pattern.test(message));
}

/**
 * Stop a process in order: every component, then the sinks and the detached
 * work, then the pools. The pools close only after the work that uses them
 * has finished, or once the drain budget is spent; what is still running then
 * is named in one warn line, and the close itself is bounded too, so the
 * process always exits before pm2's kill_timeout. A step that throws is
 * logged and the rest go on.
 */
export async function runShutdown(
  plan: ShutdownPlan,
  logger: ILogger,
  budget: ShutdownBudget = DEFAULT_SHUTDOWN_BUDGET,
  now: () => number = Date.now,
): Promise<ShutdownResult> {
  const started = now();
  const deadline = started + budget.drainMs;
  const components = await settleWithin(plan.components, budget.drainMs, logger, "Error while stopping component");
  // Every producer moves its watermark only after its own flush, so what the
  // sinks hold always belongs to a window that replays. A component still
  // running may be in the middle of such a window. A stop-flush then commits
  // the part dispatched so far, and the producer's own flush may still land
  // the rest: the window is split across two commits, and trader_pnl gets its
  // fills out of order. LiquidityIndexer clears its buffer before it writes,
  // so the close can also cut its stop-flush after the producer has moved its
  // watermark past the reserves that flush took. After an overrun the sinks
  // are therefore left alone, and only the detached work is awaited.
  const skippedSinks = components.length > 0 ? plan.sinks.map((step) => step.name) : [];
  const after = [...(components.length > 0 ? [] : plan.sinks), ...(plan.detached ?? [])];
  const sinkBudget = Math.max(budget.sinkMinMs, deadline - now());
  const sinks = await settleWithin(after, sinkBudget, logger, "Error while stopping component");
  const unfinished = [...components, ...sinks];
  if (unfinished.length > 0) {
    logger.warn("Shutdown drain budget spent; closing the pools under work still running", {
      budgetMs: budget.drainMs,
      stillRunning: unfinished,
      ...(skippedSinks.length > 0 ? { skippedSinks } : {}),
    });
  }
  const unclosed = await settleWithin(plan.close, budget.closeMs, logger, "Error while closing Postgres pool");
  if (unclosed.length > 0) {
    logger.warn("Pools still busy after their close budget; exiting without waiting for them", {
      budgetMs: budget.closeMs,
      stillClosing: unclosed,
    });
  }
  return { unfinished, skippedSinks, unclosed, elapsedMs: now() - started };
}

/**
 * Call every step's stop at once, then wait for all of them or `budgetMs`,
 * whichever comes first. Returns the names of the steps that had not settled.
 */
async function settleWithin(
  steps: readonly ShutdownStep[],
  budgetMs: number,
  logger: ILogger,
  failure: string,
): Promise<string[]> {
  if (steps.length === 0) return [];
  const done = steps.map(() => false);
  const all = Promise.all(
    steps.map(async (step, i) => {
      try {
        await step.stop();
      } catch (err) {
        // A store closed under a step that outlived its budget is the quiet
        // case the budget exists for; anything else is a real failure.
        const meta = { component: step.name, error: err instanceof Error ? err.message : String(err) };
        if (isShutdownError(err)) logger.info(failure, { ...meta, stopping: true });
        else logger.error(failure, meta);
      } finally {
        done[i] = true;
      }
    }),
  );
  let timer: NodeJS.Timeout | undefined;
  // Deliberately not unref'd: if every step is parked on a promise that never
  // settles, this timer is what moves the shutdown on to closing the pools.
  const expired = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, Math.max(0, budgetMs));
  });
  await Promise.race([all, expired]);
  clearTimeout(timer);
  return steps.filter((_, i) => !done[i]).map((step) => step.name);
}
