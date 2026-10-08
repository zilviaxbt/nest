import type { IChainClient, ILogger, LogFilter } from "../interfaces";
import type { ChainNetwork, Log, RpcBlock, RpcReceipt } from "../types";
import { isDeterministicRevert } from "./HttpChainClient";

/** Which endpoint is currently serving calls. */
export type RpcMode = "primary" | "fallback";

/**
 * The fallback's same-chain check. "unverified": not read yet, or the read
 * failed (it is retried on the next use). "verified": its eth_chainId equals
 * the expected chain. "mismatch": it serves another chain, so it is refused for
 * the life of the process (a wrong URL does not fix itself).
 */
export type FallbackChainCheck = "unverified" | "verified" | "mismatch";

/**
 * Default number of consecutive primary-mode lag probes that must each see the
 * primary beyond the trip bound before the breaker trips. The hosted provider's
 * head can run ahead of the node for a moment (the two concurrent reads land at
 * different points of a ~10 block/s chain, and the provider sees the sequencer
 * feed first), and one re-execution burst can look like a lag of thousands for
 * a single sample; three agreeing probes, one interval apart, cannot.
 */
export const DEFAULT_LAG_TRIP_PROBES = 3;

/**
 * Default recovery bound in blocks: after a trip, a recovery probe counts only
 * with the primary at most this far behind the fallback. Ten times tighter than
 * the default trip bound (1,000), so a node hovering anywhere in between stays
 * where it is instead of flapping. Clamped to the trip bound.
 */
export const DEFAULT_RECOVERY_MAX_HEAD_LAG_BLOCKS = 100;

/**
 * Upper bound on the boot check (same-chain check and head comparison, run
 * concurrently). A process that restarts while the node lags must not hold
 * every startable behind a slow endpoint: past this the check is abandoned and
 * the client starts in primary mode as before.
 */
export const BOOT_LAG_CHECK_MS = 5_000;

/** Longest a caller waits on the same-chain check; the read itself may settle later. */
export const CHAIN_CHECK_TIMEOUT_MS = 5_000;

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
  /** The fallback's same-chain check; nothing is served from it until "verified". */
  readonly fallbackChainCheck: FallbackChainCheck;
  /** The chain id the fallback answered (undefined until it has answered). */
  readonly fallbackChainId: number | undefined;
  /** The chain id it must match: the configured one, else the primary's own answer. */
  readonly expectedChainId: number | undefined;
  /** Trips the breaker wanted and refused because the fallback was not verified. */
  readonly refusedFailovers: number;
  readonly lastRefusedAt: number | undefined;
  /** The refused trip's reason (key-free, like `lastFailoverReason`). */
  readonly lastRefusedReason: string | undefined;
  /**
   * Block reads handed back to the caller as a {@link BeyondHeadError}: past
   * the head of the endpoint they were sent to, or a log range the fallback
   * answered in primary mode past the head the primary last reported.
   */
  readonly beyondHeadRefusals: number;
}

export interface FailoverChainClientOptions {
  /** Consecutive primary failures that trip the breaker into fallback mode. */
  readonly failureThreshold?: number;
  /** How often to probe (ms): the primary for recovery in fallback mode, both heads for lag in primary mode. */
  readonly probeIntervalMs?: number;
  /** Consecutive successful recovery probes required before failing back to primary. */
  readonly recoveryProbes?: number;
  /**
   * Trip bound in blocks. In primary mode the breaker trips once
   * `lagTripProbes` consecutive probes see the primary more than this far
   * behind the fallback, and at boot after one such reading. 0 disables every
   * lag comparison: no lag trip, no boot head check, and recovery on probe
   * success alone, though still never before the primary has reached every
   * log range the fallback handed out.
   */
  readonly maxHeadLagBlocks?: number;
  /**
   * Recovery bound in blocks (the hysteresis): a recovery probe counts only
   * with the primary at most this far behind the fallback. Default
   * {@link DEFAULT_RECOVERY_MAX_HEAD_LAG_BLOCKS}, clamped to `maxHeadLagBlocks`.
   */
  readonly recoveryMaxHeadLagBlocks?: number;
  /** Consecutive lagging probes that trip the breaker; default {@link DEFAULT_LAG_TRIP_PROBES}. */
  readonly lagTripProbes?: number;
  /**
   * The chain id the fallback must serve before it carries anything. Unset:
   * the primary's own eth_chainId, read when the check runs.
   */
  readonly expectedChainId?: number;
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
 * A block read handed back to the caller because an endpoint has not reached
 * the block yet: the one it was sent to, or, for a log range the fallback
 * answered in primary mode, the primary. Not ill-health: no breaker counts it,
 * and the caller retries.
 */
export class BeyondHeadError extends Error {
  constructor(
    public readonly endpoint: RpcMode,
    public readonly block: number,
    public readonly head: number,
  ) {
    super(`block ${block} is beyond the ${endpoint} endpoint's head ${head}`);
    this.name = "BeyondHeadError";
  }
}

/** One lag sample: both heads read by the same probe. */
interface HeadPair {
  readonly primaryHead: number;
  readonly fallbackHead: number;
}

/** Both head reads of one probe; a failed read leaves its side undefined. */
interface HeadSample {
  readonly primaryHead: number | undefined;
  readonly fallbackHead: number | undefined;
  readonly primaryError: unknown;
}

/**
 * {@link IChainClient} that serves from a primary endpoint (the self-hosted
 * archive node) and fails over to a secondary (the hosted provider) when the
 * primary is unhealthy or stuck behind the chain.
 *
 * Behaviour:
 *  - PRIMARY mode: every call goes to the primary. A call that exhausts the
 *    primary's own retry budget is transparently retried once on the fallback,
 *    so callers stay alive through a blip without any mode change. After
 *    `failureThreshold` CONSECUTIVE primary failures the breaker trips. A
 *    background lag probe reads both heads every `probeIntervalMs`; after
 *    `lagTripProbes` consecutive probes with the primary more than
 *    `maxHeadLagBlocks` behind the fallback the breaker trips the same way (a
 *    node that answers but is stuck behind the chain is as useless to the
 *    ingestion tails as one that is down). {@link start} runs that comparison
 *    once, bounded, so a restart while the node lags begins on the fallback
 *    instead of several intervals later.
 *  - FALLBACK mode: calls skip the primary entirely (no per-call latency tax
 *    while it is down). A background probe reads both heads every
 *    `probeIntervalMs`; after `recoveryProbes` consecutive probes with the
 *    primary within `recoveryMaxHeadLagBlocks` of the fallback — a tighter
 *    bound than the trip's, so the breaker cannot flap on a node that hovers
 *    near either one — and at or past every log range the fallback has
 *    handed out, traffic switches back automatically. While the fallback is
 *    failing its own calls, a reachable primary recovers on reachability
 *    alone.
 *
 * Guards on the fallback:
 *  - It serves nothing, not even a single retried call, until its
 *    eth_chainId has matched the expected chain (the configured CHAIN_ID, else
 *    the primary's own). The check runs at {@link start} and again before any
 *    use while it has not passed; a mismatch refuses the fallback for good and
 *    a failed read refuses it until a later read passes. Every refused trip is
 *    counted for the dashboard.
 *  - A lag trip never happens towards a fallback that cannot be trusted: when
 *    its head read fails, when it is marked erroring, or when none is
 *    configured at all (the client is then a pass-through to the primary and
 *    arms no probe).
 *
 * Block reads (getLogs, getBlockTimestamp) are only sent to an endpoint whose
 * head has reached the block, because a node asked for blocks past its head
 * can answer an empty list that would read as "no logs there". A block it has
 * not reached goes back to the caller as a {@link BeyondHeadError}, in either
 * mode, and is never served by the other endpoint instead: the caller's state
 * reads for that range (eth_call, transaction lookups) follow the mode, and a
 * primary short of the range would answer them for contracts and transactions
 * it does not have yet. For the same reason a log range the fallback answered
 * reaches a primary-mode caller only if the primary has reached it, and the
 * breaker returns to the primary only once the primary has reached every log
 * range the fallback has handed out (unless the fallback is failing its own
 * calls).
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
  private readonly recoveryMaxHeadLagBlocks: number;
  private readonly lagTripProbes: number;
  private readonly configuredChainId: number | undefined;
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
  /** Primary-mode probes that saw the primary beyond the trip bound, without a sane sample between them. */
  private consecutiveLagProbes = 0;
  private lastLagProbeAt: number | undefined;
  private primaryHead: number | undefined;
  private fallbackHead: number | undefined;
  private lagTripsTotal = 0;

  /** The head each endpoint last reported to this client (any read), for the block-read guard. */
  private primaryHeadSeen: number | undefined;
  private fallbackHeadSeen: number | undefined;
  /** The highest toBlock of any log range the fallback handed to a caller; recovery waits for the primary to reach it. */
  private fallbackLogsReach: number | undefined;
  private beyondHeadRefusals = 0;

  private fallbackChainCheck: FallbackChainCheck = "unverified";
  private fallbackChainId: number | undefined;
  private expectedChainId: number | undefined;
  private chainCheckInFlight: Promise<FallbackChainCheck> | undefined;
  private chainCheckFailureLogged = false;
  /** The check state the last refusal was logged under: one error line per state, not per refusal. */
  private refusalLoggedUnder: FallbackChainCheck | undefined;
  private refusedFailovers = 0;
  private lastRefusedAt: number | undefined;
  private lastRefusedReason: string | undefined;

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
    this.recoveryMaxHeadLagBlocks = Math.min(
      this.maxHeadLagBlocks,
      Math.max(0, options.recoveryMaxHeadLagBlocks ?? DEFAULT_RECOVERY_MAX_HEAD_LAG_BLOCKS),
    );
    this.lagTripProbes = Math.max(1, options.lagTripProbes ?? DEFAULT_LAG_TRIP_PROBES);
    this.configuredChainId = options.expectedChainId;
    this.expectedChainId = options.expectedChainId;
    this.fallbackFailureThreshold = Math.max(1, options.fallbackFailureThreshold ?? 3);
    this.onModeChange = options.onModeChange;
  }

  // ---------------------------------------------------------------- routing

  /**
   * Route one call. In primary mode a non-revert failure is served from the
   * fallback for THIS call (once the fallback has passed its same-chain check)
   * and counted toward the breaker; a block the primary has not reached is
   * neither, it goes back to the caller. In fallback mode the primary is not
   * consulted at all (the probe loop owns recovery). Without a fallback the
   * client is a pass-through: nothing is counted.
   */
  private async run<T>(op: string, exec: (client: IChainClient) => Promise<T>): Promise<T> {
    const fallback = this.fallback;
    if (this.mode === "fallback" && fallback !== undefined) {
      return this.viaFallback(fallback, exec);
    }
    try {
      const result = await exec(this.primary);
      this.consecutiveFailures = 0;
      return result;
    } catch (err) {
      // A range planned from a fallback head is not served by the fallback
      // instead: its state reads would still go to the primary, which has not
      // reached its contracts or transactions either. The caller retries.
      if (fallback === undefined || isDeterministicRevert(err) || err instanceof BeyondHeadError) throw err;
      // The check first, so a trip this failure requests sees its verdict.
      const check = await this.ensureChainChecked();
      this.recordPrimaryFailure(op, err, check === "verified");
      if (check !== "verified") throw err;
      return this.viaFallback(fallback, exec);
    }
  }

  /** Every fallback request goes through here so its health is measured on the traffic it carries. */
  private async viaFallback<T>(fallback: IChainClient, exec: (client: IChainClient) => Promise<T>): Promise<T> {
    try {
      const result = await exec(fallback);
      this.recordFallbackOutcome(true);
      return result;
    } catch (err) {
      // Not having reached a block yet is not ill-health; the caller retries.
      if (err instanceof BeyondHeadError) throw err;
      this.recordFallbackOutcome(isDeterministicRevert(err));
      throw err;
    }
  }

  /**
   * Refuse a read of `block` on an endpoint whose head has not reached it. The
   * head is the one that endpoint last reported to this client, re-read when
   * it falls short; a failed re-read propagates as that endpoint's failure. A
   * pass-through client (no fallback) checks nothing, as before.
   */
  private async assertReached(client: IChainClient, block: number): Promise<void> {
    if (this.fallback === undefined) return;
    const seen = client === this.primary ? this.primaryHeadSeen : this.fallbackHeadSeen;
    if (seen !== undefined && block <= seen) return;
    const head = await this.readHead(client);
    if (block <= head) return;
    this.beyondHeadRefusals++;
    throw new BeyondHeadError(client === this.primary ? "primary" : "fallback", block, head);
  }

  /**
   * Hand a log range the fallback answered to the caller, or refuse it. In
   * primary mode (a retried call, or one in flight when the breaker switched
   * back) the caller's state reads for the range go to the primary, so the
   * primary must have reported a head at or past it. A range handed out is
   * remembered: the breaker does not return to a primary short of it, since
   * the caller may still hold those logs (a prefetch). Synchronous, so a
   * recovery decision either sees the range or runs before this check does.
   */
  private admitFallbackLogs(toBlock: number): void {
    const primaryHead = this.primaryHeadSeen;
    if (this.mode === "primary" && primaryHead !== undefined && toBlock > primaryHead) {
      this.beyondHeadRefusals++;
      throw new BeyondHeadError("primary", toBlock, primaryHead);
    }
    this.fallbackLogsReach = Math.max(this.fallbackLogsReach ?? toBlock, toBlock);
  }

  /** One head read on one endpoint, remembered for the block-read guard. */
  private async readHead(client: IChainClient): Promise<number> {
    const head = await client.getBlockNumber();
    if (client === this.primary) this.primaryHeadSeen = head;
    else if (client === this.fallback) this.fallbackHeadSeen = head;
    return head;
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

  private recordPrimaryFailure(op: string, err: unknown, servedByFallback: boolean): void {
    this.consecutiveFailures++;
    const message = err instanceof Error ? err.message : String(err);
    this.logger.warn(
      servedByFallback
        ? "Primary RPC call failed; serving from fallback"
        : "Primary RPC call failed; the fallback has not passed its same-chain check, so the error stands",
      { op, consecutiveFailures: this.consecutiveFailures, error: message },
    );
    if (this.consecutiveFailures >= this.failureThreshold && this.mode === "primary") {
      this.requestFailover(`${op}: ${message}`, "error");
    }
  }

  /** Every trip goes through here, and only towards a fallback that passed its same-chain check. */
  private requestFailover(reason: string, kind: "error" | "lag"): void {
    if (this.mode !== "primary") return;
    if (this.fallbackChainCheck !== "verified") {
      this.refuseFailover(reason);
      return;
    }
    if (kind === "lag") this.lagTripsTotal++;
    this.enterFallbackMode(reason);
  }

  private refuseFailover(reason: string): void {
    this.refusedFailovers++;
    this.lastRefusedAt = Date.now();
    this.lastRefusedReason = reason;
    if (this.refusalLoggedUnder === this.fallbackChainCheck) return;
    this.refusalLoggedUnder = this.fallbackChainCheck;
    this.logger.error("RPC FAILOVER REFUSED: the fallback has not passed its same-chain check; staying on the primary", {
      reason,
      fallbackChainCheck: this.fallbackChainCheck,
      fallbackChainId: this.fallbackChainId,
      expectedChainId: this.expectedChainId,
    });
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
    this.stopLagProbing();
    this.startProbing();
    this.notifyModeChange();
  }

  private exitFallbackMode(heads: HeadPair | undefined): void {
    this.mode = "primary";
    this.since = Date.now();
    this.lastRecoveryAt = this.since;
    this.consecutiveFailures = 0;
    this.probeSuccesses = 0;
    this.stopProbing();
    if (this.fallbackErroring) this.startFallbackProbing();
    this.startLagProbing();
    this.logger.info("Primary RPC recovered; traffic switched back from fallback", {
      probes: this.recoveryProbes,
      ...(heads !== undefined
        ? {
            primaryHead: heads.primaryHead,
            fallbackHead: heads.fallbackHead,
            lagBlocks: heads.fallbackHead - heads.primaryHead,
            recoveryMaxHeadLagBlocks: this.recoveryMaxHeadLagBlocks,
          }
        : {}),
    });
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

  // ------------------------------------------------------- same-chain check

  /**
   * The fallback's same-chain check: at most one read in flight, the caller's
   * wait bounded by {@link CHAIN_CHECK_TIMEOUT_MS}. A verdict ("verified" or
   * "mismatch") is final; a failed read leaves "unverified", and the next use
   * reads again. Never throws.
   */
  private async ensureChainChecked(): Promise<FallbackChainCheck> {
    const fallback = this.fallback;
    if (fallback === undefined || this.fallbackChainCheck !== "unverified" || this.stopped) {
      return this.fallbackChainCheck;
    }
    let check = this.chainCheckInFlight;
    if (check === undefined) {
      const started = this.checkFallbackChain(fallback);
      check = started;
      this.chainCheckInFlight = started;
      void started.finally(() => {
        if (this.chainCheckInFlight === started) this.chainCheckInFlight = undefined;
      });
    }
    return withinMs(check, CHAIN_CHECK_TIMEOUT_MS, "unverified");
  }

  /**
   * Read the fallback's eth_chainId (through {@link viaFallback}, so the read
   * counts toward its health) and the expected one (the configured id, else
   * the primary's own answer), and record the verdict. Never throws.
   */
  private async checkFallbackChain(fallback: IChainClient): Promise<FallbackChainCheck> {
    const configured = this.configuredChainId;
    const [expected, actual] = await Promise.allSettled([
      configured !== undefined ? Promise.resolve(configured) : chainIdOf(this.primary),
      this.viaFallback(fallback, chainIdOf),
    ]);
    if (actual.status === "fulfilled") this.fallbackChainId = actual.value;
    if (expected.status === "fulfilled") this.expectedChainId = expected.value;
    if (actual.status === "rejected" || expected.status === "rejected") {
      if (!this.chainCheckFailureLogged) {
        this.chainCheckFailureLogged = true;
        const reason: unknown = actual.status === "rejected" ? actual.reason : (expected as PromiseRejectedResult).reason;
        this.logger.warn("RPC fallback same-chain check could not read a chain id; the fallback serves nothing until it can", {
          endpoint: actual.status === "rejected" ? "fallback" : "primary",
          error: reason instanceof Error ? reason.message : String(reason),
        });
      }
      return "unverified";
    }
    if (actual.value === expected.value) {
      this.fallbackChainCheck = "verified";
      this.logger.info("RPC fallback verified: it serves the expected chain", { chainId: actual.value });
    } else {
      this.fallbackChainCheck = "mismatch";
      this.logger.error(
        "RPC FALLBACK REFUSED: the fallback endpoint serves a different chain; failover stays disabled until RPC_FALLBACK_URL is fixed",
        { fallbackChainId: actual.value, expectedChainId: expected.value },
      );
    }
    return this.fallbackChainCheck;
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

  /** The head comparison is armed only with a fallback to compare against and a bound to compare with. */
  private get lagCheckEnabled(): boolean {
    return this.fallback !== undefined && this.maxHeadLagBlocks > 0;
  }

  private startLagProbing(): void {
    if (this.lagProbeTimer !== undefined || this.stopped || !this.started) return;
    if (this.mode !== "primary" || !this.lagCheckEnabled) return;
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
    const fallback = this.fallback;
    if (fallback === undefined || this.mode !== "primary" || !this.fallbackErroring || this.stopped) {
      this.stopFallbackProbing();
      return;
    }
    if (this.fallbackProbeInFlight) return;
    this.fallbackProbeInFlight = true;
    try {
      await this.viaFallback(fallback, (c) => this.readHead(c));
    } catch {
      // Counted by viaFallback; the mark stays until the provider answers.
    } finally {
      this.fallbackProbeInFlight = false;
    }
  }

  /**
   * Both heads, read concurrently (one eth_blockNumber each, bounded by the
   * endpoints' own request timeouts) so the pair describes one moment. The
   * primary is read directly, so a failed probe read never counts toward the
   * error breaker; the fallback read goes through {@link viaFallback}, so its
   * health is measured like any other call.
   */
  private async sampleHeads(fallback: IChainClient): Promise<HeadSample> {
    const [p, f] = await Promise.allSettled([
      this.readHead(this.primary),
      this.viaFallback(fallback, (c) => this.readHead(c)),
    ]);
    return {
      primaryHead: p.status === "fulfilled" ? p.value : undefined,
      fallbackHead: f.status === "fulfilled" ? f.value : undefined,
      primaryError: p.status === "rejected" ? p.reason : undefined,
    };
  }

  private recordHeads(heads: HeadPair): void {
    this.primaryHead = heads.primaryHead;
    this.fallbackHead = heads.fallbackHead;
    this.lastLagProbeAt = Date.now();
  }

  private beyondTripBound(heads: HeadPair): boolean {
    return heads.fallbackHead - heads.primaryHead > this.maxHeadLagBlocks;
  }

  /**
   * One stale-primary probe, armed only in primary mode. Exposed for tests
   * (drives it without fake timers). While the fallback is marked erroring, or
   * serves another chain, nothing is read: there is nothing to fail over to,
   * and {@link probeFallback} already owns re-probing an erroring one. A probe
   * that could not read both heads is not a sample: it neither extends nor
   * resets the streak, so a rate-limited fallback that drops the odd head read
   * cannot veto a trip that every readable sample agrees on.
   */
  public async probeLag(): Promise<void> {
    const fallback = this.fallback;
    if (fallback === undefined || this.mode !== "primary" || this.stopped || this.maxHeadLagBlocks === 0) {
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
      // Heads from another chain mean nothing. An unverified fallback is still
      // compared with, so a trip its check blocks is counted and alerted on
      // (requestFailover refuses it) rather than silently never wanted.
      if ((await this.ensureChainChecked()) === "mismatch") {
        this.consecutiveLagProbes = 0;
        return;
      }
      const sample = await this.sampleHeads(fallback);
      if (this.mode !== "primary" || this.stopped) return;
      const heads = pairOf(sample);
      if (heads === undefined) return;
      this.recordHeads(heads);
      if (!this.beyondTripBound(heads)) {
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
        required: this.lagTripProbes,
      });
      if (this.consecutiveLagProbes >= this.lagTripProbes) this.tripOnLag(heads);
    } finally {
      this.lagProbeInFlight = false;
    }
  }

  /** The same transition as an error trip; only the reason differs. */
  private tripOnLag(heads: HeadPair): void {
    this.requestFailover(`primary lagging ${heads.fallbackHead - heads.primaryHead} blocks behind fallback`, "lag");
  }

  /** One recovery probe. Exposed for tests (drives it without fake timers). */
  public async probePrimary(): Promise<void> {
    const fallback = this.fallback;
    if (fallback === undefined || this.mode !== "fallback" || this.stopped || this.probeInFlight) return;
    this.probeInFlight = true;
    try {
      if (this.maxHeadLagBlocks === 0) {
        // No lag comparison: the primary answering is enough.
        let primaryHead: number;
        try {
          primaryHead = await this.readHead(this.primary);
        } catch (err) {
          this.failRecoveryProbe(err);
          return;
        }
        if (this.reachedFallbackLogs(primaryHead)) this.countRecoveryProbe(undefined);
        return;
      }

      const sample = await this.sampleHeads(fallback);
      if (this.mode !== "fallback" || this.stopped) return;
      if (sample.primaryHead === undefined) {
        this.failRecoveryProbe(sample.primaryError);
        return;
      }
      if (sample.fallbackHead === undefined) {
        // Nothing to compare against. While the fallback is failing its own
        // traffic a reachable primary beats it; otherwise one failed read
        // proves nothing either way, so the streak neither grows nor resets.
        if (this.fallbackErroring) {
          this.countRecoveryProbe(undefined);
        } else {
          this.logger.debug("Recovery probe inconclusive: the fallback head read failed", {
            successes: this.probeSuccesses,
          });
        }
        return;
      }

      const heads: HeadPair = { primaryHead: sample.primaryHead, fallbackHead: sample.fallbackHead };
      this.recordHeads(heads);
      if (heads.fallbackHead - heads.primaryHead > this.recoveryMaxHeadLagBlocks) {
        this.probeSuccesses = 0;
        this.logger.debug("Primary RPC reachable but not caught up; staying in fallback mode", {
          primaryHead: heads.primaryHead,
          fallbackHead: heads.fallbackHead,
          recoveryMaxHeadLagBlocks: this.recoveryMaxHeadLagBlocks,
        });
        return;
      }
      if (this.reachedFallbackLogs(heads.primaryHead)) this.countRecoveryProbe(heads);
    } finally {
      this.probeInFlight = false;
    }
  }

  /**
   * Whether the primary has reached every log range the fallback handed out;
   * if not, the recovery streak starts over. A caller may still hold logs from
   * such a range (a prefetch) and would process them against the primary once
   * traffic switches back. Not applied while the fallback is failing its own
   * calls: a reachable primary then wins regardless.
   */
  private reachedFallbackLogs(primaryHead: number): boolean {
    const reach = this.fallbackLogsReach;
    if (reach === undefined || primaryHead >= reach) return true;
    this.probeSuccesses = 0;
    this.logger.debug("Primary RPC has not reached the log ranges the fallback handed out; staying in fallback mode", {
      primaryHead,
      fallbackLogsReach: reach,
    });
    return false;
  }

  private countRecoveryProbe(heads: HeadPair | undefined): void {
    this.probeSuccesses++;
    this.logger.debug("Primary RPC probe ok", {
      successes: this.probeSuccesses,
      required: this.recoveryProbes,
    });
    if (this.probeSuccesses >= this.recoveryProbes) {
      this.exitFallbackMode(heads);
    }
  }

  private failRecoveryProbe(err: unknown): void {
    this.probeSuccesses = 0;
    this.logger.debug("Primary RPC probe failed", {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // ------------------------------------------------------------- lifecycle

  /**
   * Boot check, then arm the primary-mode lag probe. Runs the same-chain check
   * and, concurrently, one head comparison, together bounded by
   * {@link BOOT_LAG_CHECK_MS}; a primary already beyond the trip bound trips at
   * once (towards a verified fallback only), so a restart while the node lags
   * begins on the fallback. A failed or late read starts in primary mode as
   * before. Idempotent; a no-op without a fallback.
   */
  public async start(): Promise<void> {
    if (this.started || this.stopped) return;
    this.started = true;
    const fallback = this.fallback;
    if (fallback === undefined) return;

    const bootLag = this.lagCheckEnabled && this.mode === "primary";
    const [check, sample] = await Promise.all([
      this.ensureChainChecked(),
      bootLag ? withinMs<HeadSample | undefined>(this.sampleHeads(fallback), BOOT_LAG_CHECK_MS, undefined) : undefined,
    ]);
    if (this.stopped) return;
    // A fallback on another chain has no comparable head (its refusal is already logged).
    if (bootLag && this.mode === "primary" && check !== "mismatch") {
      const heads = sample === undefined ? undefined : pairOf(sample);
      if (heads === undefined) {
        this.logger.debug("Boot lag check inconclusive; starting on the primary");
      } else {
        this.recordHeads(heads);
        if (this.beyondTripBound(heads)) this.tripOnLag(heads);
      }
    }
    this.startLagProbing();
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
      fallbackChainCheck: this.fallbackChainCheck,
      fallbackChainId: this.fallbackChainId,
      expectedChainId: this.expectedChainId,
      refusedFailovers: this.refusedFailovers,
      lastRefusedAt: this.lastRefusedAt,
      lastRefusedReason: this.lastRefusedReason,
      beyondHeadRefusals: this.beyondHeadRefusals,
    };
  }

  // ------------------------------------------------------- IChainClient ops

  public getBlockNumber(): Promise<number> {
    return this.run("getBlockNumber", (c) => this.readHead(c));
  }

  public async getLogs(filter: LogFilter): Promise<Log[]> {
    const { logs, from } = await this.run("getLogs", async (c) => {
      await this.assertReached(c, filter.toBlock);
      return { logs: await c.getLogs(filter), from: c };
    });
    // Checked outside run(), so a refused answer still counts as the fallback answering.
    if (from === this.fallback) this.admitFallbackLogs(filter.toBlock);
    return logs;
  }

  public getBlockTimestamp(blockNumber: number): Promise<number> {
    return this.run("getBlockTimestamp", async (c) => {
      await this.assertReached(c, blockNumber);
      return c.getBlockTimestamp(blockNumber);
    });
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

  // getSyncStatus and getChainId are deliberately NOT implemented: routed
  // through run(), a fallback-mode (or failed-primary) call would return the
  // hosted provider's eth_syncing / eth_chainId as if it were the node's. The
  // node probe holds the primary HttpChainClient directly.
}

/** Both heads of a sample, or undefined when either read failed: a half pair is not a sample. */
function pairOf(sample: HeadSample): HeadPair | undefined {
  if (sample.primaryHead === undefined || sample.fallbackHead === undefined) return undefined;
  return { primaryHead: sample.primaryHead, fallbackHead: sample.fallbackHead };
}

/** An endpoint's own chain id: its wire read when the client has one, else its network. */
function chainIdOf(client: IChainClient): Promise<number> {
  return client.getChainId ? client.getChainId() : client.getNetwork().then((n) => n.chainId);
}

/** `promise`, or `late` when it has not settled within `ms`; the timer never holds the process open. */
async function withinMs<T>(promise: Promise<T>, ms: number, late: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(late), ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
