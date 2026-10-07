import type { Contracts } from "../chain";
import type { ILogger, IPairRepository } from "../interfaces";
import { isDeterministicRevert } from "../rpc/HttpChainClient";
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
/** Addresses per batched existence read in `knownAmong` (bounds SQLite's bound-variable count). */
const KNOWN_LOOKUP_BATCH = 500;

/**
 * Transport-failure retry policy for pool resolution. A pool that failed to
 * resolve because the RPC hiccuped is NOT "not a pair" — blacklisting it
 * silently dropped every one of its swaps until restart. Instead: cool down
 * (doubling from the base, capped), re-attempt on a later sighting, and only
 * after the attempt budget is spent treat the pool as unresolvable for this
 * process (a restart clears it; a deterministic revert is what marks a pool
 * permanently invalid).
 */
const TRANSIENT_RETRY_BASE_MS = 30_000;
const TRANSIENT_RETRY_MAX_MS = 10 * 60_000;
const TRANSIENT_MAX_ATTEMPTS = 8;

/** Resolution-failure record: permanent (revert) or cooling down (transport). */
interface FailedPool {
  /** Transport-failure attempts so far (0 for a deterministic revert). */
  attempts: number;
  /** Epoch ms after which resolution may be re-attempted. */
  retryAtMs: number;
  /** True: never retry (revert = not a pair, or transport budget exhausted). */
  permanent: boolean;
}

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
 * revert on-chain are cached so we stop retrying them; addresses that merely hit
 * a transport failure cool down and re-attempt (see the retry policy above) —
 * a transient RPC error must never permanently drop a pool's swaps.
 */
export class PairService {
  private readonly logger: ILogger;
  private readonly factories: ReadonlySet<string>;
  private readonly pending = new Map<string, Promise<Pair | undefined>>();
  /**
   * Pools that failed to resolve. Deterministic reverts (not a real AMM
   * contract) are permanent; transport failures cool down and re-attempt on a
   * later sighting (see the retry policy constants above).
   */
  private readonly failed = new Map<string, FailedPool>();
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
    factories: readonly string[] = [],
  ) {
    this.logger = logger.child("pair-service");
    this.factories = new Set(factories.map((address) => address.toLowerCase()));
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

    if (this.isResolutionBlocked(key)) return undefined;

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
        if (this.isResolutionBlocked(a) || this.pending.has(a)) return null;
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

  /**
   * Collect pair contract addresses from a batch that may need resolution.
   * V4 PoolManager events are excluded by ABI: their contract is the singleton
   * manager, not a pool — feeding it into ensureMany would eth_call token0()
   * on a contract that has none and burn the transient-retry budget on a
   * "failure" that is really a routing error.
   */
  public static pairContractsFromEvents(
    events: ReadonlyArray<{ event: string; contract: string; abi?: string }>,
  ): string[] {
    const out: string[] = [];
    for (const e of events) {
      if (e.abi === "UniswapV4PoolManager") continue;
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
      abi?: string;
    }>,
  ): Map<string, PairDiscoveryContext> {
    const out = new Map<string, PairDiscoveryContext>();
    for (const e of events) {
      if (e.abi === "UniswapV4PoolManager") continue;
      if (!PAIR_TOUCH_EVENTS.has(e.event)) continue;
      const key = e.contract.toLowerCase();
      if (!out.has(key)) out.set(key, { txHash: e.txHash, block: e.block, ts: e.ts });
    }
    return out;
  }

  /**
   * Cache/DB-only lookup — NEVER falls through to a chain fetch. The v4 swap
   * path uses this: a v4 pool's synthetic address has no contract behind it,
   * so `ensure`'s lazy resolution would eth_call a nonexistent address and
   * grind the transient-retry loop. A miss here means the Initialize hasn't
   * been ingested yet, not "unknown contract"; the swap that missed is dropped
   * and only V4SwapReconciler refills it (see SwapIndexer.handleEvent).
   */
  public async getKnown(address: string): Promise<Pair | undefined> {
    const key = address.toLowerCase();
    const cached = this.cache.get(key);
    if (cached) return cached.pair;
    const row = await this.pairs.get(key);
    if (row) this.remember(row);
    return row;
  }

  /**
   * Which of `addresses` already have a pair row: cache hits, then batched
   * reads for the rest. Deliberately does NOT cache what it reads — a bulk
   * history walk touching thousands of cold pools would otherwise evict the
   * live tail's hot entries from the insertion-ordered cache.
   */
  public async knownAmong(addresses: readonly string[]): Promise<Set<string>> {
    const known = new Set<string>();
    const misses: string[] = [];
    for (const key of new Set(addresses.map((a) => a.toLowerCase()))) {
      if (this.cache.has(key)) known.add(key);
      else misses.push(key);
    }
    for (let i = 0; i < misses.length; i += KNOWN_LOOKUP_BATCH) {
      const rows = await this.pairs.getMany(misses.slice(i, i + KNOWN_LOOKUP_BATCH));
      for (const address of rows.keys()) known.add(address.toLowerCase());
    }
    return known;
  }

  /**
   * Insert a v4 pool from its PoolManager `Initialize` event. The pair row's
   * address is SYNTHETIC (first 20 bytes of the PoolId) and `factory` holds
   * the pool's HOOKS address — the v4 analogue of "what created/governs this
   * pool", which is what launchpad attribution keys on (a shared PoolManager
   * would attribute every v4 pool to whichever pad listed it first).
   */
  public async createFromV4Initialize(args: {
    poolId: string;
    /** Pre-normalized (native → wrapped) lowercased currencies. */
    token0: string;
    token1: string;
    hooks: string;
    /** Null when the dynamic-fee flag was set. */
    feeTier: number | null;
    sqrtPriceX96: string;
    block: number;
    ts: number;
    ctx: PairDiscoveryContext;
  }): Promise<Pair> {
    const poolId = args.poolId.toLowerCase();
    const key = poolId.slice(0, 42); // "0x" + first 20 bytes
    const existing = this.cache.get(key)?.pair ?? (await this.pairs.get(key));
    if (existing && (existing.version !== "v4" || existing.poolId !== poolId ||
      existing.token0 !== args.token0 || existing.token1 !== args.token1 ||
      existing.factory !== args.hooks.toLowerCase())) {
      // 160-bit prefix collision odds are astronomical; refusing beats
      // silently splicing two pools' histories together.
      this.logger.error("v4 synthetic-address collision — refusing overwrite", {
        address: key,
        existingPoolId: existing.poolId,
        newPoolId: poolId,
      });
      return existing;
    }
    if (existing) {
      this.remember(existing);
      return existing;
    }
    const isNew = !existing;
    await Promise.all([
      this.tokenMetadata.ensure(args.token0, args.block),
      this.tokenMetadata.ensure(args.token1, args.block),
    ]);
    const pair: Pair = {
      address: key,
      token0: args.token0,
      token1: args.token1,
      factory: args.hooks.toLowerCase(),
      createdBlock: args.block,
      reserve0: "0",
      reserve1: "0",
      version: "v4",
      sqrtPriceX96: args.sqrtPriceX96,
      feeTier: args.feeTier,
      poolId,
      lastBlock: 0,
      lastTs: args.ts,
    };
    await this.pairs.upsert(pair);
    this.remember(pair);
    if (isNew) this.notifyNewPair(pair, args.ctx);
    this.logger.debug("v4 pool initialized", { address: key, poolId });
    return pair;
  }

  /** Creation topics are public: bind the emitter and verify the pool independently. */
  public async createFromEvent(
    address: string,
    token0: string,
    token1: string,
    factory: string,
    block: number,
    ts: number,
    ctx?: PairDiscoveryContext,
  ): Promise<Pair | undefined> {
    const key = address.toLowerCase();
    if (!this.factories.has(factory.toLowerCase())) return undefined;
    const pair = await this.ensure(key, block, ts, ctx);
    if (!pair || pair.version !== "v2" || pair.token0 !== token0.toLowerCase() ||
      pair.token1 !== token1.toLowerCase() || pair.factory !== factory.toLowerCase()) {
      this.logger.warn("PairCreated does not match verified pool identity", { address: key, factory });
      return undefined;
    }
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
      // A counterfeit pool can implement token0()/factory()/getReserves(). Its
      // factory must be trusted AND register this exact token pair / fee tier.
      if (!this.factories.has(state.factory.toLowerCase()) ||
        (await this.contracts.poolRegistration(address, state)).status !== "registered") {
        this.failed.set(address, { attempts: 0, retryAtMs: Infinity, permanent: true });
        this.logger.warn("Unregistered pool rejected", { address, factory: state.factory });
        return undefined;
      }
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
      this.failed.delete(address);
      // fetchAndStore only runs when the pair was absent, so this is first sight.
      this.notifyNewPair(pair, ctx ?? { txHash: "", block, ts });
      this.logger.debug("Pair discovered lazily", { address, version: state.version });
      return pair;
    } catch (err) {
      this.recordResolutionFailure(address, err);
      return undefined;
    }
  }

  /** True while resolution must not be re-attempted (permanent or cooling down). */
  private isResolutionBlocked(address: string): boolean {
    const failure = this.failed.get(address);
    if (!failure) return false;
    return failure.permanent || Date.now() < failure.retryAtMs;
  }

  /**
   * Classify a resolution failure. A deterministic revert proves the address is
   * not a real AMM pool — blacklist it permanently. A transport/RPC failure
   * proves nothing: cool down with doubling backoff and re-attempt on a later
   * sighting, so a real pool's swaps are only DELAYED by an RPC blip, never
   * silently dropped until restart.
   */
  private recordResolutionFailure(address: string, err: unknown): void {
    const message = err instanceof Error ? err.message : String(err);
    if (isDeterministicRevert(err)) {
      this.failed.set(address, { attempts: 0, retryAtMs: Infinity, permanent: true });
      this.logger.warn("Pool reverted on-chain (not a real pair); skipping future attempts", {
        address,
        error: message,
      });
      return;
    }
    const attempts = (this.failed.get(address)?.attempts ?? 0) + 1;
    const permanent = attempts >= TRANSIENT_MAX_ATTEMPTS;
    const delayMs = Math.min(
      TRANSIENT_RETRY_BASE_MS * 2 ** (attempts - 1),
      TRANSIENT_RETRY_MAX_MS,
    );
    this.failed.set(address, { attempts, retryAtMs: Date.now() + delayMs, permanent });
    this.logger.warn(
      permanent
        ? "Failed to resolve pool (transport); retry budget exhausted — giving up until restart"
        : "Failed to resolve pool (transport); will retry on a later sighting",
      {
        address,
        attempt: attempts,
        maxAttempts: TRANSIENT_MAX_ATTEMPTS,
        ...(permanent ? {} : { retryInMs: delayMs }),
        error: message,
      },
    );
  }
}
