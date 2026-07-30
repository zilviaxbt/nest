import { Interface } from "ethers";

import type { AbiDefinition, IAbiRegistry, ILogger, RegisteredEvent } from "../../interfaces";

/**
 * Generic registry that maps a log's topic0 hash to the ABI event that produced
 * it. Because lookup is by topic hash, decoding is O(1) per log regardless of
 * how many ABIs are registered, and new protocols can be added freely.
 */
export class AbiRegistry implements IAbiRegistry {
  /** topic0 hash -> registered event. */
  private readonly byTopic = new Map<string, RegisteredEvent>();
  private readonly logger: ILogger;

  constructor(logger: ILogger) {
    this.logger = logger.child("abi-registry");
  }

  public register(abiName: string, abi: AbiDefinition): void {
    // ethers accepts human-readable string ABIs or JSON fragment arrays.
    const iface = new Interface(abi as string[]);

    iface.forEachEvent((fragment) => {
      const topic = fragment.topicHash;
      const existing = this.byTopic.get(topic);
      if (existing && existing.abiName !== abiName) {
        // Topic collisions are rare (identical signatures across ABIs). Keep the
        // first registration and warn so it is visible.
        this.logger.warn("Duplicate event topic; keeping first registration", {
          topic,
          kept: existing.abiName,
          ignored: abiName,
          event: fragment.name,
        });
        return;
      }
      this.byTopic.set(topic, { abiName, iface, fragment });
    });

    this.logger.debug("Registered ABI", { abiName, totalTopics: this.byTopic.size });
  }

  public getByTopic(topic0: string): RegisteredEvent | undefined {
    return this.byTopic.get(topic0);
  }

  public topicsForEvents(names: readonly string[]): string[] {
    const wanted = new Set(names);
    const topics: string[] = [];
    for (const [topic, entry] of this.byTopic) {
      if (wanted.has(entry.fragment.name)) topics.push(topic);
    }
    return topics;
  }

  public size(): number {
    return this.byTopic.size;
  }
}
