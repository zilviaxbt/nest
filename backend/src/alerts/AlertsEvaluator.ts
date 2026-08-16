import type {
  IExplorerMeta,
  INativeTransferRepository,
  ITokenTransferRepository,
} from "../database/repositories/explorer";
import type { IAlertsRepositories } from "../database/repositories/PgAlertsRepositories";
import { META_DEX_LAST_BLOCK } from "../indexer/dexLivePriority";
import { META_EXPLORER_LAST_BLOCK } from "../indexers/core";
import type {
  ILifecycle,
  ILogger,
  IMetaRepository,
  IPairRepository,
  ISwapRepository,
  ITokenListingRepository,
} from "../interfaces";
import type { AlertRule, AppConfig, Pair, Swap } from "../types";
import type { ChannelDispatcher } from "./channels";
import { META_ALERTS_SNAPSHOT_TS, SnapshotWatcher } from "./SnapshotWatcher";

/**
 * Nest Alerts evaluator (docs/nest-alerts-architecture.md §4–§6, §9).
 *
 * Tails the already-indexed source tables — DEX `swaps` plus explorer
 * `token_transfers` / `native_transfers` — behind their LIVE watermarks and
 * matches new rows against user alert rules. Zero RPC on the hot path.
 *
 * Correctness core:
 *  - FORWARD-ONLY: each stream's watermark initializes at the source's CURRENT
 *    live watermark on first boot (never a backfill floor) and only ever moves
 *    forward. The window ceiling is the source's meta watermark, NEVER
 *    max(block) from the table — AddressBackfiller writes sparse historical AND
 *    ahead-of-watermark blocks, so table-max lies in both directions (§4.1).
 *  - Rows landed BEHIND the live watermark later (GapReplayer) are missed, not
 *    double-fired — alerting is forward-looking, the inbox is not an audit log.
 *  - CONFIRMATIONS: both source watermarks (`lastProcessedBlock`,
 *    `explorerLastBlock`) already trail head by CONFIRMATIONS, so clamping to
 *    them IS the reorg policy — no second subtraction here (§4.4).
 *  - BATCHED MATCHING: per window, distinct addresses from the rows → ONE
 *    `target = ANY($1)` probe per condition family → match in memory. Never
 *    per-row SQL (§4.8).
 *  - Per-rule floor, cooldown, one-shot, tx dedup and the per-owner fire cap
 *    live in {@link FirePipeline} + the atomic repository `fire()`.
 *
 * SNAPSHOT conditions (TOKEN_PCT_MOVE / TOKEN_VOLUME) are NOT streams — their
 * metrics are rollups in `token_listings`, not events in a block range — so
 * they run in {@link SnapshotWatcher} on their own cadence
 * (ALERTS_SNAPSHOT_POLL_MS), in their own try/catch, and never read or write a
 * stream watermark (§4.5).
 *
 * Watermarks/heartbeat live in the Postgres explorer `meta` (PgExplorerMeta);
 * the DEX live watermark is read from the SQLite MetaRepository (the DEX role's
 * sync store — read-only here, never written). Lifecycle follows the
 * GapReplayer/SwapPruner shape: fast start(), staggered first pass, unref'd
 * timers, `stop()` flips the running flag and clears the timer.
 */

// ------------------------------- meta keys ----------------------------------

/** Alerts progress per stream (Postgres explorer meta — spec §2). */
export const META_ALERTS_SWAPS_BLOCK = "alerts:swaps_block";
export const META_ALERTS_TRANSFERS_BLOCK = "alerts:transfers_block";
export const META_ALERTS_NATIVE_BLOCK = "alerts:native_block";
/** Ops heartbeat (unix seconds) + per-stream lag in blocks (spec §9). */
export const META_ALERTS_HEARTBEAT = "alerts:heartbeat";
export const META_ALERTS_LAG_PREFIX = "alerts:lag_";

// ------------------------------- conditions ---------------------------------

/** v1 condition keys (spec §5). */
export const CONDITION_WALLET_ANY_TX = "WALLET_ANY_TX";
export const CONDITION_TOKEN_WHALE_TRADE = "TOKEN_WHALE_TRADE";
export const CONDITION_TOKEN_PRICE_CROSS = "TOKEN_PRICE_CROSS";

/** Staggered behind startup so the first pass never competes with boot warm-up. */
const START_DELAY_MS = 10_000;

// ------------------------------ fire pipeline -------------------------------

/** One matched event on its way to the inbox. */
export interface FireEvent {
  readonly block: number;
  /** Chain time of the source row (unix seconds) — stamped onto fired_at. */
  readonly firedAt: number;
  /** Present for tx-backed events: enables (rule_id, tx_hash, log_index) dedup. */
  readonly txHash?: string;
  readonly logIndex?: number;
  readonly payload: Record<string, unknown>;
}

/**
 * The gate every matched event passes through before it becomes an inbox row:
 *
 *  1. per-rule floor — never fire on a block before the rule existed (§4.3);
 *  2. per-owner rate cap — at most `ownerFiresPerMin` fires per rolling minute;
 *     overflow is DROPPED but counted, and the count rides the payload of the
 *     next kept row as `rateLimitDropped` (documented, not silent — §4.7);
 *  3. the repository's atomic `fire()` — tx dedup, enabled/cooldown guard,
 *     one-shot self-disable and the inbox insert in ONE transaction;
 *  4. channel dispatch AFTER the insert committed (inbox is channel 0).
 */
export class FirePipeline {
  /** Wall-clock ms of accepted fires per owner (rolling 60s window). */
  private readonly ownerFires = new Map<string, number[]>();
  /** Fires dropped by the cap since the owner's last kept row. */
  private readonly ownerDropped = new Map<string, number>();

  constructor(
    private readonly alerts: IAlertsRepositories,
    private readonly dispatcher: ChannelDispatcher,
    private readonly ownerFiresPerMin: number,
    private readonly logger: ILogger,
  ) {}

  public async fire(rule: AlertRule, event: FireEvent): Promise<boolean> {
    // Per-rule floor (§4.3). Cooldown/one-shot/enabled are NOT pre-checked —
    // the repository fire() is fully self-guarding and atomic.
    if (event.block < rule.createdBlock) return false;

    const owner = rule.owner;
    const now = Date.now();
    const window = (this.ownerFires.get(owner) ?? []).filter((t) => now - t < 60_000);
    this.ownerFires.set(owner, window);
    if (window.length >= this.ownerFiresPerMin) {
      const dropped = (this.ownerDropped.get(owner) ?? 0) + 1;
      this.ownerDropped.set(owner, dropped);
      this.logger.debug("Owner fire cap hit — dropping", { owner, ruleId: rule.id, dropped });
      return false;
    }

    const dropped = this.ownerDropped.get(owner) ?? 0;
    // The rule's display name is COPIED onto the row, not joined at read time:
    // the inbox is served without a rule join, and a spent one-shot rule can be
    // deleted out from under its own history. Absent when the rule has none —
    // the reader must fall back to the address, never to an invented name.
    const payload = {
      ...event.payload,
      ...(rule.label ? { label: rule.label } : {}),
      ...(dropped > 0 ? { rateLimitDropped: dropped } : {}),
    };
    const notification = {
      ruleId: rule.id,
      owner,
      condition: rule.condition,
      firedAt: event.firedAt,
      blockNumber: event.block,
      payload,
    };
    const result = await this.alerts.notifications.fire(
      rule.id,
      notification,
      event.txHash !== undefined ? { txHash: event.txHash, logIndex: event.logIndex } : undefined,
    );
    // duplicate/suppressed: the event is consumed (tx-backed dedup row still
    // committed) — forward-only alerting misses, it never late-double-fires.
    if (!result.fired) return false;

    if (dropped > 0) this.ownerDropped.delete(owner);
    window.push(now);
    await this.dispatcher.dispatch({ ...notification, id: result.notificationId, read: false }, rule);
    return true;
  }

  /**
   * Drop owners whose rolling window has fully expired (bounded memory). The
   * drop counter goes with the window: an owner can only hold a count after
   * hitting the cap (a non-empty window), so once the window expires with no
   * kept row to carry the count, it is forgotten rather than leaked — riding a
   * fire minutes later would misreport when the drops happened anyway.
   */
  public sweep(): void {
    const now = Date.now();
    for (const [owner, times] of this.ownerFires) {
      if (times.every((t) => now - t >= 60_000)) {
        this.ownerFires.delete(owner);
        this.ownerDropped.delete(owner);
      }
    }
  }
}

// -------------------------------- evaluator ---------------------------------

export class AlertsEvaluator implements ILifecycle {
  private readonly logger: ILogger;
  private readonly pipeline: FirePipeline;
  /** Snapshot conditions — own cadence, own failure domain (see class doc). */
  private readonly snapshot: SnapshotWatcher;
  /** Wall-clock ms of the last SUCCESSFUL snapshot pass (0 = never; run now). */
  private lastSnapshotAt = 0;
  /** Pricing base (lowercased) — mirrors SwapIndexer's base-token orientation. */
  private readonly wnative: string;
  private running = false;
  /**
   * True once stop() has been called — checked between streams so a shutdown
   * mid-pass halts before the next stream touches the (possibly closing) pool.
   * Deliberately NOT `!running`: tests drive runOnce() directly without
   * start(), and a never-started evaluator must still evaluate when asked.
   */
  private stopped = false;
  private scheduled?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly alerts: IAlertsRepositories,
    private readonly swaps: ISwapRepository,
    private readonly pairs: IPairRepository,
    /** Screener rollup keyed by TOKEN address — the snapshot conditions' metric source. */
    tokenListings: ITokenListingRepository,
    /** DEX live watermark (`lastProcessedBlock`) — the DEX meta store, read-only here. */
    private readonly dexMeta: IMetaRepository,
    private readonly tokenTransfers: ITokenTransferRepository,
    private readonly nativeTransfers: INativeTransferRepository,
    /** Alerts watermarks + heartbeat/lag, AND the explorer live watermark. */
    private readonly explorerMeta: IExplorerMeta,
    dispatcher: ChannelDispatcher,
    private readonly config: AppConfig,
    logger: ILogger,
  ) {
    this.logger = logger.child("alerts");
    this.pipeline = new FirePipeline(
      alerts,
      dispatcher,
      config.alerts.ownerFiresPerMin,
      this.logger,
    );
    this.snapshot = new SnapshotWatcher(alerts, tokenListings, this.pipeline, this.logger);
    this.wnative = config.dex.wrappedNative.toLowerCase();
  }

  public async start(): Promise<void> {
    this.running = true;
    this.stopped = false;
    this.logger.info("started", {
      pollIntervalMs: this.config.alerts.pollIntervalMs,
      snapshotPollMs: this.config.alerts.snapshotPollMs,
      batchBlocks: this.config.alerts.batchBlocks,
      maxRulesPerOwner: this.config.alerts.maxRulesPerOwner,
    });
    this.schedule(START_DELAY_MS);
  }

  public async stop(): Promise<void> {
    this.running = false;
    this.stopped = true;
    if (this.scheduled) {
      clearTimeout(this.scheduled);
      this.scheduled = undefined;
    }
  }

  /** unref'd so a pending pass never holds a shutdown open. */
  private schedule(delayMs: number): void {
    this.scheduled = setTimeout(() => void this.pass(), delayMs);
    this.scheduled.unref?.();
  }

  /** One scheduled pass; re-arms itself while running. */
  private async pass(): Promise<void> {
    try {
      await this.runOnce();
    } catch (err) {
      // Watermarks advance only after a window fully evaluates, so a failed
      // pass re-evaluates the same window next tick; tx dedup absorbs any
      // partial fires from the failed attempt.
      this.logger.warn("Alerts pass failed; will retry", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    if (this.running) this.schedule(this.config.alerts.pollIntervalMs);
  }

  /**
   * Evaluate one bounded window per stream. Public so tests can drive it
   * directly. Each stream is isolated in its own try/catch: one failing source
   * store must not starve the other streams or the heartbeat — the failed
   * stream's watermark stays put for a clean retry next tick, and tx dedup
   * absorbs any partial fires. A stop() landing mid-pass halts before the next
   * stream (and before the meta writes) touches the closing pool.
   */
  public async runOnce(): Promise<void> {
    if (this.stopped) return;
    // DEX live watermark from the DEX meta store — a repo read, no RPC.
    const dexLive = await this.dexMeta.getNumber(META_DEX_LAST_BLOCK);
    const swapsLag = await this.tryStream("swaps", META_ALERTS_SWAPS_BLOCK, dexLive, (f, t) =>
      this.evaluateSwapWindow(f, t),
    );
    if (this.stopped) return;
    const explorerLive = await this.explorerMeta.getNumber(META_EXPLORER_LAST_BLOCK);
    const transfersLag = await this.tryStream(
      "transfers",
      META_ALERTS_TRANSFERS_BLOCK,
      explorerLive,
      (f, t) => this.evaluateTokenTransferWindow(f, t),
    );
    if (this.stopped) return;
    const nativeLag = await this.tryStream(
      "native",
      META_ALERTS_NATIVE_BLOCK,
      explorerLive,
      (f, t) => this.evaluateNativeTransferWindow(f, t),
    );
    if (this.stopped) return;

    // Snapshot conditions, on their own cadence and in their own failure
    // domain — deliberately AFTER the streams so their watermarks are already
    // committed: a token_listings outage can never hold a stream back.
    await this.trySnapshot(dexLive ?? 0);
    if (this.stopped) return;

    // Ops surface (spec §9): heartbeat + per-stream lag for the War Room. A
    // failed stream's lag is unknown (undefined) — its stale meta value stands
    // rather than writing a guess.
    const nowSec = Math.floor(Date.now() / 1000);
    await this.explorerMeta.setNumber(META_ALERTS_HEARTBEAT, nowSec);
    const lags: Array<[string, number | undefined]> = [
      ["swaps", swapsLag],
      ["transfers", transfersLag],
      ["native", nativeLag],
    ];
    for (const [stream, lag] of lags) {
      if (lag !== undefined) {
        await this.explorerMeta.setNumber(`${META_ALERTS_LAG_PREFIX}${stream}`, lag);
      }
    }

    this.pipeline.sweep();
  }

  /**
   * Run the snapshot pass if its own interval has elapsed. `token_listings` is
   * rebuilt every TOKEN_LISTING_REFRESH_MS (~30s), so re-reading it at the
   * block-stream cadence would be load for identical numbers —
   * ALERTS_SNAPSHOT_POLL_MS paces it separately.
   *
   * `lastSnapshotAt` advances only on SUCCESS, so a failed pass retries on the
   * next tick instead of waiting out a whole interval. The catch is what keeps
   * the streams intact: they have already advanced by the time this runs, and
   * nothing in here touches their watermarks.
   */
  private async trySnapshot(headBlock: number): Promise<void> {
    const now = Date.now();
    if (now - this.lastSnapshotAt < this.config.alerts.snapshotPollMs) return;
    try {
      await this.snapshot.runOnce(headBlock);
      this.lastSnapshotAt = now;
      await this.explorerMeta.setNumber(META_ALERTS_SNAPSHOT_TS, Math.floor(now / 1000));
    } catch (err) {
      this.logger.warn("Alerts snapshot pass failed; will retry", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * {@link processStream} with the failure contained to the stream. Returns the
   * blocks-behind lag, or undefined when the stream failed this pass (its
   * watermark untouched — the same window re-evaluates next tick).
   */
  private async tryStream(
    stream: string,
    metaKey: string,
    sourceWatermark: number | undefined,
    evaluate: (fromBlock: number, toBlock: number) => Promise<void>,
  ): Promise<number | undefined> {
    try {
      return await this.processStream(stream, metaKey, sourceWatermark, evaluate);
    } catch (err) {
      this.logger.warn("Alerts stream failed; will retry", {
        stream,
        error: err instanceof Error ? err.message : String(err),
      });
      return undefined;
    }
  }

  /**
   * Advance one stream by at most `batchBlocks`, clamped to the SOURCE's live
   * meta watermark (never table-max — §4.1). Returns blocks still behind the
   * source. The alerts watermark moves only AFTER the window fully evaluated.
   */
  private async processStream(
    stream: string,
    metaKey: string,
    sourceWatermark: number | undefined,
    evaluate: (fromBlock: number, toBlock: number) => Promise<void>,
  ): Promise<number> {
    // Source indexer has never run — nothing to tail (and nothing to miss).
    if (sourceWatermark === undefined) return 0;

    const watermark = await this.explorerMeta.getNumber(metaKey);
    if (watermark === undefined) {
      // First boot: forward-only. Arm at the source's CURRENT watermark —
      // never a backfill floor, never table-max.
      await this.explorerMeta.setNumber(metaKey, sourceWatermark);
      this.logger.info("Stream watermark initialized at source head", {
        stream,
        block: sourceWatermark,
      });
      return 0;
    }
    if (sourceWatermark < watermark) {
      // The source store was wiped/re-pointed and restarted below us. Re-anchor
      // at its current watermark instead of stalling forever; the skipped-back
      // range is missed, matching the forward-only contract.
      await this.explorerMeta.setNumber(metaKey, sourceWatermark);
      this.logger.warn("Source watermark behind alerts watermark — re-anchored", {
        stream,
        alertsBlock: watermark,
        sourceBlock: sourceWatermark,
      });
      return 0;
    }

    const toBlock = Math.min(watermark + this.config.alerts.batchBlocks, sourceWatermark);
    if (toBlock <= watermark) return 0;
    await evaluate(watermark + 1, toBlock);
    await this.explorerMeta.setNumber(metaKey, toBlock);
    return sourceWatermark - toBlock;
  }

  // ------------------------------ swaps stream ------------------------------

  /** WALLET_ANY_TX + TOKEN_WHALE_TRADE + TOKEN_PRICE_CROSS over one swap window. */
  private async evaluateSwapWindow(fromBlock: number, toBlock: number): Promise<void> {
    const rows = await this.swaps.listByBlockRange(fromBlock, toBlock);
    if (!rows.length) return;

    // Distinct addresses for the batched rule probes (§4.8).
    const wallets = new Set<string>();
    const pairAddrs = new Set<string>();
    for (const swap of rows) {
      wallets.add(swap.sender.toLowerCase());
      wallets.add(swap.recipient.toLowerCase());
      pairAddrs.add(swap.pair.toLowerCase());
    }
    const pairMap = await this.pairs.getMany([...pairAddrs]);
    const tokens = new Set<string>();
    for (const pair of pairMap.values()) {
      tokens.add(pair.token0.toLowerCase());
      tokens.add(pair.token1.toLowerCase());
    }

    // ONE ANY probe per condition family, matched in memory below.
    const walletRules = byTarget(
      await this.alerts.rules.findEnabledByTargets([...wallets], [CONDITION_WALLET_ANY_TX]),
    );
    const tokenRules = await this.alerts.rules.findEnabledByTargets(
      [...tokens],
      [CONDITION_TOKEN_WHALE_TRADE, CONDITION_TOKEN_PRICE_CROSS],
    );
    const whaleRules = byTarget(tokenRules.filter((r) => r.condition === CONDITION_TOKEN_WHALE_TRADE));
    const crossRules = byTarget(tokenRules.filter((r) => r.condition === CONDITION_TOKEN_PRICE_CROSS));
    if (!walletRules.size && !whaleRules.size && !crossRules.size) return;

    // Event conditions — rows arrive in chain order (block ASC, log_index ASC).
    for (const swap of rows) {
      const sender = swap.sender.toLowerCase();
      const recipient = swap.recipient.toLowerCase();
      const pair = pairMap.get(swap.pair.toLowerCase());

      for (const wallet of sender === recipient ? [sender] : [sender, recipient]) {
        for (const rule of walletRules.get(wallet) ?? []) {
          await this.pipeline.fire(rule, {
            block: swap.block,
            firedAt: swap.ts,
            txHash: swap.txHash,
            logIndex: swap.logIndex,
            payload: {
              stream: "swaps",
              wallet,
              direction: wallet === sender ? "sender" : "recipient",
              pair: swap.pair,
              txHash: swap.txHash,
              block: swap.block,
              ts: swap.ts,
              amountUsd: swap.amountUsd,
              priceUsd: swap.priceUsd,
            },
          });
        }
      }

      if (!pair || !whaleRules.size) continue;
      const sides: Array<{ token: string; isToken0: boolean }> = [
        { token: pair.token0.toLowerCase(), isToken0: true },
        { token: pair.token1.toLowerCase(), isToken0: false },
      ];
      for (const { token, isToken0 } of sides) {
        const rules = whaleRules.get(token);
        if (!rules) continue;
        // Side is relative to the WATCHED token: it leaving the pool is a buy.
        const out = isToken0 ? swap.amount0Out : swap.amount1Out;
        const side = out !== "0" ? "buy" : "sell";
        for (const rule of rules) {
          const minUsd = Number(rule.params.minUsd);
          // Params are zod-validated at the edges; a malformed rule is skipped
          // here rather than guessed at (a 0-threshold would fire on everything).
          if (!Number.isFinite(minUsd)) continue;
          const wantSide = rule.params.side === "buy" || rule.params.side === "sell"
            ? rule.params.side
            : "both";
          if (swap.amountUsd == null || swap.amountUsd < minUsd) continue;
          if (wantSide !== "both" && wantSide !== side) continue;
          await this.pipeline.fire(rule, {
            block: swap.block,
            firedAt: swap.ts,
            txHash: swap.txHash,
            logIndex: swap.logIndex,
            payload: {
              stream: "swaps",
              token,
              pair: swap.pair,
              side,
              amountUsd: swap.amountUsd,
              priceUsd: swap.priceUsd,
              txHash: swap.txHash,
              block: swap.block,
              ts: swap.ts,
            },
          });
        }
      }
    }

    // Transition condition — needs per-rule crossing state, so it runs as a
    // per-rule ordered walk rather than inside the row loop.
    await this.evaluatePriceCrossings(rows, pairMap, crossRules);
  }

  /**
   * TOKEN_PRICE_CROSS (§4.5): crossings are TRANSITIONS of price_usd against
   * params.threshold, evaluated ON THE SWAP STREAM. A swap prices the pair's
   * BASE token (token0 unless token0 is the wrapped native — mirrors
   * SwapIndexer.baseIsToken0), so only base-token swaps feed a rule. Stored
   * `last_side` is compared to the current side; fire on change only; a missing
   * row means unarmed — the first observation arms silently and never fires;
   * NULL price_usd keeps prior state.
   */
  private async evaluatePriceCrossings(
    rows: Swap[],
    pairMap: Map<string, Pair>,
    crossRules: Map<string, AlertRule[]>,
  ): Promise<void> {
    if (!crossRules.size) return;
    const nowSec = Math.floor(Date.now() / 1000);

    for (const [token, rules] of crossRules) {
      // The rule's price series: swaps on pairs whose base token is the target.
      const priced = rows.filter((swap) => {
        if (swap.priceUsd == null) return false;
        const pair = pairMap.get(swap.pair.toLowerCase());
        return pair !== undefined && this.baseTokenOf(pair) === token;
      });
      if (!priced.length) continue;

      for (const rule of rules) {
        const threshold = Number(rule.params.threshold);
        if (!Number.isFinite(threshold)) continue; // malformed params — skip, don't guess
        const direction = rule.params.direction === "above" || rule.params.direction === "below"
          ? rule.params.direction
          : "both";

        const state = await this.alerts.ruleState.get(rule.id);
        let lastSide = state?.lastSide ?? null;
        let lastValue = state?.lastValue ?? null;
        let dirty = false;

        for (const swap of priced) {
          // Per-rule floor also gates ARMING: the rule's state history starts
          // at its creation block.
          if (swap.block < rule.createdBlock) continue;
          const price = swap.priceUsd as number;
          const side = price >= threshold ? "above" : "below";
          if (lastSide === null) {
            // First observation arms silently, never fires.
            lastSide = side;
            lastValue = price;
            dirty = true;
            continue;
          }
          if (side !== lastSide) {
            lastSide = side;
            lastValue = price;
            dirty = true;
            if (direction === "both" || direction === side) {
              await this.pipeline.fire(rule, {
                block: swap.block,
                firedAt: swap.ts,
                txHash: swap.txHash,
                logIndex: swap.logIndex,
                payload: {
                  stream: "swaps",
                  token,
                  pair: swap.pair,
                  crossedTo: side,
                  threshold,
                  priceUsd: price,
                  txHash: swap.txHash,
                  block: swap.block,
                  ts: swap.ts,
                },
              });
            }
          } else if (lastValue !== price) {
            lastValue = price;
            dirty = true;
          }
        }

        if (dirty) {
          await this.alerts.ruleState.upsert({
            ruleId: rule.id,
            lastValue,
            lastSide,
            aux: state?.aux ?? null,
            updatedAt: nowSec,
          });
        }
      }
    }
  }

  /** The token a swap's price/priceUsd refers to — SwapIndexer.baseIsToken0 mirrored. */
  private baseTokenOf(pair: Pair): string {
    const t0 = pair.token0.toLowerCase();
    return t0 === this.wnative ? pair.token1.toLowerCase() : t0;
  }

  // --------------------------- explorer streams -----------------------------

  /** WALLET_ANY_TX over one token_transfers window. */
  private async evaluateTokenTransferWindow(fromBlock: number, toBlock: number): Promise<void> {
    const rows = await this.tokenTransfers.byBlockRange(fromBlock, toBlock);
    if (!rows.length) return;
    const wallets = new Set<string>();
    for (const t of rows) {
      wallets.add(t.from.toLowerCase());
      wallets.add(t.to.toLowerCase());
    }
    const rules = byTarget(
      await this.alerts.rules.findEnabledByTargets([...wallets], [CONDITION_WALLET_ANY_TX]),
    );
    if (!rules.size) return;

    for (const transfer of rows) {
      const from = transfer.from.toLowerCase();
      const to = transfer.to.toLowerCase();
      for (const wallet of from === to ? [from] : [from, to]) {
        for (const rule of rules.get(wallet) ?? []) {
          await this.pipeline.fire(rule, {
            block: transfer.blockNumber,
            firedAt: transfer.ts,
            txHash: transfer.txHash,
            logIndex: transfer.logIndex,
            payload: {
              stream: "token_transfers",
              wallet,
              direction: wallet === from ? "out" : "in",
              token: transfer.token,
              from: transfer.from,
              to: transfer.to,
              amount: transfer.amount,
              symbol: transfer.symbol,
              decimals: transfer.decimals,
              txHash: transfer.txHash,
              block: transfer.blockNumber,
              ts: transfer.ts,
            },
          });
        }
      }
    }
  }

  /** WALLET_ANY_TX over one native_transfers window. */
  private async evaluateNativeTransferWindow(fromBlock: number, toBlock: number): Promise<void> {
    const rows = await this.nativeTransfers.byBlockRange(fromBlock, toBlock);
    if (!rows.length) return;
    const wallets = new Set<string>();
    for (const t of rows) {
      wallets.add(t.from.toLowerCase());
      wallets.add(t.to.toLowerCase());
    }
    const rules = byTarget(
      await this.alerts.rules.findEnabledByTargets([...wallets], [CONDITION_WALLET_ANY_TX]),
    );
    if (!rules.size) return;

    for (const transfer of rows) {
      const from = transfer.from.toLowerCase();
      const to = transfer.to.toLowerCase();
      for (const wallet of from === to ? [from] : [from, to]) {
        for (const rule of rules.get(wallet) ?? []) {
          await this.pipeline.fire(rule, {
            block: transfer.blockNumber,
            firedAt: transfer.ts,
            // native_transfers rows are keyed by tx_hash alone; log_index 0 is
            // the dedup default for the whole-tx event.
            txHash: transfer.txHash,
            payload: {
              stream: "native_transfers",
              wallet,
              direction: wallet === from ? "out" : "in",
              from: transfer.from,
              to: transfer.to,
              value: transfer.value,
              txHash: transfer.txHash,
              block: transfer.blockNumber,
              ts: transfer.ts,
            },
          });
        }
      }
    }
  }
}

/** Index rules by their (already lowercased) target for in-memory matching. */
function byTarget(rules: AlertRule[]): Map<string, AlertRule[]> {
  const out = new Map<string, AlertRule[]>();
  for (const rule of rules) {
    const list = out.get(rule.target);
    if (list) list.push(rule);
    else out.set(rule.target, [rule]);
  }
  return out;
}
