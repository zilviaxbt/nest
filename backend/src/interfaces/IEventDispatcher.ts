import type { DecodedEvent } from "../types";
import type { IEventHandler } from "./IEventHandler";

/**
 * Routes decoded events to the handlers that registered interest in them.
 * This is the seam that lets us add new feature indexers without touching the
 * block-processing pipeline.
 */
export interface IEventDispatcher {
  /** Register a handler for all of the event names it declares. */
  register(handler: IEventHandler): void;

  /** Route one decoded event to every interested handler. */
  dispatch(event: DecodedEvent): Promise<void>;

  /** Flush buffered handler writes after a log batch completes. */
  flush(): Promise<void>;
}
