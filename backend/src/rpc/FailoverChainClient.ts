import type { IChainClient, ILogger, LogFilter } from "../interfaces";
import type { ChainNetwork, Log, RpcBlock, RpcReceipt } from "../types";
import { isDeterministicRevert } from "./HttpChainClient";

/** Which endpoint is currently serving calls. */
export type RpcMode = "primary" | "fallback";

/**
 * Consecutive primary-mode lag probes that must each see the primary more than
 * `maxHeadLagBlocks` behind the fallback before the breaker trips. The hosted
 * provider's head can run ahead of the node for a moment (the two concurrent
 * reads land at different points of a ~10 block/s chain, and the provider
 * sees the sequencer feed first), and one re-execution burst can look like a
 * lag of thousands for a single sample; three agreeing probes, one interval
 * apart, cannot.
 */
export const LAG_TRIP_PROBES = 3;

/**
 * Upper bound on the boot lag check. A process that restarts while the node
 * lags must not hold every startable behind a slow endpoint: past this the
 * check is abandoned and the client starts in primary mode as before.
 */
export const BOOT_LAG_CHECK_MS = 5_000;

/**
 * Point-in-time failover state, safe to serialize onto the ops dashboard and
 * health endpoints. Deliberately carries no endpoint URLs — provider URLs embed
 * API keys and must never leave the process.
 */
export interface RpcFailoverStatus {
  readonly fallbackConfigured: boolean;
  readonly mode: RpcMode;
  /** Epoch ms when the current mode was entered. */
  readonly since: number;
  readonly consecutivePrimaryFailures: number;
  /** How many times the breaker has tripped over the process lifetime. */
  readonly failoverCount: number;
  readonly lastFailoverAt: number | undefined;
  /** Op + error message that tripped the breaker (already key-free). */
  readonly lastFailoverReason: string | undefined;
  readonly lastRecoveryAt: number | undefined;
  /** Fallback calls failed in a row; a deterministic revert counts as an answer. */
  readonly consecutiveFallbackFailures: number;
  /** True once `consecutiveFallbackFailures` reaches the fallback threshold: there is no working failover. */
  readonly fallbackErroring: boolean;
  readonly lastFallbackFailureAt: number | undefined;
  readonly lastFallbackSuccessAt: number | undefined;
  /** When both heads were last read for a lag comparison (either mode). */
  readonly lastLagProbeAt: number | undefined;
  /** The heads of that comparison; a pair from one probe, never mixed. */
  readonly primaryHead: number | undefined;
  readonly fallbackHead: number | undefined;
  /** Trips caused by the primary lagging the fallback (a subset of `failoverCount`). */
  readonly lagTripsTotal: number;
}

export interface FailoverChainClientOptions {
  /** Consecutive primary failures that trip the breaker into fallback mode. */
  readonly failureThreshold?: number;
  /** How often to probe (ms): the primary for recovery in fallback mode, the heads for lag in primary mode. */
  readonly probeIntervalMs?: number;
  /** Consecutive successful probes required before failing back to primary. */
  readonly recoveryProbes?: number;
  /**
   * Head-lag tolerance in blocks. In fallback mode a recovery probe only counts
   * when the primary's head is within this many blocks of the fallback's — a
   * node that answers RPC but has stopped syncing (e.g. its sequencer feed
   * died) must not win traffic back. In primary mode the same comparison runs
   * on every probe and trips the breaker after {@link LAG_TRIP_PROBES}
   * consecutive violations, and once at boot. 0 disables all of it (probe
   * success alone recovers; a lagging primary never trips).
   */
  readonly maxHeadLagBlocks?: number;
  /**
   * Consecutive failed fallback calls that mark the fallback as erroring.
   * While it is erroring in primary mode the fallback is re-probed every
   * `probeIntervalMs` (real traffic only reaches it on a primary failure), so
   * the mark clears once the provider answers again.
   */
  readonly fallbackFailureThreshold?: number;
  /** Notified on every mode transition (used to raise/clear the ops alert). */
  readonly onModeChange?: (status: RpcFailoverStatus) => void;
}

/** One lag sample: both heads read by the same probe. */
interface HeadPair {
  readonly primaryHead: number;
  readonly fallbackHead: number;
}

/**
 * {@link IChainClient} that serves from a primary endpoint (the self-hosted
 * archive node) and fails over to a secondary (the hosted provider) when the
 * primary is unhealthy.
 *
 * Behaviour:
 *  - PRIMARY mode: every call goes to the primary. A call that exhausts the
 *    primary's own retry budget is transparently retried once on the fallback,
 *    so callers stay alive through a blip without any mode change. After
 *    `failureThreshold` CONSECUTIVE primary failures the breaker trips. A
 *    background lag probe reads both heads every `probeIntervalMs`; after
 *    {@link LAG_TRIP_PROBES} consecutive probes with the primary more than
 *    `maxHeadLagBlocks` behind the fallback the breaker trips the same way
 *    (a node that answers but is stuck days behind the chain is as useless to
 *    the ingestion tails as one that is down). {@link start} runs that
 *    comparison once, bounded, so a restart while the node lags begins on the
 *    fallback instead of three intervals later.
 *  - FALLBACK mode: calls skip the primary entirely (no per-call latency tax
 *    while it is down). A background probe checks the primary every
 *    `probeIntervalMs`; after `recoveryProbes` consecutive healthy probes —
 *    each also requiring the primary's head to be within `maxHeadLagBlocks`
 *    of the fallback's — traffic switches back automatically.
 *
 * A lag trip never happens towards a fallback that cannot be trusted: when the
 * fallback head read fails, when the fallback is marked erroring, or when no
 * fallback is configured at all (the client is then a pass-through to the
 * primary and arms no probe).
 *
 * Deterministic contract reverts are rethrown untouched: they would fail
 * identically on the fallback, so they neither count as ill-health nor burn a
 * fallback request.
 */
export class FailoverChainClient implements IChainClient {
  private readonly logger: ILogger;
  private readonly failureThreshold: number;
  private readonly probeIntervalMs: number;
  private readonly recoveryProbes: number;
  private readonly maxHeadLagBlocks: number;
  private readonly fallbackFailureThreshold: number;
  private readonly onModeChange: ((status: RpcFailoverStatus) => void) | undefined;

  private mode: RpcMode = "primary";
  private since = Date.now();
  private consecutiveFailures = 0;
  private failoverCount = 0;
  private lastFailoverAt: number | undefined;
  private lastFailoverReason: string | undefined;
  private lastRecoveryAt: number | undefined;

  private consecutiveFallbackFailures = 0;
  private lastFallbackFailureAt: number | undefined;
  private lastFallbackSuccessAt: number | undefined;

  private probeTimer: NodeJS.Timeout | undefined;
  private probeSuccesses = 0;
  /** Guards against probes stacking when one runs longer than the interval. */
  private probeInFlight = false;
  private fallbackProbeTimer: NodeJS.Timeout | undefined;
  private fallbackProbeInFlight = false;

  private lagProbeTimer: NodeJS.Timeout | undefined;
  private lagProbeInFlight = false;
  /** Primary-mode probes in a row that saw the primary beyond the lag tolerance. */
  private consecutiveLagProbes = 0;
  private lastLagProbeAt: number | undefined;
  private primaryHead: number | undefined;
  private fallbackHead: number | undefined;
  private lagTripsTotal = 0;

  private started = false;
  private stopped = false;

  constructor(
    private readonly primary: IChainClient,
    private readonly fallback: IChainClient | undefined,
    options: FailoverChainClientOptions,
    logger: ILogger,
  ) {
    this.logger = logger.child("rpc-failover");
    this.failureThreshold = Math.max(1, options.failureThreshold ?? 3);
    this.probeIntervalMs = Math.max(1_000, options.probeIntervalMs ?? 15_000);
    this.recoveryProbes = Math.max(1, options.recoveryProbes ?? 3);
    this.maxHeadLagBlocks = Math.max(0, options.maxHeadLagBlocks ?? 1_000);
    this.fallbackFailureThreshold = Math.max(1, options.fallbackFailureThreshold ?? 3);
    this.onModeChange = options.onModeChange;
  }

  // ---------------------------------------------------------------- routing

  /**
   * Route one call. In primary mode a non-revert failure is served from the
   * fallback for THIS call and counted toward the breaker; in fallback mode
   * the primary is not consulted at all (the probe loop owns recovery).
   * Without a fallback the client is a pass-through: nothing is counted.
   */
  private async run<T>(op: string, exec: (client: IChainClient) => Promise<T>): Promise<T> {
    if (this.mode === "fallback") {
      return this.viaFallback(exec);
    }
    try {
      const result = await exec(this.primary);
      this.consecutiveFailures = 0;
      return result;
    } catch (err) {
      if (isDeterministicRevert(err) || this.fallback === undefined) throw err;
      this.recordPrimaryFailure(op, err);
      return this.viaFallback(exec);
    }
  }

  /** Every fallback request goes through here so its health is measured on the traffic it carries. */
  private async viaFallback<T>(exec: (client: IChainClient) => Promise<T>): Promise<T> {
    const fallback = this.fallback;
    if (fallback === undefined) throw new Error("No RPC fallback configured");
    try {
      const result = await exec(fallback);
      this.recordFallbackOutcome(true);
      return result;
    } catch (err) {
      this.recordFallbackOutcome(isDeterministicRevert(err));
      throw err;
    }
  }

  private get fallbackErroring(): boolean {
    return this.consecutiveFallbackFailures >= this.fallbackFailureThreshold;
  }

  /** The head comparison is armed only with a fallback to compare against and a tolerance to compare with. */
  private get lagCheckEnabled(): boolean {
    return this.fallback !== undefined && this.maxHeadLagBlocks > 0;
  }

  private recordFallbackOutcome(answered: boolean): void {
    const wasErroring = this.fallbackErroring;
    if (answered) {
      this.consecutiveFallbackFailures = 0;
      this.lastFallbackSuccessAt = Date.now();
      if (wasErroring) {
        this.stopFallbackProbing();
        this.logger.info("Fallback RPC answering again; failover restored");
      }
      return;
    }
    this.consecutiveFallbackFailures++;
    this.lastFallbackFailureAt = Date.now();
    if (!wasErroring && this.fallbackErroring) {
      this.logger.error("RPC FALLBACK ERRORING: the secondary endpoint is failing; there is no working failover", {
        consecutiveFallbackFailures: this.consecutiveFallbackFailures,
        mode: this.mode,
      });
      if (this.mode === "primary") this.startFallbackProbing();
    }
  }

  private recordPrimaryFailure(op: string, err: unknown): void {
    this.consecutiveFailures++;
    const message = err instanceof Error ? err.message : String(err);
    this.logger.warn("Primary RPC call failed; serving from fallback", {
      op,
      consecutiveFailures: this.consecutiveFailures,
      error: message,
    });
    if (this.consecutiveFailures >= this.failureThreshold && this.mode === "primary") {
      this.enterFallbackMode(`${op}: ${message}`);
    }
  }

  private enterFallbackMode(reason: string): void {
    this.mode = "fallback";
    this.since = Date.now();
    this.failoverCount++;
    this.lastFailoverAt = this.since;
    this.lastFailoverReason = reason;
    this.probeSuccesses = 0;
    this.consecutiveLagProbes = 0;
    this.logger.error("RPC FALLBACK MODE: primary endpoint unhealthy, all traffic now on fallback", {
      reason,
      failoverCount: this.failoverCount,
      probeIntervalMs: this.probeIntervalMs,
    });
    // All traffic now measures the fallback.
    this.stopFallbackProbing();
    this.stopLagProbing();
    this.startProbing();
    this.notifyModeChange();
  }

  private exitFallbackMode(): void {
    this.mode = "primary";
    this.since = Date.now();
    this.lastRecoveryAt = this.since;
    this.consecutiveFailures = 0;
    this.probeSuccesses = 0;
    this.stopProbing();
    if (this.fallbackErroring) this.startFallbackProbing();
    this.startLagProbing();
    this.logger.info("Primary RPC recovered; traffic switched back from fallback");
    this.notifyModeChange();
  }

  private notifyModeChange(): void {
    try {
      this.onModeChange?.(this.getStatus());
    } catch (err) {
      // An observer must never be able to break the client it observes.
      this.logger.warn("onModeChange observer threw", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // ---------------------------------------------------------------- probing

  private startProbing(): void {
    if (this.probeTimer !== undefined || this.stopped) return;
    const timer = setInterval(() => void this.probePrimary(), this.probeIntervalMs);
    // Never hold the process open for a health probe.
    timer.unref?.();
    this.probeTimer = timer;
  }

  private stopProbing(): void {
    if (this.probeTimer !== undefined) {
      clearInterval(this.probeTimer);
      this.probeTimer = undefined;
    }
    this.probeInFlight = false;
  }

  private startFallbackProbing(): void {
    if (this.fallbackProbeTimer !== undefined || this.stopped) return;
    const timer = setInterval(() => void this.probeFallback(), this.probeIntervalMs);
    timer.unref?.();
    this.fallbackProbeTimer = timer;
  }

  private stopFallbackProbing(): void {
    if (this.fallbackProbeTimer !== undefined) {
      clearInterval(this.fallbackProbeTimer);
      this.fallbackProbeTimer = undefined;
    }
  }

  private startLagProbing(): void {
    if (this.lagProbeTimer !== undefined || this.stopped || !this.started || !this.lagCheckEnabled) return;
    const timer = setInterval(() => void this.probeLag(), this.probeIntervalMs);
    timer.unref?.();
    this.lagProbeTimer = timer;
  }

  private stopLagProbing(): void {
    if (this.lagProbeTimer !== undefined) {
      clearInterval(this.lagProbeTimer);
      this.lagProbeTimer = undefined;
    }
    this.consecutiveLagProbes = 0;
  }

  /**
   * One fallback health probe, armed only while the fallback is erroring in
   * primary mode. Exposed for tests (drives it without fake timers).
   */
  public async probeFallback(): Promise<void> {
    if (this.mode !== "primary" || !this.fallbackErroring || this.stopped) {
      this.stopFallbackProbing();
      return;
    }
    if (this.fallbackProbeInFlight) return;
    this.fallbackProbeInFlight = true;
    try {
      await this.viaFallback((c) => c.getBlockNumber());
    } catch {
      // Counted by viaFallback; the mark stays until the provider answers.
    } finally {
      this.fallbackProbeInFlight = false;
    }
  }

  /**
   * Read both heads concurrently, one eth_blockNumber each, bounded by the
   * endpoints' own request timeouts. The primary is read directly so a failed
   * probe read never counts toward the error breaker; the fallback read goes
   * through {@link viaFallback} so its health is measured like any other call.
   * Resolves undefined when either read fails: a half pair is not a sample.
   */
  private async readHeads(): Promise<HeadPair | undefined> {
    const [p, f] = await Promise.allSettled([
      this.primary.getBlockNumber(),
      this.viaFallback((c) => c.getBlockNumber()),
    ]);
    if (p.status !== "fulfilled" || f.status !== "fulfilled") return undefined;
    return { primaryHead: p.value, fallbackHead: f.value };
  }

  private recordHeads(heads: HeadPair): void {
    this.primaryHead = heads.primaryHead;
    this.fallbackHead = heads.fallbackHead;
    this.lastLagProbeAt = Date.now();
  }

  private lagging(heads: HeadPair): boolean {
    return heads.primaryHead < heads.fallbackHead - this.maxHeadLagBlocks;
  }

  /**
   * One stale-primary probe, armed only in primary mode. Exposed for tests
   * (drives it without fake timers). While the fallback is marked erroring
   * nothing is read: there is nothing to fail over to, and {@link probeFallback}
   * already owns re-probing it.
   */
  public async probeLag(): Promise<void> {
    if (this.mode !== "primary" || this.stopped || !this.lagCheckEnabled) {
      this.stopLagProbing();
      return;
    }
    if (this.lagProbeInFlight) return;
    if (this.fallbackErroring) {
      this.consecutiveLagProbes = 0;
      return;
    }
    this.lagProbeInFlight = true;
    try {
      const heads = await this.readHeads();
      if (heads === undefined || this.mode !== "primary" || this.stopped) {
        this.consecutiveLagProbes = 0;
        return;
      }
      this.recordHeads(heads);
      if (!this.lagging(heads)) {
        this.consecutiveLagProbes = 0;
        return;
      }
      this.consecutiveLagProbes++;
      this.logger.debug("Primary RPC lagging the fallback head", {
        primaryHead: heads.primaryHead,
        fallbackHead: heads.fallbackHead,
        lagBlocks: heads.fallbackHead - heads.primaryHead,
        maxHeadLagBlocks: this.maxHeadLagBlocks,
        probes: this.consecutiveLagProbes,
        required: LAG_TRIP_PROBES,
      });
      if (this.consecutiveLagProbes >= LAG_TRIP_PROBES) this.tripOnLag(heads);
    } finally {
      this.lagProbeInFlight = false;
    }
  }

  /** The same transition as an error trip; only the reason differs. */
  private tripOnLag(heads: HeadPair): void {
    this.lagTripsTotal++;
    this.enterFallbackMode(`primary lagging ${heads.fallbackHead - heads.primaryHead} blocks behind fallback`);
  }

  /** One recovery probe. Exposed for tests (drives it without fake timers). */
  public async probePrimary(): Promise<void> {
    if (this.mode !== "fallback" || this.stopped || this.probeInFlight) return;
    this.probeInFlight = true;
    try {
      const primaryHead = await this.primary.getBlockNumber();

      if (this.maxHeadLagBlocks > 0) {
        let fallbackHead: number | undefined;
        try {
          fallbackHead = await this.viaFallback((c) => c.getBlockNumber());
        } catch {
          // Fallback itself flaky — judge the primary on reachability alone.
        }
        if (fallbackHead !== undefined) {
          const heads = { primaryHead, fallbackHead };
          this.recordHeads(heads);
          if (this.lagging(heads)) {
            this.probeSuccesses = 0;
            this.logger.warn("Primary RPC reachable but lagging; staying in fallback mode", {
              primaryHead,
              fallbackHead,
              maxHeadLagBlocks: this.maxHeadLagBlocks,
            });
            return;
          }
        }
      }

      this.probeSuccesses++;
      this.logger.debug("Primary RPC probe ok", {
        successes: this.probeSuccesses,
        required: this.recoveryProbes,
      });
      if (this.probeSuccesses >= this.recoveryProbes) {
        this.exitFallbackMode();
      }
    } catch (err) {
      this.probeSuccesses = 0;
      this.logger.debug("Primary RPC probe failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.probeInFlight = false;
    }
  }

  // ------------------------------------------------------------- lifecycle

  /**
   * Boot check, then arm the primary-mode lag probe. Runs the head comparison
   * once, bounded by {@link BOOT_LAG_CHECK_MS}, and trips at once when the
   * primary is already beyond the tolerance; a failed or late read starts in
   * primary mode as before. Idempotent; a no-op without a fallback or with
   * `maxHeadLagBlocks` 0.
   */
  public async start(): Promise<void> {
    if (this.started || this.stopped) return;
    this.started = true;
    if (!this.lagCheckEnabled || this.mode !== "primary") return;

    const heads = await this.readHeadsWithin(BOOT_LAG_CHECK_MS);
    if (this.stopped || this.mode !== "primary") return;
    if (heads === undefined) {
      this.logger.debug("Boot lag check inconclusive; starting on the primary");
    } else {
      this.recordHeads(heads);
      if (this.lagging(heads)) {
        this.tripOnLag(heads);
        return;
      }
    }
    this.startLagProbing();
  }

  private async readHeadsWithin(ms: number): Promise<HeadPair | undefined> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), ms);
      timer.unref?.();
    });
    try {
      return await Promise.race([this.readHeads(), late]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** Stop background probing (called on application shutdown). Idempotent. */
  public stop(): void {
    this.stopped = true;
    this.stopProbing();
    this.stopFallbackProbing();
    this.stopLagProbing();
  }

  /** Current failover state for the ops dashboard / health endpoint. */
  public getStatus(): RpcFailoverStatus {
    return {
      fallbackConfigured: this.fallback !== undefined,
      mode: this.mode,
      since: this.since,
      consecutivePrimaryFailures: this.consecutiveFailures,
      failoverCount: this.failoverCount,
      lastFailoverAt: this.lastFailoverAt,
      lastFailoverReason: this.lastFailoverReason,
      lastRecoveryAt: this.lastRecoveryAt,
      consecutiveFallbackFailures: this.consecutiveFallbackFailures,
      fallbackErroring: this.fallbackErroring,
      lastFallbackFailureAt: this.lastFallbackFailureAt,
      lastFallbackSuccessAt: this.lastFallbackSuccessAt,
      lastLagProbeAt: this.lastLagProbeAt,
      primaryHead: this.primaryHead,
      fallbackHead: this.fallbackHead,
      lagTripsTotal: this.lagTripsTotal,
    };
  }

  // ------------------------------------------------------- IChainClient ops

  public getBlockNumber(): Promise<number> {
    return this.run("getBlockNumber", (c) => c.getBlockNumber());
  }

  public getLogs(filter: LogFilter): Promise<Log[]> {
    return this.run("getLogs", (c) => c.getLogs(filter));
  }

  public getBlockTimestamp(blockNumber: number): Promise<number> {
    return this.run("getBlockTimestamp", (c) => c.getBlockTimestamp(blockNumber));
  }

  public call(to: string, data: string): Promise<string> {
    return this.run("call", (c) => c.call(to, data));
  }

  public getBalance(address: string): Promise<bigint> {
    return this.run("getBalance", (c) => c.getBalance(address));
  }

  public getNetwork(): Promise<ChainNetwork> {
    return this.run("getNetwork", (c) => c.getNetwork());
  }

  public getBlockWithTransactions(blockNumber: number): Promise<RpcBlock | null> {
    return this.run("getBlockWithTransactions", (c) =>
      c.getBlockWithTransactions ? c.getBlockWithTransactions(blockNumber) : Promise.resolve(null),
    );
  }

  public getTransactionReceipt(hash: string): Promise<RpcReceipt | null> {
    return this.run("getTransactionReceipt", (c) =>
      c.getTransactionReceipt ? c.getTransactionReceipt(hash) : Promise.resolve(null),
    );
  }

  /**
   * Contract note: the HTTP client never throws here — null already means
   * "unsupported or transient miss, use per-tx receipts" — so this op cannot
   * trip the breaker; it simply inherits whichever endpoint is active.
   */
  public getBlockReceipts(blockNumber: number): Promise<RpcReceipt[] | null> {
    return this.run("getBlockReceipts", (c) =>
      c.getBlockReceipts ? c.getBlockReceipts(blockNumber) : Promise.resolve(null),
    );
  }

  public getCode(address: string): Promise<string> {
    return this.run("getCode", (c) => (c.getCode ? c.getCode(address) : Promise.resolve("0x")));
  }

  public getTransactionSender(hash: string): Promise<string | null> {
    return this.run("getTransactionSender", (c) =>
      c.getTransactionSender ? c.getTransactionSender(hash) : Promise.resolve(null),
    );
  }

  public getTransactionInput(hash: string): Promise<string | null> {
    return this.run("getTransactionInput", (c) =>
      c.getTransactionInput ? c.getTransactionInput(hash) : Promise.resolve(null),
    );
  }

  // getSyncStatus is deliberately NOT implemented: routed through run(), a
  // fallback-mode (or failed-primary) call would return the hosted provider's
  // eth_syncing as if it were the node's. The node probe holds the primary
  // HttpChainClient directly.
}
