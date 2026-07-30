import type { DecodedEvent } from "../types";

/** Sentinel value: a handler subscribing to every decoded event. */
export const ALL_EVENTS = "*" as const;

/**
 * Consumer of decoded events. Feature indexers (PairIndexer, SwapIndexer, ...)
 * implement this so the dispatcher can route events to them.
 */
export interface IEventHandler {
  /** Stable identifier used in logs. */
  readonly name: string;
  /**
   * Event names this handler wants, e.g. ["Swap"] or ["Mint","Burn","Sync"].
   * Use `[ALL_EVENTS]` to receive everything.
   */
  readonly events: readonly string[];
  /** Handle a single decoded event. May be async. Must not throw fatally. */
  handleEvent(event: DecodedEvent): Promise<void> | void;
  /** Flush buffered writes after a batch of events (optional). */
  flush?(): Promise<void> | void;
}
