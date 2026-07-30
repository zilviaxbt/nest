import { ALL_EVENTS } from "../interfaces";
import type { IEventDispatcher, IEventHandler, ILogger } from "../interfaces";
import type { DecodedEvent } from "../types";

/**
 * Generic event router.
 *
 * Handlers declare which event names they care about; the dispatcher fans each
 * decoded event out to the matching handlers plus any wildcard subscribers.
 * Handler errors are isolated so one bad handler cannot break the pipeline.
 *
 * This is the extension point for the whole platform: future engines (pricing,
 * OHLC, alerts, ...) plug in here as handlers with zero pipeline changes.
 */
export class EventDispatcher implements IEventDispatcher {
  private readonly byEvent = new Map<string, IEventHandler[]>();
  private readonly wildcard: IEventHandler[] = [];
  private readonly logger: ILogger;

  constructor(logger: ILogger) {
    this.logger = logger.child("dispatcher");
  }

  public register(handler: IEventHandler): void {
    for (const eventName of handler.events) {
      if (eventName === ALL_EVENTS) {
        this.wildcard.push(handler);
        continue;
      }
      const list = this.byEvent.get(eventName) ?? [];
      list.push(handler);
      this.byEvent.set(eventName, list);
    }
    this.logger.debug("Registered handler", {
      handler: handler.name,
      events: handler.events,
    });
  }

  public async dispatch(event: DecodedEvent): Promise<void> {
    const targets = [...(this.byEvent.get(event.event) ?? []), ...this.wildcard];
    if (targets.length === 0) return;

    for (const handler of targets) {
      try {
        await handler.handleEvent(event);
      } catch (err) {
        this.logger.error("Handler threw while processing event", {
          handler: handler.name,
          event: event.event,
          txHash: event.txHash,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  /** Flush buffered handler writes after a log batch completes. */
  public async flush(): Promise<void> {
    const seen = new Set<IEventHandler>();
    for (const list of this.byEvent.values()) {
      for (const handler of list) seen.add(handler);
    }
    for (const handler of this.wildcard) seen.add(handler);

    for (const handler of seen) {
      if (!handler.flush) continue;
      try {
        await handler.flush();
      } catch (err) {
        this.logger.error("Handler flush failed", {
          handler: handler.name,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
}
