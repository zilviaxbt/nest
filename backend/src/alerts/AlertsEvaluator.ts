import type {
  IExplorerMeta,
  INativeTransferRepository,
  ITokenTransferRepository,
} from "../database/repositories/explorer";
import type { IAlertsRepositories } from "../database/repositories/PgAlertsRepositories";
import { META_DEX_LAST_BLOCK } from "../indexer/dexLivePriority";
import { META_EXPLORER_LAST_BLOCK } from "../indexers/core";
import { BackgroundWork } from "../lifecycle/BackgroundWork";
import type {
  ILaunchOutcomeRepository,
  ILaunchRepository,
  ILifecycle,
  ILogger,
  IMetaRepository,
  IPairRepository,
  ISwapRepository,
  ITokenListingRepository,
  ITokenRepository,
} from "../interfaces";
import {
  computeDeployerHistory,
  tierMatchesForAlert,
  type DeployerTier,
} from "../services/deployerScore";
import { byLaunchEventFactory, byPoolFactory } from "../launchpads/registry";
import type { AlertRule, AppConfig, Pair, Swap } from "../types";
import type { ChannelDispatcher } from "./channels";
import {
  META_ALERTS_SNAPSHOT_TS,
  SnapshotWatcher,
  type IAlertNftFloorSource,
} from "./SnapshotWatcher";

/**
 * Nest Alerts evaluator (docs/nest-alerts-architecture.md §4–§6, §9).
 *
 * Tails the already-indexed source tables — DEX `swaps` and `launches` plus
 * explorer `token_transfers` / `native_transfers` — behind their LIVE
 * watermarks and matches new rows against user alert rules. Zero RPC on the
 * hot path. The launches stream additionally trails its watermark by
 * {@link LAUNCH_ALERT_LAG_BLOCKS} (see that constant's doc for the metadata
 * race it exists for).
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
/** Launch stream progress — the key the architecture doc reserved (§2). */
export const META_ALERTS_LAUNCHES_BLOCK = "alerts:deploys_block";
/** NFT sale stream progress (2026-08-27; source clock = the normalizer's own watermark). */
export const META_ALERTS_NFT_SALES_BLOCK = "alerts:nft_sales_block";
/** The NftSaleNormalizer's live watermark in explorer meta — sales exist up to here. */
export const META_NFT_SALES_LIVE = "explorer:nft_sales_block";
/** Ops heartbeat (unix seconds) + per-stream lag in blocks (spec §9). */
export const META_ALERTS_HEARTBEAT = "alerts:heartbeat";
export const META_ALERTS_LAG_PREFIX = "alerts:lag_";

// ------------------------------- conditions ---------------------------------

/** v1 condition keys (spec §5). */
export const CONDITION_WALLET_ANY_TX = "WALLET_ANY_TX";
/**
 * Follow-a-trader (competitive mandate 2026-08-23): fires ONLY on DEX swaps
 * where the watched wallet is the effective swapper (recipient||sender —
 * the trader-rollup convention), never on plain transfers. The payload
 * carries the base token + side so the notification can render "bought
 * $X of TOKEN" with a Trade CTA.
 */
export const CONDITION_WALLET_TRADE = "WALLET_TRADE";
export const CONDITION_TOKEN_WHALE_TRADE = "TOKEN_WHALE_TRADE";
export const CONDITION_TOKEN_PRICE_CROSS = "TOKEN_PRICE_CROSS";
/** Launch conditions (§launch-alerts): fired from the `launches` table. */
export const CONDITION_LAUNCH_NAME_MATCH = "LAUNCH_NAME_MATCH";
export const CONDITION_LAUNCH_BY_DEPLOYER = "LAUNCH_BY_DEPLOYER";
/** GLOBAL: one rule watches EVERY launch, matched by the deployer's judged tier. */
export const CONDITION_LAUNCH_BY_TIER = "LAUNCH_BY_DEPLOYER_TIER";
/**
 * NFT event conditions (owner mandate 2026-08-27): fired from the nft_sales
 * stream, targeted at a collection CONTRACT. NFT_SALE_OVER fires on any sale
 * in the collection at or over params.minNative ETH; NFT_TOKEN_SALE fires
 * when the exact params.tokenId sells, at any price. (NFT_FLOOR_LEVEL is the
 * third of the family — a snapshot condition, in SnapshotWatcher.)
 */
export const CONDITION_NFT_SALE_OVER = "NFT_SALE_OVER";
export const CONDITION_NFT_TOKEN_SALE = "NFT_TOKEN_SALE";

/**
 * Ceiling for a LAUNCH_NAME_MATCH pattern. The pattern is a case-insensitive
 * SUBSTRING and nothing else — no regex, no glob — enforced by both validation
 * mirrors (params.ts here, lib/alerts-shared/schemas.ts on the BFF).
 */
export const ALERT_LAUNCH_PATTERN_MAX_LEN = 64;

/**
 * THE METADATA RACE (§launch-alerts, design decision LOCKED): a `launches` row
 * lands in the same flush wave as its token row, but the token's real
 * name/symbol may persist a beat later (RPC metadata reads ride their own
 * path). Evaluating launches at the live DEX watermark would therefore match
 * name rules against placeholder metadata. So the launch stream deliberately
 * LAGS: its window ceiling is (dexLive − LAUNCH_ALERT_LAG_BLOCKS), ~1 minute
 * at 10 blk/s — time for name/symbol to persist. A token still unresolved at
 * evaluation (missing row, or carrying a documented placeholder shape — see
 * {@link resolvedTokenField}) is an HONEST MISS for name rules: they simply do
 * not match it (counted, logged at debug), never matched against a hex
 * placeholder. Deployer rules need no metadata and evaluate regardless.
 */
export const LAUNCH_ALERT_LAG_BLOCKS = 600;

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
   * Hand the pass's fires to the external channels: the dispatcher's one
   * contact lookup per pass happens here. Never throws.
   */
  public async flushDeliveries(): Promise<void> {
    await this.dispatcher.flush();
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

/**
 * The nft_sales rows the NFT event conditions read — a narrow seam so the
 * evaluator depends on a capability, not the whole NFT market repository.
 */
export interface IAlertNftSaleSource {
  salesInBlockRange(
    fromBlock: number,
    toBlock: number,
  ): Promise<
    Array<{
      contract: string;
      tokenId: string;
      priceNative: number | null;
      buyer: string;
      seller: string;
      txHash: string;
      logIndex: number;
      blockNumber: number;
      ts: number;
    }>
  >;
}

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
  /** The pass in flight, for stop() to wait on. */
  private readonly background = new BackgroundWork();

  constructor(
    private readonly alerts: IAlertsRepositories,
    private readonly swaps: ISwapRepository,
    private readonly pairs: IPairRepository,
    /** Launchpad launches — the LAUNCH_* conditions' event source. */
    private readonly launches: ILaunchRepository,
    /** Token metadata for the name-kind launch match (see LAUNCH_ALERT_LAG_BLOCKS). */
    private readonly tokens: ITokenRepository,
    /**
     * Launch outcomes — the deployer's judged record, stamped into launch
     * fires AT FIRE TIME (services/deployerScore.ts). Optional so the
     * evaluator keeps running against a store that predates the table.
     */
    private readonly launchOutcomes: ILaunchOutcomeRepository | undefined,
    /** Screener rollup keyed by TOKEN address — the snapshot conditions' metric source. */
    tokenListings: ITokenListingRepository,
    /** DEX live watermark (`lastProcessedBlock`) — the DEX meta store, read-only here. */
    private readonly dexMeta: IMetaRepository,
    private readonly tokenTransfers: ITokenTransferRepository,
    private readonly nativeTransfers: INativeTransferRepository,
    /**
     * NFT sales — the NFT_SALE_OVER / NFT_TOKEN_SALE event source. Optional so
     * the evaluator keeps running against a store that predates the NFT market
     * tables (and so existing tests stay valid without one).
     */
    private readonly nftSales: (IAlertNftSaleSource & IAlertNftFloorSource) | undefined,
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
    this.snapshot = new SnapshotWatcher(
      alerts,
      tokenListings,
      this.pipeline,
      this.logger,
      this.nftSales,
    );
    this.wnative = config.dex.wrappedNative.toLowerCase();
  }

  public async start(): Promise<void> {
    this.running = true;
    this.stopped = false;
    this.background.reset();
    this.logger.info("started", {
      pollIntervalMs: this.config.alerts.pollIntervalMs,
      snapshotPollMs: this.config.alerts.snapshotPollMs,
      batchBlocks: this.config.alerts.batchBlocks,
      maxRulesPerOwner: this.config.alerts.maxRulesPerOwner,
    });
    this.schedule(START_DELAY_MS);
  }

  /**
   * Resolves once the pass in flight has ended: it halts before its next
   * stream, and what it already fired reaches the external channels.
   */
  public async stop(): Promise<void> {
    this.running = false;
    this.stopped = true;
    if (this.scheduled) {
      clearTimeout(this.scheduled);
      this.scheduled = undefined;
    }
    await this.background.settle();
  }

  /** unref'd so a pending pass never holds a shutdown open. */
  private schedule(delayMs: number): void {
    this.scheduled = setTimeout(() => this.background.run(() => this.pass()), delayMs);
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
      this.background.logFailure(this.logger, "warn", "Alerts pass failed; will retry", {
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
   *
   * Whatever the pass fired — every stream and the snapshot pass — reaches the
   * external channels once, at the end, however the pass ended.
   */
  public async runOnce(): Promise<void> {
    try {
      await this.runPass();
    } finally {
      await this.pipeline.flushDeliveries();
    }
  }

  private async runPass(): Promise<void> {
    if (this.stopped) return;
    // DEX live watermark from the DEX meta store — a repo read, no RPC.
    const dexLive = await this.dexMeta.getNumber(META_DEX_LAST_BLOCK);
    const swapsLag = await this.tryStream("swaps", META_ALERTS_SWAPS_BLOCK, dexLive, (f, t) =>
      this.evaluateSwapWindow(f, t),
    );
    if (this.stopped) return;
    // Launches ride the same source clock as swaps (LaunchIndexer /
    // LaunchSynthesizer commit before the DEX watermark advances) but LAGGED
    // by LAUNCH_ALERT_LAG_BLOCKS so token metadata has time to persist — see
    // the constant's doc for the race this deliberately trades latency against.
    const launchesLag = await this.tryStream(
      "launches",
      META_ALERTS_LAUNCHES_BLOCK,
      dexLive === undefined ? undefined : Math.max(0, dexLive - LAUNCH_ALERT_LAG_BLOCKS),
      (f, t) => this.evaluateLaunchWindow(f, t),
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
    // NFT sales ride the NORMALIZER'S OWN watermark, not the explorer's: sale
    // rows for block N land only once the normalizer has processed N, and the
    // explorer watermark runs ahead of it — clocking this stream off the
    // explorer would pass windows whose sales had not landed yet (forward-only
    // alerting would then miss them forever). No source, no stream.
    const nftSalesLive = this.nftSales
      ? await this.explorerMeta.getNumber(META_NFT_SALES_LIVE)
      : undefined;
    const nftSalesLag = await this.tryStream(
      "nft_sales",
      META_ALERTS_NFT_SALES_BLOCK,
      nftSalesLive,
      (f, t) => this.evaluateNftSalesWindow(f, t),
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
      ["launches", launchesLag],
      ["transfers", transfersLag],
      ["native", nativeLag],
      ["nft_sales", nftSalesLag],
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
    const walletConditionRules = await this.alerts.rules.findEnabledByTargets(
      [...wallets],
      [CONDITION_WALLET_ANY_TX, CONDITION_WALLET_TRADE],
    );
    const walletRules = byTarget(
      walletConditionRules.filter((r) => r.condition === CONDITION_WALLET_ANY_TX),
    );
    const tradeRules = byTarget(
      walletConditionRules.filter((r) => r.condition === CONDITION_WALLET_TRADE),
    );
    const tokenRules = await this.alerts.rules.findEnabledByTargets(
      [...tokens],
      [CONDITION_TOKEN_WHALE_TRADE, CONDITION_TOKEN_PRICE_CROSS],
    );
    const whaleRules = byTarget(tokenRules.filter((r) => r.condition === CONDITION_TOKEN_WHALE_TRADE));
    const crossRules = byTarget(tokenRules.filter((r) => r.condition === CONDITION_TOKEN_PRICE_CROSS));
    if (!walletRules.size && !tradeRules.size && !whaleRules.size && !crossRules.size) return;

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

      // WALLET_TRADE — the effective swapper only (recipient||sender, the
      // trader-rollup convention): following a trader means their trades,
      // not every swap their address brushes against.
      const trader = recipient || sender;
      const followRules = tradeRules.get(trader);
      if (followRules?.length) {
        // Base = the non-WETH side; base leaving the pool = the trader
        // BOUGHT. Payload copies everything the fired row renders (there is
        // no rule join at read time) including the Trade-CTA ingredients.
        let side: "buy" | "sell" | null = null;
        let baseToken: string | null = null;
        let baseSymbol: string | null = null;
        if (pair) {
          const baseIsToken0 = pair.token1.toLowerCase() === this.wnative || pair.token0.toLowerCase() !== this.wnative;
          baseToken = (baseIsToken0 ? pair.token0 : pair.token1).toLowerCase();
          const baseOut = baseIsToken0 ? swap.amount0Out : swap.amount1Out;
          side = baseOut !== "0" ? "buy" : "sell";
          baseSymbol = (await this.tokens.get(baseToken))?.symbol ?? null;
        }
        for (const rule of followRules) {
          await this.pipeline.fire(rule, {
            block: swap.block,
            firedAt: swap.ts,
            txHash: swap.txHash,
            logIndex: swap.logIndex,
            payload: {
              stream: "swaps",
              wallet: trader,
              side,
              pair: swap.pair,
              token: baseToken,
              tokenSymbol: baseSymbol,
              amountUsd: swap.amountUsd,
              priceUsd: swap.priceUsd,
              txHash: swap.txHash,
              block: swap.block,
              ts: swap.ts,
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

  // ----------------------------- launches stream ----------------------------

  /**
   * LAUNCH_NAME_MATCH + LAUNCH_BY_DEPLOYER over one `launches` window
   * (§launch-alerts). The window ceiling already trails the DEX watermark by
   * {@link LAUNCH_ALERT_LAG_BLOCKS}, so token name/symbol have had time to
   * persist; a token STILL unresolved here (see the constant's doc) is an
   * honest miss for name rules and no obstacle for deployer rules.
   *
   * Probes follow §4.8: deployer rules via ONE `target = ANY($1)` probe over
   * the window's distinct deployers; name rules are GLOBAL (target '') via the
   * inverse probe, matched in memory. Launches carry no log_index, so dedup is
   * whole-tx (log_index defaults to 0) — same as native transfers.
   */
  private async evaluateLaunchWindow(fromBlock: number, toBlock: number): Promise<void> {
    const rows = await this.launches.listByBlockRange(fromBlock, toBlock);
    if (!rows.length) return;

    // A synthesized launch can carry deployer "" (tx sender unresolved —
    // LaunchSynthesizer degrades rather than losing the launch). That is a
    // miss for deployer rules, never a probe key.
    const deployers = new Set<string>();
    for (const launch of rows) {
      const deployer = launch.deployer.toLowerCase();
      if (deployer) deployers.add(deployer);
    }
    const deployerRules = byTarget(
      await this.alerts.rules.findEnabledByTargets([...deployers], [CONDITION_LAUNCH_BY_DEPLOYER]),
    );
    const nameRules = await this.alerts.rules.findEnabledGlobal([CONDITION_LAUNCH_NAME_MATCH]);
    const tierRules = await this.alerts.rules.findEnabledGlobal([CONDITION_LAUNCH_BY_TIER]);
    if (!deployerRules.size && !nameRules.length && !tierRules.length) return;

    // One batched metadata read per window: the name-kind match needs
    // name/symbol, and both kinds' payloads carry them for display when known.
    const tokenMap = await this.tokens.getMany(rows.map((l) => l.token.toLowerCase()));

    // The deployer's judged record, stamped into the fire payload AS OF FIRE
    // TIME — an inbox row keeps saying what was known when it fired, even
    // after the record changes. Three batched reads per window, same shared
    // math as the launch cards (computeDeployerHistory). Fail-soft: a probe
    // failure stamps nothing rather than delaying or dropping the fire.
    const nowSec = Math.floor(Date.now() / 1000);
    let summaries = new Map<string, { deployer: string; launches: number; active: number; inactive: number; collapsed: number }>();
    let ownOutcomes = new Map<string, { deployer: string; status: "active" | "inactive" | "collapsed" | "young" }>();
    let populations = new Map<string, { raw: number; judgeable: number }>();
    // Stamp only when the probe actually RAN: computeDeployerHistory over
    // all-empty inputs yields a zeros "first launch" view, which would be a
    // fabricated claim on a store that merely predates the table or a probe
    // that failed. No probe → no stamp, never a guess.
    let probed = false;
    if (this.launchOutcomes && deployers.size > 0) {
      try {
        const list = [...deployers];
        summaries = new Map((await this.launchOutcomes.summaryByDeployers(list)).map((s) => [s.deployer, s]));
        ownOutcomes = await this.launchOutcomes.getMany(rows.map((l) => l.token.toLowerCase()));
        populations = await this.launchOutcomes.historyPopulationByDeployers(list, nowSec);
        probed = true;
      } catch (err) {
        this.logger.debug("Deployer record probe failed — fires go unstamped this window", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    let unresolved = 0;
    for (const launch of rows) {
      const token = launch.token.toLowerCase();
      const meta = tokenMap.get(token);
      const name = resolvedTokenField(meta?.name, namePlaceholders(token));
      const symbol = resolvedTokenField(meta?.symbol, symbolPlaceholders(token));
      // Which pad launched it — pool factory for instant-pool pads, event
      // factory for the NOXA path; null when the factory left the registry.
      const pad = byPoolFactory(launch.factory) ?? byLaunchEventFactory(launch.factory);
      const deployerKey = launch.deployer.toLowerCase();
      const history = probed
        ? computeDeployerHistory({
            summary: summaries.get(deployerKey),
            own: ownOutcomes.get(token),
            population: populations.get(deployerKey),
            deployer: launch.deployer,
            launchTs: launch.ts,
            nowSec,
          })
        : null;
      const basePayload = {
        stream: "launches",
        token,
        ...(name !== null ? { tokenName: name } : {}),
        ...(symbol !== null ? { tokenSymbol: symbol } : {}),
        deployer: deployerKey,
        pool: launch.pool,
        factory: launch.factory,
        padName: pad?.name ?? null,
        txHash: launch.txHash,
        block: launch.block,
        ts: launch.ts,
        // Judged-record stamp, flat fields (absent entirely when unknown —
        // the display side renders nothing rather than a guess).
        ...(history
          ? {
              deployerTier: history.tier,
              deployerJudged: history.launches,
              deployerActive: history.active,
              deployerInactive: history.inactive,
              deployerCollapsed: history.collapsed,
              deployerTotalPrior: history.totalPrior,
              deployerRawPrior: history.rawPrior,
            }
          : {}),
      };

      for (const rule of deployerRules.get(launch.deployer.toLowerCase()) ?? []) {
        await this.pipeline.fire(rule, {
          block: launch.block,
          firedAt: launch.ts,
          txHash: launch.txHash,
          payload: { ...basePayload },
        });
      }

      // Tier rules: one GLOBAL rule covers every launch; the match runs the
      // stricter alert semantics (tierMatchesForAlert — an alert is a pushed
      // claim). `history` is null when the probe did not run, and null
      // matches nothing — an unproven record never pages anyone.
      for (const rule of tierRules) {
        const tiers = Array.isArray((rule.params as { tiers?: unknown }).tiers)
          ? ((rule.params as { tiers: unknown[] }).tiers.filter(
              (t): t is DeployerTier => typeof t === "string",
            ))
          : [];
        const matched = tiers.find((t) => tierMatchesForAlert(history, t));
        if (!matched) continue;
        await this.pipeline.fire(rule, {
          block: launch.block,
          firedAt: launch.ts,
          txHash: launch.txHash,
          payload: { ...basePayload, matchedTier: matched },
        });
      }

      if (!nameRules.length) continue;
      if (name === null && symbol === null) {
        // Unresolved metadata even after the lag: honest miss (see the
        // LAUNCH_ALERT_LAG_BLOCKS doc) — counted below, never guessed at.
        unresolved += 1;
        continue;
      }
      for (const rule of nameRules) {
        const match = launchNameMatch(rule, name, symbol);
        if (!match) continue;
        await this.pipeline.fire(rule, {
          block: launch.block,
          firedAt: launch.ts,
          txHash: launch.txHash,
          payload: {
            ...basePayload,
            pattern: match.pattern,
            matchOn: match.matchOn,
            matchedOn: match.matchedOn,
          },
        });
      }
    }
    if (unresolved > 0) {
      this.logger.debug("Launches skipped for name rules — token metadata unresolved", {
        fromBlock,
        toBlock,
        count: unresolved,
      });
    }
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

  /**
   * NFT_SALE_OVER + NFT_TOKEN_SALE over one nft_sales window. The stream
   * pattern verbatim: rows → distinct collection contracts → ONE batched
   * target probe → match in memory. A sale with a NULL price_native (unpriced
   * currency) can never clear a minNative floor — it is skipped for SALE_OVER
   * but still fires TOKEN_SALE, whose question is "did it sell", not "for how
   * much". Dedup rides (rule, tx, log): a multi-fill row (fill_index > 0 on
   * the same log) fires once per rule, an accepted v1 coarseness.
   */
  private async evaluateNftSalesWindow(fromBlock: number, toBlock: number): Promise<void> {
    if (!this.nftSales) return;
    const rows = await this.nftSales.salesInBlockRange(fromBlock, toBlock);
    if (!rows.length) return;
    const contracts = new Set<string>();
    for (const s of rows) contracts.add(s.contract.toLowerCase());
    const rules = byTarget(
      await this.alerts.rules.findEnabledByTargets(
        [...contracts],
        [CONDITION_NFT_SALE_OVER, CONDITION_NFT_TOKEN_SALE],
      ),
    );
    if (!rules.size) return;

    for (const sale of rows) {
      const contract = sale.contract.toLowerCase();
      for (const rule of rules.get(contract) ?? []) {
        if (rule.condition === CONDITION_NFT_SALE_OVER) {
          const minNative = rule.params.minNative;
          if (typeof minNative !== "number" || !Number.isFinite(minNative) || minNative <= 0) {
            continue; // malformed stored rule: skipped, never guessed at
          }
          if (sale.priceNative === null || sale.priceNative < minNative) continue;
        } else {
          const tokenId = rule.params.tokenId;
          if (typeof tokenId !== "string" || tokenId !== sale.tokenId) continue;
        }
        await this.pipeline.fire(rule, {
          block: sale.blockNumber,
          firedAt: sale.ts,
          txHash: sale.txHash,
          logIndex: sale.logIndex,
          payload: {
            stream: "nft_sales",
            collection: contract,
            tokenId: sale.tokenId,
            priceNative: sale.priceNative,
            buyer: sale.buyer,
            seller: sale.seller,
            ...(rule.condition === CONDITION_NFT_SALE_OVER
              ? { minNative: rule.params.minNative }
              : {}),
            txHash: sale.txHash,
            block: sale.blockNumber,
            ts: sale.ts,
          },
        });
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

/**
 * The placeholder shapes a token row's NAME can carry before real metadata
 * persists: the bare address (AnalyticsService's DTO fallback) and the
 * shortened `0x1234…abcd` form (Contracts' on-chain-read fallback).
 */
function namePlaceholders(address: string): readonly string[] {
  return [address, shortPlaceholder(address)];
}

/** Ditto for SYMBOL: `address.slice(0, 8)` plus the shortened-address form. */
function symbolPlaceholders(address: string): readonly string[] {
  return [address.slice(0, 8), shortPlaceholder(address), address];
}

/** Contracts.shortAddress mirrored — the stored fallback when reads fail. */
function shortPlaceholder(address: string): string {
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

/**
 * A metadata field, or null when it is UNRESOLVED — absent, empty, or one of
 * the given placeholder shapes (compared lowercased; the placeholders are
 * built from the already-lowercase address). Name rules match only against
 * resolved fields.
 */
function resolvedTokenField(
  field: string | undefined,
  placeholders: readonly string[],
): string | null {
  const value = field?.trim();
  if (!value) return null;
  return placeholders.includes(value.toLowerCase()) ? null : value;
}

/**
 * Does `rule`'s pattern hit this launch's resolved name/symbol? SAFETY
 * (non-negotiable): the pattern is a case-insensitive SUBSTRING ONLY — both
 * sides lowercased, `includes()`, no regex, no glob — capped at
 * {@link ALERT_LAUNCH_PATTERN_MAX_LEN}. Params are zod-validated at the edges;
 * a malformed rule is skipped here rather than guessed at (an empty pattern
 * would match every launch).
 */
function launchNameMatch(
  rule: AlertRule,
  name: string | null,
  symbol: string | null,
): { pattern: string; matchOn: "name" | "symbol" | "both"; matchedOn: "name" | "symbol" } | null {
  const raw = rule.params.pattern;
  if (typeof raw !== "string") return null;
  const pattern = raw.trim();
  if (!pattern || pattern.length > ALERT_LAUNCH_PATTERN_MAX_LEN) return null;
  const matchOn =
    rule.params.matchOn === "name" || rule.params.matchOn === "symbol"
      ? rule.params.matchOn
      : "both";
  const needle = pattern.toLowerCase();
  if (matchOn !== "symbol" && name !== null && name.toLowerCase().includes(needle)) {
    return { pattern, matchOn, matchedOn: "name" };
  }
  if (matchOn !== "name" && symbol !== null && symbol.toLowerCase().includes(needle)) {
    return { pattern, matchOn, matchedOn: "symbol" };
  }
  return null;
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
