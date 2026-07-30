import type { LogDescription, Result } from "ethers";

import type { IAbiRegistry, ILogDecoder, ILogger } from "../interfaces";
import type { DecodedArgValue, DecodedArgs, DecodedEvent, Log } from "../types";

/**
 * Turns a raw log into a normalized {@link DecodedEvent} using the ABI registry.
 *
 * It is deliberately generic: it never hardcodes event names or protocols. Any
 * event whose ABI is registered will be decoded; anything unknown returns null
 * and is silently skipped by the pipeline.
 */
export class LogDecoderService implements ILogDecoder {
  private readonly logger: ILogger;

  constructor(
    private readonly registry: IAbiRegistry,
    logger: ILogger,
  ) {
    this.logger = logger.child("decoder");
  }

  public decode(log: Log): DecodedEvent | null {
    const topic0 = log.topics[0];
    if (!topic0) return null;

    const entry = this.registry.getByTopic(topic0);
    if (!entry) return null;

    let parsed: LogDescription | null;
    try {
      parsed = entry.iface.parseLog({ topics: [...log.topics], data: log.data });
    } catch (err) {
      this.logger.debug("Failed to parse log despite topic match", {
        topic: topic0,
        abi: entry.abiName,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
    if (!parsed) return null;

    return {
      block: log.blockNumber,
      ts: 0, // filled in by the poller once the block timestamp is known
      blockHash: log.blockHash,
      txHash: log.transactionHash,
      logIndex: log.index,
      contract: log.address,
      event: parsed.name,
      signature: parsed.signature,
      abi: entry.abiName,
      args: this.normalizeArgs(parsed),
    };
  }

  /** Convert ethers' Result into a plain, JSON-safe, name-keyed object. */
  private normalizeArgs(parsed: LogDescription): DecodedArgs {
    const out: DecodedArgs = {};
    parsed.fragment.inputs.forEach((input, i) => {
      const key = input.name || `arg${i}`;
      out[key] = this.normalizeValue(parsed.args[i]);
    });
    return out;
  }

  private normalizeValue(value: unknown): DecodedArgValue {
    if (typeof value === "bigint") return value.toString();
    if (Array.isArray(value)) return value.map((v) => this.normalizeValue(v));
    if (typeof value === "object" && value !== null) {
      // ethers Result for tuples is array-like; coerce to a plain object.
      const record: Record<string, DecodedArgValue> = {};
      for (const [k, v] of Object.entries(value as Result)) {
        record[k] = this.normalizeValue(v);
      }
      return record;
    }
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      return value;
    }
    return value === null || value === undefined ? null : String(value);
  }
}
