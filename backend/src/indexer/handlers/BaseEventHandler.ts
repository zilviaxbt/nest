import type { IEventHandler, ILifecycle, ILogger } from "../../interfaces";
import type { DecodedEvent } from "../../types";

/**
 * Abstract base for every feature indexer.
 *
 * It implements the {@link IEventHandler} + {@link ILifecycle} contracts and
 * provides a safe, logging-only default `handleEvent`. Concrete indexers declare
 * their `name` and `events` and (later) override `handleEvent` with real logic.
 *
 * Keeping the plumbing here means each feature indexer stays focused purely on
 * its own domain (pairs, swaps, liquidity, ...).
 */
export abstract class BaseEventHandler implements IEventHandler, ILifecycle {
  public abstract readonly name: string;
  public abstract readonly events: readonly string[];

  protected readonly logger: ILogger;

  constructor(logger: ILogger) {
    // Child logger is scoped lazily in start() once `name` is available.
    this.logger = logger;
  }

  public async start(): Promise<void> {
    this.logger.info(`[${this.name}] started`, { events: this.events });
  }

  public async stop(): Promise<void> {
    this.logger.info(`[${this.name}] stopped`);
  }

  /**
   * Placeholder handler. Stage 1 intentionally contains NO business logic:
   * we only acknowledge that the event was routed here. Concrete indexers will
   * override this to build pairs, compute prices, track balances, etc.
   */
  public handleEvent(event: DecodedEvent): void {
    this.logger.debug(`[${this.name}] received ${event.event}`, {
      block: event.block,
      contract: event.contract,
      txHash: event.txHash,
    });
  }
}
