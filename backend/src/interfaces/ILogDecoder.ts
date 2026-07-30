import type { DecodedEvent, Log } from "../types";

/**
 * Decodes a raw log into a normalized `DecodedEvent` using registered ABIs.
 * Returns `null` when no registered ABI matches the log's topic.
 */
export interface ILogDecoder {
  decode(log: Log): DecodedEvent | null;
}
