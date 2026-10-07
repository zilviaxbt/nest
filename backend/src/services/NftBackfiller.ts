import type { IChainClient, ILifecycle, ILogger } from "../interfaces";
import { BackgroundWork } from "../lifecycle/BackgroundWork";
import type { StoredNft1155Transfer, StoredNftTransfer } from "../types";
import type { IExplorerRepositories } from "../database/repositories/explorer";
import { META_BALANCES_COVERED_FROM } from "../database/repositories/explorer";
import { META_EXPLORER_LAST_BLOCK } from "../indexers/core/CoreIndexer";
import {
  addressFromTopic,
  decode1155Batch,
  decode1155Single,
  decodeUint,
  TRANSFER_BATCH_TOPIC,
  TRANSFER_SINGLE_TOPIC,
  TRANSFER_TOPIC,
} from "../indexers/core/decode";

/**
 * Lowest block the NFT backfill has derived (inclusive). Persisted after every
 * chunk so a restart resumes where it left off instead of rescanning.
 *
 * v2: the walk now also derives ERC-1155 state. Bumping the key (not the old
 * value) forces deployments that completed the 721-only v1 pass to re-walk the
 * whole range once — 721 replays are latest-wins no-ops and 1155 replays are
 * blocked by the insert-reports-new guard, so the re-walk is pure derivation
 * of the missing 1155 history, still zero-RPC.
 */
export const META_NFT_BACKFILL_FLOOR = "explorer:nft_backfill_floor_v2";

export interface NftBackfillerConfig {
  /** Kill switch (EXPLORER_NFT_ENABLED). */
  readonly enabled: boolean;
  /** Blocks scanned per chunk (one indexed logs range read + one batched write). */
  readonly chunkBlocks: number;
  /** Pause between chunks (ms) so the walk never monopolizes the DB writer. */
  readonly pauseMs: number;
  /**
   * Yield while the live explorer indexer is more than this many blocks behind
   * head, so catch-up keeps DB/write priority (the enricher's lag idiom, checked
   * once per chunk). 0 disables the gate.
   */
  readonly maxLagBlocks: number;
  /** How long to sleep while gated (ms). */
  readonly gateSleepMs: number;
}

/**
 * One-shot derivation of ALL historical NFT state from the logs the explorer
 * has ALREADY stored — zero RPC. A 4-topic Transfer log (topic3 = indexed
 * tokenId) is an ERC-721 transfer; TransferSingle/TransferBatch logs are
 * ERC-1155. The CoreIndexer recorded all of them as generic log rows long
 * before the NFT tables existed, so the full history is sitting in the logs
 * table waiting to be replayed.
 *
 * Walks backward from the live watermark to the lowest indexed block in chunks,
 * persisting a floor watermark after each one (resume-safe, modeled on
 * FeeTierBackfiller's lifecycle). ERC-721 ownership writes are latest-wins by
 * (block, logIndex) and ERC-1155 balance deltas apply only to genuinely-new
 * transfer legs, so chunk order, interleaving with the live path, and full
 * re-runs are all safe — the backfill can never regress state the live indexer
 * already advanced, and can never double-count a balance.
 */
export class NftBackfiller implements ILifecycle {
  private readonly logger: ILogger;
  /** Cancellation flag — `stop()` clears it to abandon a pass mid-flight. */
  private running = true;
  private scheduled?: ReturnType<typeof setTimeout>;
  /** The pass, for stop() to wait on. */
  private readonly background = new BackgroundWork();

  constructor(
    private readonly repos: IExplorerRepositories,
    private readonly client: IChainClient,
    private readonly config: NftBackfillerConfig,
    logger: ILogger,
  ) {
    this.logger = logger.child("nft-backfill");
  }

  public async start(): Promise<void> {
    if (!this.config.enabled) return;
    this.running = true;
    this.background.reset();
    // Staggered behind startup so the live indexer establishes its watermark and
    // the other backfillers' first bursts pass. unref'd so shutdown isn't held.
    this.scheduled = setTimeout(
      () =>
        this.background.run(() =>
          this.run().catch((err) => {
            this.background.logFailure(this.logger, "error", "NFT backfill pass failed", {
              error: err instanceof Error ? err.message : String(err),
            });
          }),
        ),
      20_000,
    );
    this.scheduled.unref?.();
  }

  /** Resolves once the chunk in flight has landed with its floor; the walk ends there. */
  public async stop(): Promise<void> {
    this.running = false;
    if (this.scheduled) {
      clearTimeout(this.scheduled);
      this.scheduled = undefined;
    }
    await this.background.settle();
  }

  /** One full backfill pass. Public so tests can drive it directly. */
  public async run(): Promise<void> {
    if (!this.config.enabled) return;

    let bottom = (await this.repos.blocks.minNumber()) ?? 0;
    // The walk derives purely from stored logs, and the ExplorerPruner deletes
    // those below its coverage watermark — blocks under it hold nothing to
    // derive, so chunking through them is pure wasted DB time that ends by
    // stamping a "complete" floor the logs never backed. Blocks are never
    // pruned, so minNumberSince converts the ts watermark to a block bound.
    const coveredFrom = await this.repos.meta.getNumber(META_BALANCES_COVERED_FROM);
    if (coveredFrom !== undefined) {
      const coveredBlock = await this.repos.blocks.minNumberSince(coveredFrom);
      if (coveredBlock !== null && coveredBlock > bottom) {
        this.logger.info("NFT backfill floor bounded by pruned-log coverage", {
          storedBottom: bottom,
          coveredBlock,
        });
        bottom = coveredBlock;
      }
    }
    const floor = await this.repos.meta.getNumber(META_NFT_BACKFILL_FLOOR);
    if (floor !== undefined && floor <= bottom) {
      this.logger.debug("NFT backfill already complete", { floor, bottom });
      return;
    }

    // Continue below a prior floor, else start at the top of what's indexed.
    let top: number;
    if (floor !== undefined) {
      top = floor - 1;
    } else {
      top =
        (await this.repos.meta.getNumber(META_EXPLORER_LAST_BLOCK)) ??
        (await this.repos.blocks.maxNumber()) ??
        -1;
    }
    if (top < bottom) {
      await this.repos.meta.setNumber(META_NFT_BACKFILL_FLOOR, bottom);
      return;
    }

    const chunk = Math.max(1, this.config.chunkBlocks);
    this.logger.info("Deriving NFT ownership from stored logs", {
      from: top,
      to: bottom,
      blocks: top - bottom + 1,
      chunk,
    });

    let derived = 0;
    while (this.running && top >= bottom) {
      // Once per chunk (not per row): yield while live catch-up needs priority.
      if (!(await this.waitWhileLiveLagHigh())) return;

      const from = Math.max(bottom, top - chunk + 1);
      const logs = await this.repos.nft.transferLogsInRange(TRANSFER_TOPIC, from, top);
      const rows: StoredNftTransfer[] = [];
      for (const log of logs) {
        const tFrom = addressFromTopic(log.topic1 ?? undefined);
        const tTo = addressFromTopic(log.topic2 ?? undefined);
        if (!tFrom || !tTo) continue; // malformed topics — skip, never guess
        rows.push({
          txHash: log.txHash,
          logIndex: log.logIndex,
          blockNumber: log.blockNumber,
          ts: log.ts,
          contract: log.address.toLowerCase(),
          tokenId: decodeUint(log.topic3 ?? "0x"),
          from: tFrom,
          to: tTo,
        });
      }
      await this.repos.nft.upsertTransfers(rows);
      derived += rows.length;
      derived += await this.derive1155Chunk(from, top);
      await this.repos.meta.setNumber(META_NFT_BACKFILL_FLOOR, from);
      top = from - 1;
      if (this.config.pauseMs > 0 && top >= bottom) await this.sleep(this.config.pauseMs);
    }

    if (top < bottom) {
      // Balances still negative after the FULL walk are genuinely bad transfer
      // data (a contract moved more than it minted) — unlike the transient
      // mid-walk negatives the backward chunk order produces. They are hidden
      // from every serving path either way; this warn is the diagnostic.
      const negatives = await this.repos.nft.count1155Negative();
      if (negatives > 0) {
        this.logger.warn("ERC-1155 balances negative after full backfill (bad transfer data)", {
          balances: negatives,
        });
      }
      this.logger.info("NFT backfill complete", { bottom, transfersDerived: derived });
    }
  }

  /**
   * Derive ERC-1155 transfer legs + additive balances from the stored
   * TransferSingle/TransferBatch logs in [from, to]. The insert-reports-new
   * guard makes replays safe, and because the deltas are a commutative sum
   * (never clamped at write time), the backward chunk order is harmless: a
   * spend applied before its mint leaves a transient negative that the mint's
   * chunk nets out exactly. Returns how many legs the chunk contributed.
   */
  private async derive1155Chunk(from: number, to: number): Promise<number> {
    const logs = await this.repos.nft.transfer1155LogsInRange(
      TRANSFER_SINGLE_TOPIC,
      TRANSFER_BATCH_TOPIC,
      from,
      to,
    );
    const rows: StoredNft1155Transfer[] = [];
    for (const log of logs) {
      const tFrom = addressFromTopic(log.topic2 ?? undefined);
      const tTo = addressFromTopic(log.topic3 ?? undefined);
      if (!tFrom || !tTo) continue; // malformed topics — skip, never guess
      const isSingle = log.topic0 === TRANSFER_SINGLE_TOPIC;
      const single = isSingle ? decode1155Single(log.data) : null;
      const legs = isSingle ? (single ? [single] : null) : decode1155Batch(log.data);
      if (!legs) continue; // malformed data — skip, never guess
      for (let i = 0; i < legs.length; i++) {
        rows.push({
          txHash: log.txHash,
          logIndex: log.logIndex,
          transferIndex: i,
          blockNumber: log.blockNumber,
          ts: log.ts,
          contract: log.address.toLowerCase(),
          tokenId: legs[i].tokenId,
          from: tFrom,
          to: tTo,
          amount: legs[i].amount,
        });
      }
    }
    const res = await this.repos.nft.upsert1155Transfers(rows);
    if (res.negativeBalances > 0) {
      // Expected mid-walk (see above) — debug, not warn; the completion pass
      // warns about anything still negative once the whole range is derived.
      this.logger.debug("Transient negative ERC-1155 balances during backward walk", {
        chunkFrom: from,
        chunkTo: to,
        balances: res.negativeBalances,
      });
    }
    return res.inserted;
  }

  /**
   * Explorer lag gate (the enricher's idiom): while the live indexer is far
   * behind head, sleep instead of contending for the write path. Returns false
   * when stopped while waiting. Transient head-lookup failures let the pass
   * proceed — this gate is politeness, not correctness.
   */
  private async waitWhileLiveLagHigh(): Promise<boolean> {
    if (this.config.maxLagBlocks <= 0) return this.running;
    for (;;) {
      if (!this.running) return false;
      const indexed = await this.repos.meta.getNumber(META_EXPLORER_LAST_BLOCK);
      if (indexed == null) return this.running;
      let head: number;
      try {
        head = await this.client.getBlockNumber();
      } catch {
        return this.running;
      }
      if (head - indexed <= this.config.maxLagBlocks) return this.running;
      this.logger.debug("NFT backfill yielding to live catch-up", { lag: head - indexed });
      await this.sleep(this.config.gateSleepMs);
    }
  }

  private sleep(ms: number): Promise<void> {
    return this.background.sleep(ms, { unref: true });
  }
}
