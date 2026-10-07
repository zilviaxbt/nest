import type { Contracts, PoolState } from "../chain";
import type { ILogger, IPairRepository } from "../interfaces";
import { isDeterministicRevert } from "../rpc/HttpChainClient";
import type { Pair, PoolProvenanceMode } from "../types";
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

/** Callback fired when a pair row is FIRST persisted, or its missing factory filled in (see setOnNewPair). */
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

/**
 * Cap on the resolution-failure map. Every contract that emits a Swap, Sync,
 * Mint or Burn topic without being a pool we can index lands in it once, so
 * uncapped it grows for the life of the process. Evicting the coldest entry
 * only costs one more resolution attempt if that address shows up again.
 */
const FAILED_MAX = 50_000;
/** Distinct factories counted per provenance reason between two reports; the rest count as "other". */
const PROVENANCE_FACTORY_KEYS = 64;
/** Factories per reason on the report line, by count. */
const PROVENANCE_TOP_FACTORIES = 8;

/** Resolution-failure record: permanent (revert) or cooling down (transport). */
interface FailedPool {
  /** Transport-failure attempts so far (0 for a deterministic revert). */
  attempts: number;
  /** Epoch ms after which resolution may be re-attempted. */
  retryAtMs: number;
  /** True: never retry (revert = not a pair, or transport budget exhausted). */
  permanent: boolean;
}

/** What pool discovery trusts (config.dex.trustedFactories / config.dex.poolProvenance). */
export interface PoolProvenancePolicy {
  /** Factories whose registrations are trusted; see DexConfig.trustedFactories. */
  readonly trustedFactories: readonly string[];
  /** What happens to a pool whose provenance cannot be established. */
  readonly mode: PoolProvenanceMode;
}

/**
 * Why discovery stored a pool without verifying it, dropped one, or retried
 * one. The first four are the mode's call (stored under observe, dropped
 * under enforce); the rest have the same outcome in both modes.
 */
export type ProvenanceReason =
  /** factory() names a factory outside the trusted set (whatever its registry answers but "other"). */
  | "untrusted-factory"
  /** The pool has no factory() at all, and no trusted factory's registry names it. */
  | "no-factory"
  /** The pool's untrusted factory has no registry getter to ask, or the V3 pool reports no fee tier. */
  | "registry-unsupported"
  /** A PairCreated emitted by the pool itself, which answers no pool reads: stored from that log (observe). */
  | "self-announced"
  /** The claimed factory's registry names a different pool: the claim is false. Dropped. */
  | "registry-mismatch"
  /** The claimed trusted factory's registry names the zero address: retried, as a likely lag. */
  | "registry-zero"
  /**
   * The pool names a trusted factory whose registry cannot be asked about it.
   * Dropped: every trusted factory answers for its own pools, and a trusted
   * label is only ever stored once its factory has vouched for the pool.
   */
  | "trusted-unverifiable"
  /** A PairCreated from an untrusted emitter, dropped unread (enforce). */
  | "untrusted-emitter"
  /** A PairCreated from an untrusted emitter that the pool's own answers contradict. Dropped. */
  | "announcement-mismatch"
  /** A PairCreated from an untrusted emitter whose pool could not be read or verified. Dropped. */
  | "announcement-unverified"
  /** A PairCreated naming a stored pool with a different identity. Dropped: identity is immutable. */
  | "identity-conflict";

/** One reporting window of provenance counts (see PairService.takeProvenanceReport). */
export interface ProvenanceReport {
  readonly mode: PoolProvenanceMode;
  /** Pools stored after a trusted factory's registry confirmed them. */
  readonly verified: number;
  /** Pools stored from a trusted factory's own PairCreated log. */
  readonly fromCreationLogs: number;
  /** Stored pools without a factory whose trusted factory's own PairCreated filled it in. */
  readonly factoriesFilled: number;
  /** Per reason: the count, what it led to, and the top factories ("none" = no factory()). */
  readonly reasons: Partial<
    Record<
      ProvenanceReason,
      { readonly total: number; readonly outcome: "stored" | "dropped" | "retried"; readonly factories: Record<string, number> }
    >
  >;
}

/** What a PairCreated log claims about its pool (lowercased). */
interface CreationClaim {
  readonly token0: string;
  readonly token1: string;
  /** The log's emitter. */
  readonly factory: string;
}

/** fetchAndStore's decision for a pool, from its own answers. */
type ProvenanceVerdict =
  | { readonly action: "store"; readonly reason?: ProvenanceReason }
  | { readonly action: "drop" | "retry"; readonly reason: ProvenanceReason };

/**
 * Resolves and persists trading pairs.
 *
 * Pairs are discovered two ways:
 *  - Explicitly, from `PairCreated` factory events.
 *  - Lazily, when a `Swap`/`Sync` arrives from a pair we have not seen yet
 *    (self-healing discovery).
 *
 * Provenance. Both doors are open to anyone: a PairCreated topic can be
 * emitted by any contract, and any contract can answer token0()/factory()/
 * getReserves() and emit Syncs of its own. A stored identity is permanent (the
 * pair upserts cannot rewrite it), so what gets stored must be the pool's
 * real identity:
 *  - A PairCreated log counts only when its emitter is a trusted factory.
 *  - A lazily found pool is verified by asking the factory it claims whether
 *    that factory registered it (Contracts.poolRegistration). A pool with no
 *    factory() is verified when a trusted factory's registry names it.
 *  - A pool proven inconsistent is dropped in both modes. A pool whose
 *    provenance cannot be established is stored and counted under
 *    DEX_POOL_PROVENANCE=observe and dropped under enforce. A trusted
 *    factory's address is only stored on a pool that factory vouched for.
 *  - Counts go out on one periodic log line (PoolProvenanceReporter).
 *  - Pools already stored are not re-verified. The only change a stored
 *    identity can take is a missing factory, filled in by that factory's own
 *    PairCreated.
 *
 * During history backfill, `ensureMany` batch-resolves unknown pools up front so
 * swap ingestion is not blocked on sequential RPC per event. Addresses that
 * revert on-chain are cached so we stop retrying them; addresses that merely hit
 * a transport failure cool down and re-attempt (see the retry policy above) —
 * a transient RPC error must never permanently drop a pool's swaps.
 */
export class PairService {
  private readonly logger: ILogger;
  private readonly trusted: ReadonlySet<string>;
  private readonly mode: PoolProvenanceMode;
  private readonly provenance = new ProvenanceCounters();
  private readonly pending = new Map<string, Promise<Pair | undefined>>();
  /**
   * Pools that failed to resolve. Deterministic reverts (not a real AMM
   * contract) and provenance rejections are permanent; transport failures and
   * zero-address registrations cool down and re-attempt on a later sighting
   * (see the retry policy constants above). Bounded by FAILED_MAX.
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
   * fetch), with the discovering log's context, and when a stored pool's
   * missing factory is filled in from its creation log (until then nothing
   * could attribute it). Launch synthesis hangs off this seam. The listener
   * must be non-blocking — it is invoked synchronously on the ingest path and
   * any real work must be fire-and-forget.
   */
  private onNewPair: NewPairListener | undefined;

  constructor(
    private readonly pairs: IPairRepository,
    private readonly tokenMetadata: TokenMetadataService,
    private readonly contracts: Contracts,
    logger: ILogger,
    /** Required on purpose: a defaulted empty set silently stops trusting every factory. */
    policy: PoolProvenancePolicy,
  ) {
    this.logger = logger.child("pair-service");
    this.trusted = new Set(policy.trustedFactories.map((address) => address.toLowerCase()));
    this.mode = policy.mode;
  }

  /** The effective trust inputs, for the start-up log line. */
  public provenancePolicy(): { mode: PoolProvenanceMode; trustedFactories: string[] } {
    return { mode: this.mode, trustedFactories: [...this.trusted] };
  }

  /** Provenance counts since the previous call, then reset; null when nothing was counted. */
  public takeProvenanceReport(): ProvenanceReport | null {
    return this.provenance.take(this.mode);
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

  /**
   * A PairCreated log. Its topic is public, so the log proves something only
   * through its emitter (log.address cannot be forged):
   *  - A stored pool is returned when the log describes the same V2 identity.
   *    A trusted emitter's log about a stored V2 pool with the same tokens and
   *    no factory fills that factory in. Any other disagreement is dropped
   *    with no write, whoever emitted it.
   *  - Trusted emitter, unknown pool: the log is the registration. The pool is
   *    inserted from it with no pool RPC, so a launch's first swaps and its
   *    launch context never depend on RPC health.
   *  - Untrusted emitter, unknown pool: observe verifies the pool's own
   *    answers, and the log is only a claim they must match. Only a pool that
   *    announced itself (the emitter is the pool) and answers no pool reads is
   *    inserted from its log, since nothing else describes it. Enforce drops
   *    the log unread: a pool whose factory is untrusted would be dropped
   *    there anyway.
   */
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
    const claim: CreationClaim = {
      token0: token0.toLowerCase(),
      token1: token1.toLowerCase(),
      factory: factory.toLowerCase(),
    };
    const trustedEmitter = this.trusted.has(claim.factory);

    // A resolution of the same pool already in flight finishes first, so this
    // log is judged against what it stored rather than racing it to a write.
    await this.pending.get(key);

    const existing = this.cache.get(key)?.pair ?? (await this.pairs.get(key));
    if (existing) {
      if (matchesClaim(existing, claim)) {
        this.remember(existing);
        return existing;
      }
      if (trustedEmitter && fillsMissingFactory(existing, claim)) {
        return this.fillFactory(existing, claim, ctx ?? { txHash: "", block, ts });
      }
      this.provenance.count("identity-conflict", claim.factory);
      const meta = {
        address: key,
        emitter: claim.factory,
        logged: { token0: claim.token0, token1: claim.token1 },
        stored: { token0: existing.token0, token1: existing.token1, factory: existing.factory, version: existing.version },
      };
      // Anyone can emit this log about any pool, so only a trusted emitter's
      // disagreement is worth a warning.
      if (trustedEmitter) this.logger.warn("PairCreated contradicts the stored pool identity; ignored", meta);
      else this.logger.debug("PairCreated contradicts the stored pool identity; ignored", meta);
      return undefined;
    }

    if (trustedEmitter) return this.insertFromCreationLog(key, claim, block, ts, ctx);

    if (this.mode === "enforce") {
      this.provenance.count("untrusted-emitter", claim.factory);
      this.logger.debug("PairCreated from an untrusted emitter dropped", { address: key, emitter: claim.factory });
      return undefined;
    }
    // A pool's own announcement outranks an earlier failed lazy resolution of
    // it: when its reads fail, that log is all that describes it.
    if (claim.factory !== key && this.isResolutionBlocked(key)) return undefined;
    return this.fetchAndStore(key, block, ts, ctx, claim);
  }

  /**
   * Insert a pool from its PairCreated log with no pool RPC: a trusted
   * factory's own log (the registration itself), or, under observe, the log
   * of a pool that announced itself and answers no pool reads.
   */
  private async insertFromCreationLog(
    key: string,
    claim: CreationClaim,
    block: number,
    ts: number,
    ctx: PairDiscoveryContext | undefined,
    source: "trusted-factory" | "self-announced" = "trusted-factory",
  ): Promise<Pair> {
    await Promise.all([
      this.tokenMetadata.ensure(claim.token0, block),
      this.tokenMetadata.ensure(claim.token1, block),
    ]);
    const pair: Pair = {
      address: key,
      token0: claim.token0,
      token1: claim.token1,
      factory: claim.factory,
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
    // The factory's own log outranks an earlier failed lazy resolution.
    this.failed.delete(key);
    if (source === "trusted-factory") this.provenance.accept("creation-log");
    else this.provenance.count("self-announced", claim.factory);
    this.notifyNewPair(pair, ctx ?? { txHash: "", block, ts });
    this.logger.debug("Pair created", { address: key, source });
    return pair;
  }

  /**
   * A trusted factory's own PairCreated for a stored V2 pool with the same
   * tokens and no factory: a Pons pool, which has no factory(), found through
   * its swaps while its creation log sat in an ingest gap. The log is the
   * registration, so the factory is filled in, and the pool is announced with
   * the log's creation context, since nothing could attribute it before.
   */
  private async fillFactory(existing: Pair, claim: CreationClaim, ctx: PairDiscoveryContext): Promise<Pair | undefined> {
    if (!(await this.pairs.fillMissingFactory(existing.address, claim.token0, claim.token1, claim.factory))) {
      // The row changed since it was read; judge the log against what is stored now.
      const current = await this.pairs.get(existing.address);
      if (current) this.remember(current);
      return current && matchesClaim(current, claim) ? current : undefined;
    }
    const pair: Pair = { ...existing, factory: claim.factory };
    this.remember(pair);
    this.provenance.accept("factory-filled");
    this.notifyNewPair(pair, ctx);
    this.logger.debug("Missing pool factory filled from its creation log", {
      address: pair.address,
      factory: claim.factory,
    });
    return pair;
  }

  /**
   * Resolve an unknown pool from its own answers, verify where it came from,
   * and store it. With a `claim` (an untrusted PairCreated, observe mode) the
   * pool must also match that log, and a failed READ is not recorded against
   * the address: the log may name a predictable address ahead of the real
   * deployment there, and a recorded failure would block that pool's real
   * discovery later. That failure is counted instead, except for a pool that
   * announced itself: it is inserted from its own log, because nothing else
   * describes it and no later deployment can land on an address whose code
   * already emitted that log. A verdict is still recorded, because by then
   * the pool has named the log's emitter as its own factory.
   */
  private async fetchAndStore(
    address: string,
    block: number,
    ts: number,
    ctx?: PairDiscoveryContext,
    claim?: CreationClaim,
  ): Promise<Pair | undefined> {
    let state: PoolState;
    try {
      state = await this.contracts.getPoolState(address);
    } catch (err) {
      if (!claim) {
        this.recordResolutionFailure(address, err);
        return undefined;
      }
      if (claim.factory === address) return this.insertFromCreationLog(address, claim, block, ts, ctx, "self-announced");
      this.countUnverifiedAnnouncement(address, claim, err);
      return undefined;
    }
    try {
      if (claim && !stateMatchesClaim(state, claim)) {
        this.provenance.count("announcement-mismatch", claim.factory);
        this.logger.debug("PairCreated from an untrusted emitter does not match its pool; dropped", {
          address,
          emitter: claim.factory,
          factory: state.factory,
        });
        return undefined;
      }
      const verdict = await this.judgeProvenance(address, state);
      if (verdict.action !== "store") {
        this.provenance.count(verdict.reason, state.factory);
        if (verdict.action === "retry") this.coolDown(address, "registry answered the zero address", "debug");
        else this.setFailure(address, { attempts: 0, retryAtMs: Infinity, permanent: true });
        this.logger.debug("Pool provenance not established", {
          address,
          factory: state.factory,
          reason: verdict.reason,
          action: verdict.action,
        });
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
      if (verdict.reason) this.provenance.count(verdict.reason, state.factory);
      else this.provenance.accept("verified");
      // fetchAndStore only runs when the pair was absent, so this is first sight.
      this.notifyNewPair(pair, ctx ?? { txHash: "", block, ts });
      this.logger.debug("Pair discovered lazily", { address, version: state.version });
      return pair;
    } catch (err) {
      if (claim) this.countUnverifiedAnnouncement(address, claim, err);
      else this.recordResolutionFailure(address, err);
      return undefined;
    }
  }

  /** An untrusted PairCreated whose pool could not be read or verified: counted, never recorded against the address. */
  private countUnverifiedAnnouncement(address: string, claim: CreationClaim, err: unknown): void {
    this.provenance.count("announcement-unverified", claim.factory);
    this.logger.debug("PairCreated from an untrusted emitter could not be verified; dropped", {
      address,
      emitter: claim.factory,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  /**
   * Where a pool came from, judged from its own answers. Registration is
   * asked of the factory the pool names, so a counterfeit that claims a
   * trusted factory is caught by that factory's registry. Enforce skips the
   * registry call for an untrusted factory, because the answer could not
   * change the outcome. Transport failures propagate to the caller's
   * transient path.
   */
  private async judgeProvenance(address: string, state: PoolState): Promise<ProvenanceVerdict> {
    if (!state.factory) {
      // Pons pools have no factory(), but the Pons factory's registry names
      // them. The pool keeps its own (empty) answer; its creation log fills
      // the factory in when it is ingested (see fillFactory).
      return (await this.registeredByTrustedFactory(address, state))
        ? { action: "store" }
        : this.unverified("no-factory");
    }
    const trusted = this.trusted.has(state.factory);
    if (!trusted && this.mode === "enforce") return this.unverified("untrusted-factory");
    const registration = await this.contracts.poolRegistration(address, state);
    switch (registration.status) {
      case "registered":
        return trusted ? { action: "store" } : this.unverified("untrusted-factory");
      case "other":
        return { action: "drop", reason: "registry-mismatch" };
      case "unregistered":
        // A trusted factory's zero may be an endpoint lagging the pool's own
        // reads. An untrusted factory's zero proves nothing either way (a
        // dynamic-fee factory registers a pool under its creation tier, not
        // its current fee()), and no answer could make the pool trusted.
        return trusted ? { action: "retry", reason: "registry-zero" } : this.unverified("untrusted-factory");
      case "unsupported":
        // Every trusted factory answers for its own pools, so a pool that
        // names one it cannot be asked about is not that factory's pool, and
        // storing it would carry the trusted label nobody vouched for.
        return trusted
          ? { action: "drop", reason: "trusted-unverifiable" }
          : this.unverified("registry-unsupported");
    }
  }

  /** Does a trusted factory's registry name this pool? Asked for a pool with no factory() of its own. */
  private async registeredByTrustedFactory(address: string, state: PoolState): Promise<boolean> {
    for (const factory of this.trusted) {
      const registration = await this.contracts.poolRegistration(address, { ...state, factory });
      if (registration.status === "registered") return true;
    }
    return false;
  }

  /** A provenance that cannot be established: the mode decides. */
  private unverified(reason: ProvenanceReason): ProvenanceVerdict {
    return this.mode === "enforce" ? { action: "drop", reason } : { action: "store", reason };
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
      this.setFailure(address, { attempts: 0, retryAtMs: Infinity, permanent: true });
      this.logger.warn("Pool reverted on-chain (not a real pair); skipping future attempts", {
        address,
        error: message,
      });
      return;
    }
    this.coolDown(address, message, "warn");
  }

  /**
   * Cool a pool down with doubling backoff; past the attempt budget it is
   * given up on until restart. Used for transport failures and for a factory
   * registry that does not (yet) name a new pool.
   */
  private coolDown(address: string, cause: string, level: "warn" | "debug"): void {
    const attempts = (this.failed.get(address)?.attempts ?? 0) + 1;
    const permanent = attempts >= TRANSIENT_MAX_ATTEMPTS;
    const delayMs = Math.min(
      TRANSIENT_RETRY_BASE_MS * 2 ** (attempts - 1),
      TRANSIENT_RETRY_MAX_MS,
    );
    this.setFailure(address, { attempts, retryAtMs: Date.now() + delayMs, permanent });
    this.logger[level](
      permanent
        ? "Failed to resolve pool; retry budget exhausted — giving up until restart"
        : "Failed to resolve pool; will retry on a later sighting",
      {
        address,
        attempt: attempts,
        maxAttempts: TRANSIENT_MAX_ATTEMPTS,
        ...(permanent ? {} : { retryInMs: delayMs }),
        error: cause,
      },
    );
  }

  /** Record a failure, refreshing its recency; past FAILED_MAX the coldest entry is forgotten. */
  private setFailure(address: string, failure: FailedPool): void {
    this.failed.delete(address);
    this.failed.set(address, failure);
    if (this.failed.size > FAILED_MAX) {
      const oldest = this.failed.keys().next().value;
      if (oldest !== undefined) this.failed.delete(oldest);
    }
  }
}

/** Does a stored pair carry exactly the identity a PairCreated log describes? */
function matchesClaim(pair: Pair, claim: CreationClaim): boolean {
  return (
    pair.version === "v2" &&
    pair.token0 === claim.token0 &&
    pair.token1 === claim.token1 &&
    pair.factory === claim.factory
  );
}

/** Is a stored pair the same V2 pool as a PairCreated log describes, short only of a factory? */
function fillsMissingFactory(pair: Pair, claim: CreationClaim): boolean {
  return pair.version === "v2" && pair.factory === "" && pair.token0 === claim.token0 && pair.token1 === claim.token1;
}

/** Do a pool's own answers bear out a PairCreated log about it? */
function stateMatchesClaim(state: PoolState, claim: CreationClaim): boolean {
  return (
    state.version === "v2" &&
    state.token0 === claim.token0 &&
    state.token1 === claim.token1 &&
    state.factory === claim.factory
  );
}

/** What a counted reason led to under `mode`. */
function outcomeOf(reason: ProvenanceReason, mode: PoolProvenanceMode): "stored" | "dropped" | "retried" {
  if (reason === "registry-zero") return "retried";
  if (
    reason === "untrusted-factory" ||
    reason === "no-factory" ||
    reason === "registry-unsupported" ||
    reason === "self-announced"
  ) {
    return mode === "observe" ? "stored" : "dropped";
  }
  return "dropped";
}

/** Provenance counts for one reporting window, bounded in the factories they keep. */
class ProvenanceCounters {
  private verified = 0;
  private fromCreationLogs = 0;
  private factoriesFilled = 0;
  private readonly byReason = new Map<ProvenanceReason, { total: number; factories: Map<string, number> }>();

  public accept(kind: "verified" | "creation-log" | "factory-filled"): void {
    if (kind === "verified") this.verified += 1;
    else if (kind === "creation-log") this.fromCreationLogs += 1;
    else this.factoriesFilled += 1;
  }

  public count(reason: ProvenanceReason, factory: string): void {
    let entry = this.byReason.get(reason);
    if (!entry) {
      entry = { total: 0, factories: new Map() };
      this.byReason.set(reason, entry);
    }
    entry.total += 1;
    const label = factory || "none";
    const key = entry.factories.has(label) || entry.factories.size < PROVENANCE_FACTORY_KEYS ? label : "other";
    entry.factories.set(key, (entry.factories.get(key) ?? 0) + 1);
  }

  public take(mode: PoolProvenanceMode): ProvenanceReport | null {
    if (this.verified === 0 && this.fromCreationLogs === 0 && this.factoriesFilled === 0 && this.byReason.size === 0) {
      return null;
    }
    const reasons: Record<string, { total: number; outcome: "stored" | "dropped" | "retried"; factories: Record<string, number> }> = {};
    for (const [reason, entry] of this.byReason) {
      const top = [...entry.factories].sort((a, b) => b[1] - a[1]).slice(0, PROVENANCE_TOP_FACTORIES);
      reasons[reason] = { total: entry.total, outcome: outcomeOf(reason, mode), factories: Object.fromEntries(top) };
    }
    const report: ProvenanceReport = {
      mode,
      verified: this.verified,
      fromCreationLogs: this.fromCreationLogs,
      factoriesFilled: this.factoriesFilled,
      reasons,
    };
    this.verified = 0;
    this.fromCreationLogs = 0;
    this.factoriesFilled = 0;
    this.byReason.clear();
    return report;
  }
}
