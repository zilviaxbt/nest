import type { IChainClient, ILogDecoder, ILogger } from "../../interfaces";
import type { DecodedEvent, Log } from "../../types";
import type { V4PoolIndexer } from "./V4PoolIndexer";

/** Shortest interval between two "skipped a block" log lines. */
export const SKIPPED_BLOCK_LOG_INTERVAL_MS = 60_000;
/** Skipped block numbers kept for a walk's summary line. */
const SKIPPED_SAMPLE_MAX = 20;

/**
 * Single blocks a split getLogs walk gave up on. A skipped block is one the
 * walk's cursor moves past unscanned, so it is counted for the walk's summary
 * and sampled by number for re-checking; the log line is rate-limited because a
 * provider outage turns every leaf of the range split into a skip.
 */
export class SkippedBlocks {
  public count = 0;
  public readonly sample: number[] = [];
  private lastLogAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly logger: ILogger,
    private readonly now: () => number = Date.now,
  ) {}

  public record(block: number, err: unknown): void {
    this.count += 1;
    if (this.sample.length < SKIPPED_SAMPLE_MAX) this.sample.push(block);
    const at = this.now();
    if (at - this.lastLogAt < SKIPPED_BLOCK_LOG_INTERVAL_MS) return;
    this.lastLogAt = at;
    this.logger.info("getLogs failed for a single block; skipped it", {
      block,
      skippedSoFar: this.count,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** What a split walk does when a single block still fails. */
export type SingleBlockFailure =
  | { readonly mode: "skip"; readonly skipped: SkippedBlocks }
  | { readonly mode: "throw" };

/**
 * Address+topic-filtered getLogs over [from, to], halving the range whenever
 * the provider rejects it. A failing single block is either recorded and
 * dropped (`skip`) or rethrown (`throw`) so the caller's checkpoint stays
 * below it.
 */
export async function getLogsSplit(
  client: IChainClient,
  filter: { readonly address: string[]; readonly topics: ReadonlyArray<string | string[] | null> },
  from: number,
  to: number,
  onSingleBlockFailure: SingleBlockFailure,
): Promise<Log[]> {
  try {
    return await client.getLogs({ fromBlock: from, toBlock: to, address: filter.address, topics: filter.topics });
  } catch (err) {
    if (to > from) {
      const mid = Math.floor((from + to) / 2);
      return [
        ...(await getLogsSplit(client, filter, from, mid, onSingleBlockFailure)),
        ...(await getLogsSplit(client, filter, mid + 1, to, onSingleBlockFailure)),
      ];
    }
    if (onSingleBlockFailure.mode === "throw") throw err;
    onSingleBlockFailure.skipped.record(from, err);
    return [];
  }
}

export interface InitializeBatchResult {
  /** Registrable Initializes (manager-set emitter, well-formed) in the batch. */
  seen: number;
  /** Of those, pools that had no pair row and were handed to the pool indexer. */
  registered: number;
  /**
   * Block of the first log left unprocessed because the run was cancelled;
   * undefined when the whole batch was processed. Every log BEFORE it in
   * processing order was handled, so a checkpoint may move up to (not past) it.
   */
  stoppedAtBlock?: number;
}

export interface InitializeBatchOptions {
  readonly isRunning: () => boolean;
  /** Pause after each registration (metadata ensure costs eth_calls and writes). */
  readonly eventPauseMs: number;
  /** Block → timestamp memo shared across a walk's batches. */
  readonly tsByBlock: Map<number, number>;
  /** Awaited before every `gateEvery`-th registration; false means cancelled. */
  readonly gate?: () => Promise<boolean>;
  readonly gateEvery?: number;
}

/** Memo bound: a long walk touches many distinct blocks. */
const TS_MEMO_MAX = 10_000;

/**
 * Feeds a batch of PoolManager Initialize logs, in the given order, through
 * the live path's V4PoolIndexer — but only for pools that have no pair row yet
 * (one batched existence read per batch). Skipping known pools keeps a re-scan
 * idempotent AND write-free: the live path's upsert would rewrite the row and
 * spend a block-timestamp RPC per pool for nothing.
 */
export async function registerInitializes(
  logs: readonly Log[],
  deps: { readonly client: IChainClient; readonly decoder: ILogDecoder; readonly poolIndexer: V4PoolIndexer },
  opts: InitializeBatchOptions,
): Promise<InitializeBatchResult> {
  const items: Array<{ log: Log; event: DecodedEvent; address: string } | null> = logs.map((log) => {
    const event = deps.decoder.decode(log);
    const address = event ? deps.poolIndexer.registrableAddress(event) : null;
    return event && address ? { log, event, address } : null;
  });
  const candidates = items.filter((i): i is NonNullable<typeof i> => i !== null);
  const result: InitializeBatchResult = { seen: candidates.length, registered: 0 };
  if (candidates.length === 0) return result;

  const done = await deps.poolIndexer.knownPools(candidates.map((c) => c.address));
  const gateEvery = Math.max(1, opts.gateEvery ?? Number.POSITIVE_INFINITY);
  for (let i = 0; i < logs.length; i++) {
    if (!opts.isRunning()) return { ...result, stoppedAtBlock: logs[i].blockNumber };
    const item = items[i];
    if (!item || done.has(item.address)) continue;
    if (opts.gate && result.registered > 0 && result.registered % gateEvery === 0) {
      if (!(await opts.gate())) return { ...result, stoppedAtBlock: logs[i].blockNumber };
    }
    let ts = opts.tsByBlock.get(item.log.blockNumber);
    if (ts === undefined) {
      ts = await deps.client.getBlockTimestamp(item.log.blockNumber).catch(() => 0);
      if (opts.tsByBlock.size >= TS_MEMO_MAX) opts.tsByBlock.clear();
      opts.tsByBlock.set(item.log.blockNumber, ts);
    }
    await deps.poolIndexer.handleEvent({ ...item.event, ts });
    done.add(item.address);
    result.registered += 1;
    if (opts.eventPauseMs > 0) await sleep(opts.eventPauseMs);
  }
  return result;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
