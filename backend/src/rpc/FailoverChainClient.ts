import type { IChainClient, ILogger, LogFilter } from "../interfaces";
import type { ChainNetwork, Log, RpcBlock, RpcReceipt } from "../types";
import { isDeterministicRevert } from "./HttpChainClient";

/** Which endpoint is currently serving calls. */
export type RpcMode = "primary" | "fallback";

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
}

export interface FailoverChainClientOptions {
  /** Consecutive primary failures that trip the breaker into fallback mode. */
  readonly failureThreshold?: number;
  /** How often to probe the primary for recovery while in fallback mode (ms). */
  readonly probeIntervalMs?: number;
  /** Consecutive successful probes required before failing back to primary. */
  readonly recoveryProbes?: number;
  /**
   * A recovery probe only counts when the primary's head is within this many
   * blocks of the fallback's — a node that answers RPC but has stopped syncing
   * (e.g. its sequencer feed died) must not win traffic back. 0 disables the
   * comparison (probe success alone recovers).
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

/**
 * {@link IChainClient} that serves from a primary endpoint (the self-hosted
 * archive node) and fails over to a secondary (the hosted provider) when the
 * primary is unhealthy.
 *
 * Behaviour:
 *  - PRIMARY mode: every call goes to the primary. A call that exhausts the
 *    primary's own retry budget is transparently retried once on the fallback,
 *    so callers stay alive through a blip without any mode change. After
 *    `failureThreshold` CONSECUTIVE primary failures the breaker trips.
 *  - FALLBACK mode: calls skip the primary entirely (no per-call latency tax
 *    while it is down). A background probe checks the primary every
 *    `probeIntervalMs`; after `recoveryProbes` consecutive healthy probes —
 *    each also requiring the primary's head to be within `maxHeadLagBlocks`
 *    of the fallback's — traffic switches back automatically.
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
  private stopped = false;

  constructor(
    private readonly primary: IChainClient,
    private readonly fallback: IChainClient,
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
      if (isDeterministicRevert(err)) throw err;
      this.recordPrimaryFailure(op, err);
      return this.viaFallback(exec);
    }
  }

  /** Every fallback request goes through here so its health is measured on the traffic it carries. */
  private async viaFallback<T>(exec: (client: IChainClient) => Promise<T>): Promise<T> {
    try {
      const result = await exec(this.fallback);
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
    this.logger.error("RPC FALLBACK MODE: primary endpoint unhealthy, all traffic now on fallback", {
      reason,
      failoverCount: this.failoverCount,
      probeIntervalMs: this.probeIntervalMs,
    });
    // All traffic now measures the fallback.
    this.stopFallbackProbing();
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
        if (fallbackHead !== undefined && primaryHead < fallbackHead - this.maxHeadLagBlocks) {
          this.probeSuccesses = 0;
          this.logger.warn("Primary RPC reachable but lagging; staying in fallback mode", {
            primaryHead,
            fallbackHead,
            maxHeadLagBlocks: this.maxHeadLagBlocks,
          });
          return;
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

  /** Stop background probing (called on application shutdown). Idempotent. */
  public stop(): void {
    this.stopped = true;
    this.stopProbing();
    this.stopFallbackProbing();
  }

  /** Current failover state for the ops dashboard / health endpoint. */
  public getStatus(): RpcFailoverStatus {
    return {
      fallbackConfigured: true,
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
