/**
 * Run an async mapper over items with a bounded number of workers.
 * Used to fetch many transaction receipts per block without overwhelming the RPC
 * or exhausting sockets, while still being far faster than sequential fetching.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  if (items.length === 0) return results;

  const workerCount = Math.max(1, Math.min(limit, items.length));
  let cursor = 0;

  const runWorker = async (): Promise<void> => {
    let processed = 0;
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await fn(items[index], index);
      // Yield periodically so Express can serve while dispatch does sync DB work.
      processed += 1;
      if (processed % 8 === 0) {
        await new Promise<void>((r) => setImmediate(r));
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, runWorker));
  return results;
}

/**
 * Paces async operations to a maximum *average* rate (requests per second),
 * spacing them EVENLY over time instead of letting them fire in bursts.
 *
 * Robinhood Chain's public RPC enforces a token-bucket rate limit. Empirically:
 * evenly-paced requests up to ~30/s succeed with zero 429s, but bursts (many
 * concurrent requests at once) instantly drain the bucket and trigger a 429
 * storm the endpoint then *penalises* — dropping effective throughput to a
 * fraction of the sustained rate. A plain concurrency cap ({@link Semaphore})
 * cannot prevent bursts, so full-block explorer ingestion (2 RPC calls/block on
 * a 10 block/s chain) drowns in 429s and never catches up.
 *
 * This limiter reserves an evenly-spaced time slot for every call, so N callers
 * running concurrently are still throttled to the configured average rate with
 * even spacing. A small burst allowance lets short idle gaps be used up quickly
 * without overwhelming the endpoint.
 *
 * "Unpaced" mode (RPC_MAX_RPS=0, self-hosted node) is deliberately NOT modelled
 * here: against a local node request rate is the wrong knob entirely — bounding
 * in-flight load is the {@link Semaphore}'s job — so {@link HttpChainClient}
 * skips `acquire()` altogether rather than asking this class for an infinite rate.
 */
export class RateLimiter {
  private readonly intervalMs: number;
  private readonly maxBurst: number;
  private nextSlot = 0;

  /**
   * @param ratePerSec Sustained average operations per second (must be > 0).
   * @param maxBurst   How many operations may fire back-to-back after an idle
   *                   gap before even pacing kicks in. Keep small to stay under
   *                   the endpoint's burst tolerance.
   */
  constructor(ratePerSec: number, maxBurst = 4) {
    this.intervalMs = 1000 / Math.max(0.001, ratePerSec);
    this.maxBurst = Math.max(1, maxBurst);
  }

  /** Resolve when it is this caller's turn to fire, honouring the average rate. */
  public async acquire(): Promise<void> {
    const now = Date.now();
    // Don't let the reservation clock trail more than `maxBurst` intervals behind
    // real time: after a long idle period we grant a small burst, not a flood.
    const floor = now - this.intervalMs * this.maxBurst;
    const slot = Math.max(this.nextSlot, floor);
    this.nextSlot = slot + this.intervalMs;
    const wait = slot - now;
    if (wait > 0) await sleep(wait);
  }

  /**
   * Hold every caller back for `ms` from now: no slot is granted before the
   * pause ends, after which pacing resumes evenly. A token bucket refills only
   * while nobody draws on it, so a 429 must quiet the whole client, not just
   * the call that got it. Slots granted before the pause keep their times.
   */
  public pause(ms: number): void {
    this.nextSlot = Math.max(this.nextSlot, Date.now() + Math.max(0, ms));
  }
}

/**
 * Bounds how many async operations run at once. Used to keep the indexer from
 * bursting requests at a rate-limited RPC endpoint.
 */
export class Semaphore {
  private active = 0;
  private readonly queue: Array<() => void> = [];

  constructor(private readonly max: number) {}

  public async acquire(): Promise<() => void> {
    if (this.active >= this.max) {
      await new Promise<void>((resolve) => this.queue.push(resolve));
    }
    this.active += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active -= 1;
      const next = this.queue.shift();
      if (next) next();
    };
  }
}

/**
 * Reject a promise if it does not settle within `timeoutMs`. Used to bound calls
 * (like network detection) that would otherwise hang while the socket is down.
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Operation timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}
