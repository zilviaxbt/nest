import type { IChainClient, ILifecycle, ILogger } from "../interfaces";
import type { StoredNftTransfer } from "../types";
import type { IExplorerRepositories } from "../database/repositories/explorer";
import { META_EXPLORER_LAST_BLOCK } from "../indexers/core/CoreIndexer";
import { addressFromTopic, decodeUint, TRANSFER_TOPIC } from "../indexers/core/decode";

/**
 * Lowest block the NFT backfill has derived (inclusive). Persisted after every
 * chunk so a restart resumes where it left off instead of rescanning.
 */
export const META_NFT_BACKFILL_FLOOR = "explorer:nft_backfill_floor";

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
 * One-shot derivation of ALL historical ERC-721 ownership from the logs the
 * explorer has ALREADY stored — zero RPC. A 4-topic Transfer log (topic3 =
 * indexed tokenId) is an NFT transfer; the CoreIndexer recorded these as generic
 * log rows long before nft_transfers existed, so the full history is sitting in
 * the logs table waiting to be replayed.
 *
 * Walks backward from the live watermark to the lowest indexed block in chunks,
 * persisting a floor watermark after each one (resume-safe, modeled on
 * FeeTierBackfiller's lifecycle). Ownership writes are latest-wins by
 * (block, logIndex), so chunk order, interleaving with the live path, and full
 * re-runs are all safe — the backfill can never regress an owner the live
 * indexer already advanced.
 */
export class NftBackfiller implements ILifecycle {
  private readonly logger: ILogger;
  /** Cancellation flag — `stop()` clears it to abandon a pass mid-flight. */
  private running = true;
  private scheduled?: ReturnType<typeof setTimeout>;
  private sleeper?: ReturnType<typeof setTimeout>;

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
    // Staggered behind startup so the live indexer establishes its watermark and
    // the other backfillers' first bursts pass. unref'd so shutdown isn't held.
    this.scheduled = setTimeout(() => void this.run().catch((err) => {
      this.logger.error("NFT backfill pass failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }), 20_000);
    this.scheduled.unref?.();
  }

  public async stop(): Promise<void> {
    this.running = false;
    if (this.scheduled) {
      clearTimeout(this.scheduled);
      this.scheduled = undefined;
    }
    if (this.sleeper) {
      clearTimeout(this.sleeper);
      this.sleeper = undefined;
    }
  }

  /** One full backfill pass. Public so tests can drive it directly. */
  public async run(): Promise<void> {
    if (!this.config.enabled) return;

    const bottom = (await this.repos.blocks.minNumber()) ?? 0;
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
      await this.repos.meta.setNumber(META_NFT_BACKFILL_FLOOR, from);
      top = from - 1;
      if (this.config.pauseMs > 0 && top >= bottom) await this.sleep(this.config.pauseMs);
    }

    if (top < bottom) {
      this.logger.info("NFT backfill complete", { bottom, transfersDerived: derived });
    }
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
    return new Promise((resolve) => {
      this.sleeper = setTimeout(resolve, ms);
      this.sleeper.unref?.();
    });
  }
}
