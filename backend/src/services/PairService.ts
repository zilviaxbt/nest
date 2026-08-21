import type { Contracts } from "../chain";
import type { ILogger, IPairRepository } from "../interfaces";
import type { Pair } from "../types";
import { mapWithConcurrency } from "../utils/concurrency";
import type { TokenMetadataService } from "./TokenMetadataService";

const PAIR_TOUCH_EVENTS = new Set(["Swap", "Sync", "Mint", "Burn"]);

/**
 * The log that made us discover a pair: its tx (and precise block/ts). For a
 * PairCreated pair this IS the creation tx; for a lazily-discovered pool it is
 * the first Swap/Sync/Mint/Burn we saw — which for instant-launch pads (pool
 * born and seeded in the launch tx) is still the launch tx itself.
 */
export interface PairDiscoveryContext {
  readonly txHash: string;
  readonly block: number;
  readonly ts: number;
}

/** Callback fired when a pair row is FIRST persisted (see setOnNewPair). */
export type NewPairListener = (pair: Pair, ctx: PairDiscoveryContext) => void;

/**
 * How long a cached pair row may serve reads before it is refreshed. Only the
 * mutable fields (reserves, sqrtPriceX96, feeTier) can drift within this window;
 * the sole hot consumer of those through `ensure` is PriceService.valueSwap's
 * dust check, whose FACTOR=50 tolerance band dwarfs 5 seconds of reserve drift.
 */
const CACHE_TTL_MS = 5_000;
/** Hard cap on cached rows — coldest (insertion-order) entry evicted past this. */
const CACHE_MAX = 50_000;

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
  /**
   * Positive cache of pair rows, keyed by lowercased address.
   *
   * Before this existed, `ensure` issued a SELECT for every single Sync/Swap
   * event (the `pending` map only dedupes in-flight CHAIN fetches). Pairs are
   * never deleted, so a cached row can never turn into a ghost — the TTL exists
   * solely to bound staleness of the mutable fields, not to re-check existence.
   * That is also why expired entries are refreshed rather than removed: even a
   * stale entry proves the pair exists (see `ensureMany`).
   */
  private readonly cache = new Map<string, { pair: Pair; at: number }>();
  /**
   * Notified when a pair row is FIRST persisted (PairCreated or lazy chain
   * fetch), with the discovering log's context. Launch synthesis hangs off this
   * seam. The listener must be non-blocking — it is invoked synchronously on
   * the ingest path and any real work must be fire-and-forget.
   */
  private onNewPair: NewPairListener | undefined;

  constructor(
    private readonly pairs: IPairRepository,
    private readonly tokenMetadata: TokenMetadataService,
    private readonly contracts: Contracts,
    logger: ILogger,
  ) {
    this.logger = logger.child("pair-service");
  }

  /** Subscribe to first-persist pair discoveries (single listener). */
  public setOnNewPair(listener: NewPairListener): void {
    this.onNewPair = listener;
  }

  /** Invoke the new-pair listener, isolating its errors from ingestion. */
  private notifyNewPair(pair: Pair, ctx: PairDiscoveryContext): void {
    if (!this.onNewPair) return;
    try {
      this.onNewPair(pair, ctx);
    } catch (err) {
      this.logger.warn("new-pair listener threw", {
        address: pair.address,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** Return a known pair, or fetch its composition from chain on first sight. */
  public async ensure(
    address: string,
    block: number,
    ts: number,
    ctx?: PairDiscoveryContext,
  ): Promise<Pair | undefined> {
    const key = address.toLowerCase();

    if (this.failed.has(key)) return undefined;

    const cached = this.cache.get(key);
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.pair;

    const existing = await this.pairs.get(key);
    if (existing) {
      this.remember(existing);
      return existing;
    }

    const inFlight = this.pending.get(key);
    if (inFlight) return inFlight;

    const promise = this.fetchAndStore(key, block, ts, ctx).finally(() => this.pending.delete(key));
    this.pending.set(key, promise);
    return promise;
  }

  /** Cache a row we just read or wrote, evicting the coldest entry past the cap. */
  private remember(pair: Pair): void {
    // Delete-then-set moves refreshed entries to the back of the Map's insertion
    // order, so the cap below always evicts the entry refreshed longest ago.
    this.cache.delete(pair.address);
    this.cache.set(pair.address, { pair, at: Date.now() });
    if (this.cache.size > CACHE_MAX) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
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
    /** Optional per-address discovery context (see pairDiscoveryContextsFromEvents). */
    ctxByAddress?: ReadonlyMap<string, PairDiscoveryContext>,
  ): Promise<void> {
    const unique = [...new Set(addresses.map((a) => a.toLowerCase()))];
    // Parallel existence checks — a dense Swap window can touch thousands of
    // distinct pools; sequential await pairs.get() was freezing the live tail.
    const need = (
      await mapWithConcurrency(unique, Math.min(32, Math.max(8, concurrency)), async (a) => {
        if (this.failed.has(a) || this.pending.has(a)) return null;
        // A cached entry — even a TTL-expired one — proves existence, because
        // pairs are never deleted. This is an existence check, not a state read.
        if (this.cache.has(a)) return null;
        const row = await this.pairs.get(a);
        if (row) {
          this.remember(row);
          return null;
        }
        return a;
      })
    ).filter((a): a is string => a != null);
    if (need.length === 0) return;

    await mapWithConcurrency(need, concurrency, (addr) =>
      this.ensure(addr, block, ts, ctxByAddress?.get(addr)),
    );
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

  /**
   * Per-pool discovery context for a batch: the FIRST touching log per pool
   * (events arrive block/logIndex-ordered from the poller), keyed by lowercased
   * pool address. Feeds ensureMany so a lazily-discovered pool keeps the tx that
   * revealed it — for instant-launch pads that is the launch tx itself.
   */
  public static pairDiscoveryContextsFromEvents(
    events: ReadonlyArray<{
      event: string;
      contract: string;
      txHash: string;
      block: number;
      ts: number;
    }>,
  ): Map<string, PairDiscoveryContext> {
    const out = new Map<string, PairDiscoveryContext>();
    for (const e of events) {
      if (!PAIR_TOUCH_EVENTS.has(e.event)) continue;
      const key = e.contract.toLowerCase();
      if (!out.has(key)) out.set(key, { txHash: e.txHash, block: e.block, ts: e.ts });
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
    ctx?: PairDiscoveryContext,
  ): Promise<Pair> {
    const key = address.toLowerCase();
    // Replays re-dispatch PairCreated for pairs we already hold; only the first
    // persist counts as a discovery (downstream synthesis is idempotent anyway).
    const isNew = !this.cache.has(key) && !(await this.pairs.get(key));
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
    this.remember(pair);
    if (isNew) this.notifyNewPair(pair, ctx ?? { txHash: "", block, ts });
    this.logger.debug("Pair created", { address: key });
    return pair;
  }

  private async fetchAndStore(
    address: string,
    block: number,
    ts: number,
    ctx?: PairDiscoveryContext,
  ): Promise<Pair | undefined> {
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
      this.remember(pair);
      // fetchAndStore only runs when the pair was absent, so this is first sight.
      this.notifyNewPair(pair, ctx ?? { txHash: "", block, ts });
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
