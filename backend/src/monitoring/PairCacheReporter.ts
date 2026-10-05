import type { ILifecycle, ILogger, IPairRepository } from "../interfaces";

/** How often the pairs-by-token cache counters are logged and reset. */
export const PAIR_CACHE_REPORT_MS = 60_000;

/**
 * Logs the pairs-by-token cache's hit/miss/expiry/eviction counters once a
 * minute and resets them, so the cache's real behaviour in production can be
 * read from the ops log instead of inferred from database statement rates.
 *
 * WHY (2026-10-05): after the cache was made LRU (#68) the pairs-by-token
 * read still ran ~2,000 times a second, but with the gap replayer, the v4
 * reconciler and the live tail all valuing swaps at once the database-side
 * rate could not say whether the cache was missing or the workload had
 * grown. Stores without the cache (SQLite) report nothing.
 */
export class PairCacheReporter implements ILifecycle {
  private readonly logger: ILogger;
  private timer?: ReturnType<typeof setInterval>;

  constructor(
    private readonly pairs: Pick<IPairRepository, "listByTokenCacheStats">,
    logger: ILogger,
    private readonly intervalMs = PAIR_CACHE_REPORT_MS,
  ) {
    this.logger = logger.child("pair-cache");
  }

  public async start(): Promise<void> {
    if (this.timer || !this.pairs.listByTokenCacheStats) return;
    this.timer = setInterval(() => this.report(), this.intervalMs);
    this.timer.unref?.();
  }

  public async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  /** One report line; public so tests drive it directly. Returns what was logged, or null. */
  public report(): Record<string, number> | null {
    const stats = this.pairs.listByTokenCacheStats?.(true);
    if (!stats) return null;
    const lookups = stats.hits + stats.misses;
    const joined = stats.joined ?? 0;
    // `queries` is what reached the database: every miss that did not join an
    // in-flight fetch. hitRate is the share served from memory with no wait;
    // `served` adds the joiners, who waited on someone else's query.
    const line = {
      ...stats,
      lookups,
      queries: stats.misses - joined,
      hitRate: lookups === 0 ? 1 : Math.round((stats.hits / lookups) * 1000) / 1000,
      served: lookups === 0 ? 1 : Math.round(((stats.hits + joined) / lookups) * 1000) / 1000,
    };
    this.logger.info("pairs-by-token cache", line);
    return line;
  }
}
