/**
 * Canonical shape of a decoded on-chain event as it flows through the pipeline.
 *
 * Every log that a registered ABI can decode is normalized into a `DecodedEvent`
 * before being printed and dispatched to feature indexers. Keeping this shape
 * stable means downstream modules (PriceEngine, OHLCEngine, AlertService, ...)
 * can be built against it without caring how decoding happened.
 */

/** JSON-safe decoded argument values (BigInt is serialized to string). */
export type DecodedArgValue =
  | string
  | number
  | boolean
  | null
  | DecodedArgValue[]
  | { [key: string]: DecodedArgValue };

export type DecodedArgs = Record<string, DecodedArgValue>;

export interface DecodedEvent {
  /** Block number the event was emitted in. */
  readonly block: number;
  /** Unix timestamp (seconds) of the block, attached by the poller. */
  readonly ts: number;
  /** Hash of the block. */
  readonly blockHash: string;
  /** Hash of the transaction that produced the log. */
  readonly txHash: string;
  /** Index of the log within the block. */
  readonly logIndex: number;
  /** Address of the contract that emitted the event. */
  readonly contract: string;
  /** Decoded event name, e.g. "Swap". */
  readonly event: string;
  /** Full canonical event signature, e.g. "Swap(address,uint256,...)". */
  readonly signature: string;
  /** Name of the ABI (as registered) that decoded this log. */
  readonly abi: string;
  /** Decoded, JSON-safe arguments keyed by parameter name. */
  readonly args: DecodedArgs;
}
