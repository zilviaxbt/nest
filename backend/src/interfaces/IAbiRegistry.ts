import type { EventFragment, Interface } from "ethers";

/** A single registered event, indexed by its topic0 hash. */
export interface RegisteredEvent {
  /** Name of the ABI this event belongs to (as registered). */
  readonly abiName: string;
  /** The parsed ethers Interface used to decode logs. */
  readonly iface: Interface;
  /** The specific event fragment. */
  readonly fragment: EventFragment;
}

/** Human-readable ABI (array of signature strings) or a JSON ABI fragment array. */
export type AbiDefinition = ReadonlyArray<string> | ReadonlyArray<object>;

/**
 * Registry of ABIs the decoder knows about. Designed to be open for extension:
 * add a new ABI at runtime and its events become decodable immediately.
 */
export interface IAbiRegistry {
  /** Register an ABI under a name. Safe to call multiple times. */
  register(abiName: string, abi: AbiDefinition): void;

  /** Look up the event registered for a given topic0 hash, if any. */
  getByTopic(topic0: string): RegisteredEvent | undefined;

  /** topic0 hashes for the given event names (used to build getLogs filters). */
  topicsForEvents(names: readonly string[]): string[];

  /** Number of distinct event topics currently registered. */
  size(): number;
}
