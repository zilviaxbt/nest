import type { IEventHandler, ILifecycle, ILogger, IPairRepository } from "../../interfaces";
import type { PairService } from "../../services";
import type { DecodedEvent } from "../../types";
import { mapWithConcurrency } from "../../utils/concurrency";

/** Chain-latest reserve state observed for one pair within the current batch. */
interface PendingReserves {
  reserve0: string;
  reserve1: string;
  block: number;
  logIndex: number;
  ts: number;
}

/** Concurrent UPDATEs at flush hit distinct rows, so a small pool is safe. */
const FLUSH_CONCURRENCY = 8;

/**
 * LiquidityIndexer — keeps each pair's reserves current.
 *
 * `Sync` is the authoritative source of reserves (emitted after every Swap, Mint
 * and Burn), so we update reserves from it. `Mint`/`Burn` are also observed to
 * ensure lazy pair discovery, but reserve state always comes from `Sync`.
 *
 * Reserves are the foundation of all pricing: token prices, liquidity and the
 * native/USD rate are all derived from them.
 *
 * Sync writes are coalesced per batch rather than issued per event: dispatch
 * runs at concurrency 16 and delivers events in COMPLETION order, so a hot
 * pair's per-event UPDATEs both queued on one row lock and could commit in any
 * same-block order — the repository guard (`block >= last_block`) admits ties,
 * letting a mid-block state win. Buffering the chain-latest state per pair
 * (max (block, logIndex)) and flushing one UPDATE per touched pair fixes both.
 * The dispatcher calls {@link flush} after every log batch.
 */
export class LiquidityIndexer implements IEventHandler, ILifecycle {
  public readonly name = "LiquidityIndexer";
  public readonly events = ["Sync", "Mint", "Burn"] as const;
  private readonly logger: ILogger;
  private readonly pendingReserves = new Map<string, PendingReserves>();

  constructor(
    private readonly pairService: PairService,
    private readonly pairs: IPairRepository,
    logger: ILogger,
  ) {
    this.logger = logger.child("liquidity-indexer");
  }

  public async start(): Promise<void> {
    this.logger.info("started", { events: this.events });
  }

  public async stop(): Promise<void> {
    await this.flush();
  }

  public async handleEvent(event: DecodedEvent): Promise<void> {
    const pair = await this.pairService.ensure(event.contract, event.block, event.ts);
    if (!pair) return;

    if (event.event === "Sync") {
      const next: PendingReserves = {
        reserve0: String(event.args.reserve0 ?? "0"),
        reserve1: String(event.args.reserve1 ?? "0"),
        block: event.block,
        logIndex: event.logIndex,
        ts: event.ts,
      };
      // Keep whichever state is chain-latest, not arrival-latest — the batch
      // reaches us completion-ordered, so the last arrival is often mid-block.
      const prev = this.pendingReserves.get(pair.address);
      if (
        !prev ||
        next.block > prev.block ||
        (next.block === prev.block && next.logIndex > prev.logIndex)
      ) {
        this.pendingReserves.set(pair.address, next);
      }
    }
    // Mint/Burn carry no reserve totals; the paired Sync updates state.
  }

  /** One reserve UPDATE per pair touched this batch, carrying its latest state. */
  public async flush(): Promise<void> {
    if (this.pendingReserves.size === 0) return;
    const entries = [...this.pendingReserves.entries()];
    this.pendingReserves.clear();
    await mapWithConcurrency(entries, FLUSH_CONCURRENCY, ([address, state]) =>
      this.pairs.updateReserves(address, state.reserve0, state.reserve1, state.block, state.ts),
    );
  }
}
