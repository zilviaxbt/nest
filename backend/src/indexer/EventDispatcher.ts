import { ALL_EVENTS } from "../interfaces";
import type { IEventDispatcher, IEventHandler, ILogger } from "../interfaces";
import type { DecodedEvent } from "../types";

/**
 * Generic event router.
 *
 * Handlers declare which event names they care about; the dispatcher fans each
 * decoded event out to the matching handlers plus any wildcard subscribers.
 * Handler errors are isolated from EACH OTHER — every handler still sees the
 * event, every flush is still attempted — but they are NOT swallowed: dispatch
 * and flush rethrow after the fan-out, so the caller (LogPoller) retries the
 * window instead of advancing the watermark past data that never landed.
 * Swallowing here used to turn a failed batch insert into silent, permanent
 * data loss: the watermark moved on, and GapReplayer even deleted its ledger
 * row believing the chunk had succeeded.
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

    // Every handler gets the event even when an earlier one throws (buffered
    // handlers must not miss data because a sibling failed), then the batch
    // fails as a whole so the poller retries it — re-delivery is safe because
    // every write downstream dedupes on its PK.
    const failed: string[] = [];
    let firstError: unknown;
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
        failed.push(handler.name);
        firstError ??= err;
      }
    }
    if (failed.length > 0) {
      throw new Error(
        `Dispatch of ${event.event}@${event.txHash} failed in ${failed.join(", ")}: ` +
          (firstError instanceof Error ? firstError.message : String(firstError)),
      );
    }
  }

  /**
   * Flush buffered handler writes after a log batch completes. Attempts EVERY
   * handler's flush before failing, then rethrows so the caller never treats a
   * half-persisted batch as done (the watermark must not advance over it).
   */
  public async flush(): Promise<void> {
    const seen = new Set<IEventHandler>();
    for (const list of this.byEvent.values()) {
      for (const handler of list) seen.add(handler);
    }
    for (const handler of this.wildcard) seen.add(handler);

    const failed: string[] = [];
    let firstError: unknown;
    for (const handler of seen) {
      if (!handler.flush) continue;
      try {
        await handler.flush();
      } catch (err) {
        this.logger.error("Handler flush failed", {
          handler: handler.name,
          error: err instanceof Error ? err.message : String(err),
        });
        failed.push(handler.name);
        firstError ??= err;
      }
    }
    if (failed.length > 0) {
      throw new Error(
        `Flush failed in ${failed.join(", ")}: ` +
          (firstError instanceof Error ? firstError.message : String(firstError)),
      );
    }
  }
}
