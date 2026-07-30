import type { Contracts } from "../chain";
import type { ILogger, IPairRepository } from "../interfaces";
import type { Pair } from "../types";
import { mapWithConcurrency } from "../utils/concurrency";
import type { TokenMetadataService } from "./TokenMetadataService";

const PAIR_TOUCH_EVENTS = new Set(["Swap", "Sync", "Mint", "Burn"]);

/**
 * Resolves and persists trading pairs.
 *
 * Pairs are discovered two ways:
 *  - Explicitly, from `PairCreated` factory events.
 *  - Lazily, when a `Swap`/`Sync` arrives from a pair we have not seen yet
 *    (self-healing discovery — no factory address required).
 *
 * During history backfill, `ensureMany` batch-resolves unknown pools up front so
 * swap ingestion is not blocked on sequential RPC per event. Addresses that
 * revert on-chain are cached so we stop retrying them.
 */
export class PairService {
  private readonly logger: ILogger;
  private readonly pending = new Map<string, Promise<Pair | undefined>>();
  /** Pool addresses that are not valid AMM contracts (execution reverted). */
  private readonly failed = new Set<string>();

  constructor(
    private readonly pairs: IPairRepository,
    private readonly tokenMetadata: TokenMetadataService,
    private readonly contracts: Contracts,
    logger: ILogger,
  ) {
    this.logger = logger.child("pair-service");
  }

  /** Return a known pair, or fetch its composition from chain on first sight. */
  public async ensure(address: string, block: number, ts: number): Promise<Pair | undefined> {
    const key = address.toLowerCase();

    if (this.failed.has(key)) return undefined;

    const existing = await this.pairs.get(key);
    if (existing) return existing;

    const inFlight = this.pending.get(key);
    if (inFlight) return inFlight;

    const promise = this.fetchAndStore(key, block, ts).finally(() => this.pending.delete(key));
    this.pending.set(key, promise);
    return promise;
  }

  /**
   * Resolve many unknown pairs in parallel (used before dispatching a backfill batch).
   * No-op for addresses already known, in-flight, or previously failed.
   */
  public async ensureMany(
    addresses: readonly string[],
    block: number,
    ts: number,
    concurrency: number,
  ): Promise<void> {
    const unique = [...new Set(addresses.map((a) => a.toLowerCase()))];
    // Parallel existence checks — a dense Swap window can touch thousands of
    // distinct pools; sequential await pairs.get() was freezing the live tail.
    const need = (
      await mapWithConcurrency(unique, Math.min(32, Math.max(8, concurrency)), async (a) => {
        if (this.failed.has(a) || this.pending.has(a)) return null;
        if (await this.pairs.get(a)) return null;
        return a;
      })
    ).filter((a): a is string => a != null);
    if (need.length === 0) return;

    await mapWithConcurrency(need, concurrency, (addr) => this.ensure(addr, block, ts));
  }

  /** Collect pair contract addresses from a batch that may need resolution. */
  public static pairContractsFromEvents(
    events: ReadonlyArray<{ event: string; contract: string }>,
  ): string[] {
    const out: string[] = [];
    for (const e of events) {
      if (PAIR_TOUCH_EVENTS.has(e.event)) out.push(e.contract);
    }
    return out;
  }

  /** Insert a pair discovered from a PairCreated event (composition already known). */
  public async createFromEvent(
    address: string,
    token0: string,
    token1: string,
    factory: string,
    block: number,
    ts: number,
  ): Promise<Pair> {
    const key = address.toLowerCase();
    await Promise.all([
      this.tokenMetadata.ensure(token0, block),
      this.tokenMetadata.ensure(token1, block),
    ]);
    const pair: Pair = {
      address: key,
      token0: token0.toLowerCase(),
      token1: token1.toLowerCase(),
      factory: factory.toLowerCase(),
      createdBlock: block,
      reserve0: "0",
      reserve1: "0",
      version: "v2",
      sqrtPriceX96: null,
      // PairCreated is a V2 factory event, and every classic V2 pair charges 0.30%.
      // A V3 pool arrives through fetchAndStore instead, which reads its real tier.
      feeTier: 3000,
      lastBlock: 0,
      lastTs: ts,
    };
    await this.pairs.upsert(pair);
    this.logger.debug("Pair created", { address: key });
    return pair;
  }

  private async fetchAndStore(address: string, block: number, ts: number): Promise<Pair | undefined> {
    try {
      const state = await this.contracts.getPoolState(address);
      await Promise.all([
        this.tokenMetadata.ensure(state.token0, block),
        this.tokenMetadata.ensure(state.token1, block),
      ]);

      const pair: Pair = {
        address,
        token0: state.token0,
        token1: state.token1,
        factory: state.factory,
        createdBlock: block,
        reserve0: state.reserve0.toString(),
        reserve1: state.reserve1.toString(),
        version: state.version,
        sqrtPriceX96: state.sqrtPriceX96 !== null ? state.sqrtPriceX96.toString() : null,
        feeTier: state.feeTier,
        lastBlock: block,
        lastTs: ts,
      };
      await this.pairs.upsert(pair);
      this.logger.debug("Pair discovered lazily", { address, version: state.version });
      return pair;
    } catch (err) {
      if (!this.failed.has(address)) {
        this.failed.add(address);
        this.logger.warn("Failed to resolve pair; skipping future attempts", {
          address,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return undefined;
    }
  }
}
