import type { ILogger, LogMeta } from "../interfaces";

/**
 * The part of a component's stop() that waits for its work.
 *
 * Application closes the database pools only once every component's stop()
 * has resolved, or the shutdown budget has run out (see shutdown.ts). A stop()
 * that only clears its timers resolves while a tick it already started is
 * still running, and that tick then meets a closed pool: "Cannot use a pool
 * after calling end on the pool", logged at ERROR by the exiting process on
 * every restart (2026-10-07 22:30Z, the box explorer and the node-VM indexer).
 *
 * A component registers what it launches (its loop, each interval tick) with
 * {@link track} or {@link run}, sleeps through {@link sleep}, and ends its
 * stop() with `await this.background.settle()`. settle() wakes every sleep at
 * once and resolves when all tracked work has finished. The work keeps its own
 * error handling, and settle() never rejects.
 */
export class BackgroundWork {
  private readonly pending = new Set<Promise<unknown>>();
  private readonly wakers = new Set<() => void>();
  private stopRequested = false;

  /** True from settle() until the next reset(); loops treat it as their exit signal. */
  public get stopping(): boolean {
    return this.stopRequested;
  }

  /** Re-arm after a stop, for a component that is started again. */
  public reset(): void {
    this.stopRequested = false;
  }

  /** Remember `work` until it settles; the returned promise has the same outcome. */
  public track<T>(work: Promise<T>): Promise<T> {
    const tracked = work.finally(() => {
      this.pending.delete(tracked);
    });
    this.pending.add(tracked);
    return tracked;
  }

  /** Stop waiting for `tracked` (a promise track() returned); settle() no longer waits for it. */
  public forget(tracked: Promise<unknown>): void {
    this.pending.delete(tracked);
  }

  /**
   * Start `fn` and track it: the shape of a timer or interval tick. Once
   * stopping, a tick that fires anyway (a timer the component did not keep)
   * does not start. A rejection is not swallowed: as with `void this.tick()`,
   * it reaches the process's unhandledRejection handler.
   */
  public run(fn: () => Promise<unknown>): void {
    if (this.stopRequested) return;
    void this.track(fn());
  }

  /**
   * A timed wait that settle() cuts short; it resolves at once while stopping.
   * `unref` is for a component whose own sleep timer did not hold the process.
   */
  public sleep(ms: number, options: { unref?: boolean } = {}): Promise<void> {
    if (this.stopRequested) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const wake = (): void => {
        clearTimeout(timer);
        this.wakers.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      if (options.unref) timer.unref?.();
      this.wakers.add(wake);
    });
  }

  /** Begin stopping: wake every sleep, then wait until all tracked work has settled. */
  public async settle(): Promise<void> {
    this.stopRequested = true;
    for (const wake of [...this.wakers]) wake();
    while (this.pending.size > 0) {
      await Promise.allSettled([...this.pending]);
    }
  }

  /**
   * Report a failure a loop caught: at `level` normally, and at info tagged
   * `stopping: true` once stop() has begun. Work cut off by shutdown (a tick
   * that outlived the drain budget and met the closed pool) is a quiet stop,
   * not an error: its watermark or ledger row only moves on success, so the
   * next boot does that work again.
   */
  public logFailure(logger: ILogger, level: "warn" | "error", message: string, meta?: LogMeta): void {
    if (this.stopRequested) logger.info(message, { ...meta, stopping: true });
    else logger[level](message, meta);
  }
}
