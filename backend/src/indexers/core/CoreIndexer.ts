import { META_REL_BLOCK, withRelationshipCoverage } from "./relationshipCoverage";
import type {
  IChainClient,
  ILifecycle,
  ILogger,
  ITokenRepository,
} from "../../interfaces";
import type {
  AddressRelationship,
  Log,
  RpcBlock,
  RpcReceipt,
  RpcReceiptLog,
  StoredBlock,
  Token,
  StoredContractCreation,
  StoredLog,
  StoredNativeTransfer,
  StoredNft1155Transfer,
  StoredNftTransfer,
  StoredTokenTransfer,
  StoredTransaction,
} from "../../types";
import { getCreateAddress } from "ethers";
import { BackgroundWork } from "../../lifecycle/BackgroundWork";
import { mapWithConcurrency } from "../../utils/concurrency";
import type {
  BalanceDelta,
  ExplorerHistoryTable,
  IExplorerRepositories,
  PartitionGateError,
} from "../../database/repositories/explorer";
import {
  BalanceDeltaAccumulator,
  isPartitionGateError,
  MissingPartitionError,
} from "../../database/repositories/explorer";
import { EXPLORER_PARTITION_MISS_KEY } from "../../monitoring/metaRecords";
import { ensureDeltaFloor, readDeltaFloor } from "./deltaFloor";
import { aggregateTransferRows, aggregateTxRows, RelationshipDeltaAccumulator } from "./relationshipDeltas";
import {
  addressFromTopic,
  APPROVAL_TOPIC,
  bytecodeHash,
  DEAD_ADDRESS,
  decode1155Batch,
  decode1155Single,
  decodeUint,
  detectMinimalProxy,
  KNOWN_SELECTORS,
  TRANSFER_BATCH_TOPIC,
  TRANSFER_SINGLE_TOPIC,
  TRANSFER_TOPIC,
  ZERO_ADDRESS,
} from "./decode";

export const META_EXPLORER_LAST_BLOCK = "explorerLastBlock";
/** Lowest block the one-shot history backfill has reached (inclusive). */
export const META_EXPLORER_BACKFILL_FLOOR = "explorerBackfillFloor";
/**
 * Cumulative OUTCOME counter: live-window blocks actually committed to the DB,
 * flushed inside the same transaction as the rows themselves. This is the
 * signal the 2026-08-12 incident was missing — the watermark rode head−5000
 * all day (fast-forward jump-loop) while zero rows landed, and every health
 * surface watched watermark-vs-head. The dashboard process (a different OS
 * process in the role split) reads this key the same way it reads the
 * rpc:usage:/rpc:failover: per-role reports, and alerts when the counter sits
 * frozen while there is work to do. Payload: {@link ExplorerIngestCounter}.
 */
export const META_EXPLORER_INGEST_BLOCKS = "explorer:ingest:blocks_flushed";

/** JSON payload stored under {@link META_EXPLORER_INGEST_BLOCKS}. */
export interface ExplorerIngestCounter {
  /** Cumulative live blocks committed (baseline persisted across restarts). */
  total: number;
  /** When this record was written (unix ms). */
  updatedAt: number;
}

/** Decoder version stamped onto stored logs — bump on decode-logic changes. */
export const EXPLORER_DECODER_VERSION = 1;

export interface CoreIndexerConfig {
  readonly chainId: number;
  readonly confirmations: number;
  readonly pollIntervalMs: number;
  /** Blocks processed per tick (full block + receipts is RPC-heavy → keep small). */
  readonly maxBlocksPerTick: number;
  /** How far back to start on a cold start. */
  readonly backfillBlocks: number;
  /**
   * Bounded one-shot history depth (blocks behind head). 0 disables. Walks
   * backward from the lowest already-indexed block down to `head - N`, then stops.
   */
  readonly historyBackfillBlocks: number;
  /** Max concurrent receipt fetches per block (per-tx fallback path). */
  readonly receiptConcurrency: number;
  /** How many blocks to fetch/decode in parallel within a tick. */
  readonly blockConcurrency: number;
  /**
   * If the indexer falls more than this many blocks behind the head, fast-forward
   * the watermark to `head - backfillBlocks` so live data stays fresh (creates a
   * permanent history gap). 0 disables the safety valve.
   */
  readonly maxLagBlocks: number;
  /** Whether to resolve bytecode hash / proxy status for new contracts. */
  readonly resolveBytecode: boolean;
  /**
   * Emit nft_transfers + nft_tokens ownership rows for 4-topic (ERC-721)
   * Transfer logs, and nft_1155_transfers + additive nft_1155_balances for
   * TransferSingle/TransferBatch logs. Kill switch (EXPLORER_NFT_ENABLED); the
   * raw log rows are stored either way.
   */
  readonly nftEnabled?: boolean;
  /**
   * Fetch real per-block receipts on the window ingest paths (live + history)
   * instead of synthesizing them from range logs, so status/gasUsed/fee land at
   * ingest time. Off (default) is the hosted-RPC mode: per-block receipts are so
   * heavy there that they capped ingestion at ~5 blk/s. A block whose receipts
   * fail falls back to synthesized rows — RPC degradation must never stall
   * ingestion — and the receipt enricher backfills them later.
   */
  readonly liveReceipts?: boolean;
  /**
   * Optional hook after a history-backfill window is persisted (e.g. relationship
   * aggregation). Kept as a callback to avoid a circular import with
   * RelationshipAggregator.
   */
  readonly onHistoryRangePersisted?: (from: number, to: number) => Promise<void>;
  /**
   * Nest Maps edges are being built (a RelationshipAggregator is wired). Rows
   * of a new block that are past retention are not stored, so nothing would
   * ever aggregate them; with this on, persistWindow applies their edges
   * itself, in the transaction that inserts the block (Explorer Plan A PR-2).
   */
  readonly relationshipEdges?: boolean;
  /**
   * A window rolled back on a partition gate error (Explorer Plan A,
   * amendment A8): MissingPartitionError (no leaf holds a row's block) or
   * LegacyRangeViolation (a row reached a still-plain table past its cutover
   * CHECK). The partition manager's hook: create ahead, or drop the stale
   * CHECK, at once. Called for every such failure on every path (live tail,
   * history walk, heals, single-block ingests).
   */
  readonly onPartitionError?: (err: PartitionGateError) => void;
}

/** CoreIndexer stamps explorer:partition_miss_at at most this often while windows keep missing. */
const PARTITION_MISS_STAMP_MS = 10_000;

/**
 * Rows not stored because they were past retention, and the Nest Maps edge
 * deltas applied for them inline, over some span of committed windows.
 */
export interface RetentionWriteTally {
  transactions: number;
  logs: number;
  tokenTransfers: number;
  nativeTransfers: number;
  /** address_relationships deltas applied in window transactions for unstored rows. */
  inlineEdges: number;
}

function emptyTally(): RetentionWriteTally {
  return { transactions: 0, logs: 0, tokenTransfers: 0, nativeTransfers: 0, inlineEdges: 0 };
}

/** Cadence of the info line reporting rows past retention (design §7). */
const RETENTION_REPORT_MS = 60_000;

/** How many unresolved contracts the background enricher processes per pass. */
const CONTRACT_ENRICH_BATCH = 50;

/**
 * Split ascending block numbers into inclusive [from, to] runs of consecutive
 * integers. Relationship aggregation takes ranges, and its range queries are
 * BETWEEN scans — aggregating a sparse list as one span would sweep up (and
 * double-count) every already-aggregated block sitting in the holes.
 */
export function contiguousRuns(sorted: readonly number[]): Array<[number, number]> {
  const runs: Array<[number, number]> = [];
  for (const n of sorted) {
    const last = runs[runs.length - 1];
    if (last && n === last[1] + 1) last[1] = n;
    else if (!last || n > last[1]) runs.push([n, n]);
  }
  return runs;
}

/** Capacity of the per-process token-metadata LRU on the decode path. */
const TOKEN_META_CACHE_MAX = 5000;

/** Result of decoding one block into normalized records (exposed for tests). */
export interface DecodedBlock {
  block: StoredBlock;
  transactions: StoredTransaction[];
  logs: StoredLog[];
  tokenTransfers: StoredTokenTransfer[];
  nftTransfers: StoredNftTransfer[];
  nft1155Transfers: StoredNft1155Transfer[];
  nativeTransfers: StoredNativeTransfer[];
  contractCreations: StoredContractCreation[];
}

/** RPC+decode result ready for DB commit (enables fetch/persist pipelining). */
interface PreparedWindow {
  from: number;
  to: number;
  decoded: DecodedBlock[];
  advanceLiveWatermark: boolean;
  /**
   * {@link CoreIndexer.liveGeneration} at prepare time. A fast-forward jump
   * bumps the generation, so a window that was in flight across a jump is
   * recognizably stale: its DATA still commits (idempotent, deduped) but it
   * must not write the watermark (2026-08-12 stale-watermark race: in-flight
   * windows wrote their old end block back over the jumped watermark, and each
   * re-jump shed another ~30k-block skip).
   */
  generation: number;
  fetchMs: number;
  logsMs: number;
}

/**
 * The explorer's normalized-data ingestion engine.
 *
 * Unlike {@link LogPoller} (which fetches only tracked DEX logs), the CoreIndexer
 * ingests FULL blocks: transactions, all logs, ERC-20 transfers, native transfers
 * and contract creations — the shared foundation for Explorer + Maps.
 *
 * Throughput note: Robinhood Chain produces ~10 blocks/s and its RPC rate-limits
 * by request weight. Per-block `eth_getBlockReceipts` is by far the heaviest call
 * (huge payload) and caps clean ingestion at ~5 blk/s — below chain head. The
 * live {@link tick} loop therefore fetches cheap full block bodies per block plus
 * ONE range `eth_getLogs` per window (covering all logs at a fraction of the
 * cost), and derives contract-creation addresses locally. This sustains >10 blk/s
 * so the explorer keeps pace with the head. Per-tx status/gas (receipt-only
 * fields) are left null on the live path; the full-fidelity {@link ingestBlock}
 * path still uses receipts for one-off/backfill ingestion. On a self-hosted
 * archive node receipts stop being the bottleneck, so `liveReceipts`
 * (EXPLORER_LIVE_RECEIPTS) switches the window paths to real per-block receipts
 * with a per-block synthesized fallback.
 *
 * A separate {@link historyBackfillLoop} walks *backward* from the lowest already-
 * indexed block down to `head - historyBackfillBlocks`, then stops (one-shot,
 * floor persisted). The live forward loop is never stalled by this pass.
 *
 * Every write is idempotent (upsert / INSERT OR IGNORE), so re-processing a block
 * after a restart or a shallow reorg is safe. It is gated behind
 * EXPLORER_CORE_INDEXER_ENABLED.
 */
export class CoreIndexer implements ILifecycle {
  private readonly logger: ILogger;
  private running = false;
  /** The three loops and the relationship hooks they fire, for stop() to wait on. */
  private readonly background = new BackgroundWork();
  /**
   * Per-process LRU of token metadata (lowercase address → Token) fronting the
   * per-window `tokens.getMany` batch on the decode path, so hot tokens skip
   * the DB entirely across windows. Only DB hits are cached — the decode
   * fields (symbol/name/decimals) are written once at token discovery and
   * never change afterwards. A DB miss is deliberately NOT cached: metadata is
   * resolved out-of-band (TokenMetadataService), so an unknown token must be
   * re-checked next window — and that re-check rides the window's single
   * batched call, costing no extra round trip.
   */
  private readonly tokenMetaCache = new Map<string, Token>();
  /**
   * Bumped by planLiveWindow's fast-forward jump. Windows prepared under an
   * older generation are stale (see {@link PreparedWindow.generation}) and are
   * barred from advancing the watermark in {@link commitWindow}.
   */
  private liveGeneration = 0;
  /**
   * The live loop's pipelined next-window fetch. An instance field (not a loop
   * local) so the jump path can invalidate it directly: a prefetch created
   * below a jump would otherwise be committed after the jump and chain further
   * stale windows from its end block.
   */
  private livePrefetch: Promise<PreparedWindow | null> | null = null;
  /**
   * In-process cumulative outcome counter behind
   * {@link META_EXPLORER_INGEST_BLOCKS}: persisted-baseline + this session's
   * committed live blocks. Only updated after the commit transaction lands, so
   * the counter can never claim rows that failed to persist.
   */
  private ingestCounterTotal = 0;
  /** Rows past retention since boot (committed windows only); see {@link retentionWriteTotals}. */
  private readonly retentionTotals = emptyTally();
  /** The part of retentionTotals the next info line reports, and when the last one went out. */
  private readonly retentionPending = emptyTally();
  private retentionReportedAt = Date.now();
  /** When this process last stamped explorer:partition_miss_at (throttle). */
  private partitionMissStampedAt = 0;

  constructor(
    private readonly client: IChainClient,
    private readonly repos: IExplorerRepositories,
    private readonly tokens: ITokenRepository,
    private readonly config: CoreIndexerConfig,
    logger: ILogger,
  ) {
    this.logger = logger.child("core-indexer");
  }

  public async start(): Promise<void> {
    if (this.running) return;
    if (typeof this.client.getBlockWithTransactions !== "function") {
      this.logger.warn("Chain client lacks getBlockWithTransactions — core indexer disabled");
      return;
    }
    this.running = true;
    this.background.reset();
    await this.seedIngestCounter();
    this.logger.info("Starting explorer core indexer", {
      maxBlocksPerTick: this.config.maxBlocksPerTick,
      blockConcurrency: this.config.blockConcurrency,
      backfillBlocks: this.config.backfillBlocks,
      historyBackfillBlocks: this.config.historyBackfillBlocks,
      maxLagBlocks: this.config.maxLagBlocks,
      ingestCounterBaseline: this.ingestCounterTotal,
    });
    void this.background.track(this.loop());
    if (this.config.historyBackfillBlocks > 0) {
      void this.background.track(this.historyBackfillLoop());
    }
    if (this.config.resolveBytecode && typeof this.client.getCode === "function") {
      void this.background.track(this.enrichLoop());
    }
  }

  /**
   * Resolves once the loops have finished what they were doing: a window in
   * flight commits whole (or rolls back whole), a prefetch is let finish and
   * dropped, and sleeping loops exit at once.
   */
  public async stop(): Promise<void> {
    this.running = false;
    await this.background.settle();
  }

  /** Seed the persisted outcome-counter baseline so restarts don't reset it. */
  private async seedIngestCounter(): Promise<void> {
    try {
      const raw = await this.repos.meta.get(META_EXPLORER_INGEST_BLOCKS);
      if (raw) {
        const prev = JSON.parse(raw) as ExplorerIngestCounter;
        if (Number.isFinite(prev.total) && prev.total > this.ingestCounterTotal) {
          this.ingestCounterTotal = prev.total;
        }
      }
    } catch (err) {
      this.logger.debug("Could not seed ingest outcome counter baseline", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async loop(): Promise<void> {
    await this.sleep(1000);
    // Prefetch the next window's RPC while the previous window persists to DB —
    // without this, persist gaps drop sustained RPS to a fraction of the budget.
    // Held on the instance (livePrefetch) so planLiveWindow's fast-forward jump
    // can invalidate it: a prefetch created below the jump would otherwise be
    // committed AFTER the jump and chain further stale windows from its end.
    this.livePrefetch = null;

    while (this.running) {
      try {
        // A jump inside planLiveWindow clears livePrefetch; read it after.
        const planned = await this.planLiveWindow();
        const prefetch = this.livePrefetch;
        this.livePrefetch = null;
        if (!planned && !prefetch) {
          await this.sleep(this.config.pollIntervalMs);
          continue;
        }

        const prepared =
          (await prefetch) ??
          (planned
            ? await this.prepareWindow(planned.from, planned.to, { advanceLiveWatermark: true })
            : null);

        if (!prepared) {
          await this.sleep(this.config.pollIntervalMs);
          continue;
        }

        // Kick off the next fetch before commit (watermark still at prepared.to).
        const nextFrom = prepared.to + 1;
        const head = await this.client.getBlockNumber();
        const target = head - this.config.confirmations;
        if (nextFrom <= target) {
          const nextTo = Math.min(target, nextFrom + this.config.maxBlocksPerTick - 1);
          this.livePrefetch = this.prepareWindow(nextFrom, nextTo, { advanceLiveWatermark: true });
        }

        const result = await this.commitWindow(prepared);
        const lagBlocks = target - result.to;
        if (lagBlocks > 1000) {
          // fetch/persist split at info level WHILE LAGGING — the incident
          // question "fetch-bound or persist-bound?" must be answerable from
          // the log without a debug redeploy (audit 2026-08-31).
          this.logger.info("tick", {
            blocks: result.count,
            lagBlocks,
            from: result.from,
            to: result.to,
            fetchMs: prepared.fetchMs,
            logsMs: prepared.logsMs,
            persistMs: result.persistMs,
          });
        } else {
          this.logger.debug("tick", {
            blocks: result.count,
            lagBlocks,
            from: result.from,
            to: result.to,
          });
        }
        await this.sleep(50);
      } catch (err) {
        this.livePrefetch = null;
        if (isPartitionGateError(err)) {
          // Fails closed: the window rolled back whole, the watermark did not
          // move, and the same window retries after the backoff. The partition
          // manager was told (reportPartitionError) and acts at once.
          this.logger.error(
            err instanceof MissingPartitionError
              ? "Explorer window refused: no partition holds its blocks; asked the partition manager to create ahead"
              : "Explorer window refused: a still-plain table's cutover CHECK rejects its rows; asked the partition manager's guard to drop it",
            { error: err.message },
          );
        } else {
          this.background.logFailure(this.logger, "error", "Core indexer cycle failed; backing off", {
            error: err instanceof Error ? err.message : String(err),
          });
        }
        await this.sleep(this.config.pollIntervalMs);
      }
    }
    // The next window's prefetch reads token metadata from the store: let it
    // finish before stop() resolves. Its window is fetched again next boot.
    const prefetch = this.livePrefetch;
    this.livePrefetch = null;
    if (prefetch) await prefetch.catch(() => null);
  }

  /** Plan the next live ingest range, or null when caught up / after a fast-forward. */
  private async planLiveWindow(): Promise<{ from: number; to: number } | null> {
    const head = await this.client.getBlockNumber();
    const target = head - this.config.confirmations;
    const last = await this.repos.meta.getNumber(META_EXPLORER_LAST_BLOCK);

    if (
      last !== undefined &&
      this.config.maxLagBlocks > 0 &&
      target - last > this.config.maxLagBlocks
    ) {
      const jumpTo = Math.max(last + 1, target - this.config.backfillBlocks);
      const skippedFrom = last + 1;
      const skippedTo = jumpTo - 1;
      this.logger.warn("Explorer indexer too far behind head; fast-forwarding watermark", {
        blocksBehind: target - last,
        skipped: jumpTo - (last + 1),
        resumeFrom: jumpTo,
      });
      // The skipped range is OWED, not lost (owner ruling 2026-08-26 after a
      // 20,109-block jump left a silent hole: "we should never have gaps").
      // Recorded BEFORE the watermark rewrite, exactly like the DEX side's
      // ingest_gaps, so a crash between the two re-records rather than loses
      // it; ExplorerGapHealer replays it once the tail is calm.
      if (skippedTo >= skippedFrom) {
        try {
          await this.repos.gaps.record(skippedFrom, skippedTo, Math.floor(Date.now() / 1000));
        } catch (err) {
          // A failed record must not block the fast-forward — falling further
          // behind is worse. Loud, because this range is now only in the log.
          this.logger.error("Failed to record skipped explorer range — GAP NOT TRACKED", {
            from: skippedFrom,
            to: skippedTo,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      // 2026-08-12 stale-watermark race: windows in flight across this jump
      // must not chain or write their (now old) end block back over the jumped
      // watermark. Bump the generation (commitWindow refuses stale watermark
      // writes) and drop the pending prefetch so the loop replans from here.
      this.liveGeneration++;
      this.livePrefetch = null;
      await this.repos.meta.setNumber(META_EXPLORER_LAST_BLOCK, jumpTo - 1);
      return null;
    }

    const cursor =
      last !== undefined ? last + 1 : Math.max(0, target - this.config.backfillBlocks);
    if (cursor > target) return null;
    return {
      from: cursor,
      to: Math.min(target, cursor + this.config.maxBlocksPerTick - 1),
    };
  }

  /**
   * One-shot history backfill: walk backward from the lowest *contiguously*
   * indexed block (the live window floor) down to `head - historyBackfillBlocks`,
   * persist a floor watermark, then stop. Modeled on {@link LogPoller}'s
   * backfillLoop. Does NOT move the live watermark. Yields RPC when the live
   * indexer is catching up.
   *
   * Note: `MIN(blocks)` is NOT used as the seed — on-demand address backfill can
   * insert sparse historical blocks far below the contiguous live window.
   */
  private async historyBackfillLoop(): Promise<void> {
    // Let the live loop establish its watermark / catch up briefly first.
    await this.historySleep(5000);
    if (!this.running || this.config.historyBackfillBlocks <= 0) return;

    const head = await this.client.getBlockNumber();
    const targetFloor = Math.max(0, head - this.config.historyBackfillBlocks);
    const resumeFloor = await this.repos.meta.getNumber(META_EXPLORER_BACKFILL_FLOOR);

    if (resumeFloor !== undefined && resumeFloor <= targetFloor) {
      this.logger.info("History backfill already complete", { targetFloor, resumeFloor });
      return;
    }

    // Seed the top of the walk: continue from a prior floor, else start just below
    // the contiguous live window (binary-searched — sparse address-backfill rows
    // must not count as coverage).
    let top: number;
    if (resumeFloor !== undefined) {
      top = resumeFloor - 1;
    } else {
      const liveMax =
        (await this.repos.meta.getNumber(META_EXPLORER_LAST_BLOCK)) ??
        (await this.repos.blocks.maxNumber()) ??
        head - this.config.confirmations;
      const contiguousFloor = await this.findContiguousFloor(liveMax);
      top = contiguousFloor - 1;
      await this.repos.meta.setNumber(META_EXPLORER_BACKFILL_FLOOR, contiguousFloor);
      this.logger.info("Seeded history backfill floor from contiguous live window", {
        contiguousFloor,
        liveMax,
        targetFloor,
      });
    }

    if (top < targetFloor) {
      await this.repos.meta.setNumber(META_EXPLORER_BACKFILL_FLOOR, targetFloor);
      this.logger.info("History backfill already complete", { targetFloor });
      return;
    }

    const chunk = this.config.maxBlocksPerTick;
    this.logger.info("Starting history backfill (recent-first)", {
      from: top,
      to: targetFloor,
      blocks: top - targetFloor + 1,
      chunk,
    });

    let prefetch: Promise<PreparedWindow | null> | null = null;

    while (this.running && top >= targetFloor) {
      // Yield when live lag is high so catch-up to head wins the RPC budget.
      const liveLast = await this.repos.meta.getNumber(META_EXPLORER_LAST_BLOCK);
      const liveHead = await this.client.getBlockNumber();
      if (liveLast !== undefined && liveHead - liveLast > 3_500) {
        prefetch = null;
        await this.historySleep(this.config.pollIntervalMs);
        continue;
      }

      const from = Math.max(targetFloor, top - chunk + 1);
      try {
        const prepared =
          (await prefetch) ??
          (await this.prepareWindow(from, top, { advanceLiveWatermark: false }));
        prefetch = null;
        if (!prepared) {
          await this.historySleep(this.config.pollIntervalMs);
          continue;
        }

        // Prefetch the next lower window while we persist this one.
        const nextTop = prepared.from - 1;
        if (nextTop >= targetFloor) {
          const nextFrom = Math.max(targetFloor, nextTop - chunk + 1);
          prefetch = this.prepareWindow(nextFrom, nextTop, { advanceLiveWatermark: false });
        }

        // The floor rides the commit transaction — a crash can no longer land a
        // chunk's rows without the floor and replay the whole chunk on restart.
        const result = await this.commitWindow(prepared, { backfillFloor: prepared.from });
        const hook = this.config.onHistoryRangePersisted;
        if (hook && result.novel.length) {
          // Aggregate only the novel blocks at or below the relationship
          // watermark this commit read (preRelWatermark): the sweep passed
          // those while they were absent and never returns, and it counts
          // every newer one itself when it gets there. Use exact contiguous
          // runs — not the window span. A re-walked window (or one holding
          // sparse address-backfill rows) contains blocks whose deltas the
          // additive relationship table already absorbed; spanning them would
          // double-count. A fresh walk behind the sweep is fully novel, so it
          // stays one whole-window call. Don't stall the getLogs walker on
          // local SQL rollups.
          const runs = contiguousRuns(result.novel.filter((block) => block <= result.preRelWatermark));
          void this.background.track(
            (async () => {
              for (const [runFrom, runTo] of runs) await hook(runFrom, runTo);
            })().catch((err) => {
              this.background.logFailure(this.logger, "warn", "History range relationship aggregation failed", {
                from: result.from,
                to: result.to,
                error: err instanceof Error ? err.message : String(err),
              });
            }),
          );
        }
        const remaining = result.from - targetFloor;
        if (remaining > 0 && result.from % (chunk * 20) < chunk) {
          this.logger.info("Backfilling history", {
            at: result.from,
            remaining,
            targetFloor,
          });
        }
        top = result.from - 1;
      } catch (err) {
        prefetch = null;
        this.background.logFailure(this.logger, "error", "History backfill cycle failed; backing off", {
          from,
          to: top,
          error: err instanceof Error ? err.message : String(err),
        });
        await this.historySleep(this.config.pollIntervalMs);
      }
    }
    // Stopped with the next window prefetched: let its reads finish, drop it.
    if (prefetch) await prefetch.catch(() => null);

    if (top < targetFloor) {
      await this.repos.meta.setNumber(META_EXPLORER_BACKFILL_FLOOR, targetFloor);
      this.logger.info("History backfill complete", { targetFloor });
    }
  }

  /**
   * Lowest block number such that every block in `[floor, liveMax]` exists in the
   * DB. Binary-searches with COUNT queries — used once to seed history backfill.
   */
  private async findContiguousFloor(liveMax: number): Promise<number> {
    const hasContiguous = async (lo: number): Promise<boolean> => {
      const expected = liveMax - lo + 1;
      if (expected <= 0) return true;
      // Count rows in range; equality with expected ⇒ no gaps.
      const count = await this.countBlocksInRange(lo, liveMax);
      return count >= expected;
    };

    if (!(await hasContiguous(liveMax))) return liveMax;

    // Expand downward exponentially to find a failing bound, then binary search.
    let hi = liveMax; // known good (contiguous from hi..liveMax)
    let step = 1;
    let probe = liveMax;
    while (probe > 0) {
      const next = Math.max(0, probe - step);
      if (await hasContiguous(next)) {
        hi = next;
        probe = next;
        step = Math.min(step * 2, 100_000);
      } else {
        break;
      }
    }
    let lo = Math.max(0, probe - step); // known bad or 0
    // Binary search for lowest good floor in (lo, hi].
    while (lo + 1 < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (await hasContiguous(mid)) hi = mid;
      else lo = mid;
    }
    return hi;
  }

  private async countBlocksInRange(from: number, to: number): Promise<number> {
    return this.repos.blocks.countInRange(from, to);
  }

  /**
   * Fast-path prepare for a contiguous window: parallel block bodies + range
   * getLogs + decode (no DB writes yet). When `advanceLiveWatermark` is true,
   * requires a contiguous prefix from `from`. History backfill requires a
   * contiguous suffix ending at `to`.
   */
  private async prepareWindow(
    from: number,
    to: number,
    opts: { advanceLiveWatermark: boolean; client?: IChainClient },
  ): Promise<PreparedWindow | null> {
    if (from > to || !this.running) return null;
    // Captured at prepare time; a fast-forward jump during this window's flight
    // bumps liveGeneration and marks the result stale (see PreparedWindow).
    const generation = this.liveGeneration;
    // The healer's fallback RPC, for blocks the node cannot serve; the live and
    // history paths always read the node.
    const client = opts.client ?? this.client;
    const range: number[] = [];
    for (let n = from; n <= to; n++) range.push(n);

    const tFetch0 = Date.now();
    const fetched = await mapWithConcurrency(
      range,
      this.config.blockConcurrency,
      async (n) => {
        try {
          return { n, block: await client.getBlockWithTransactions!(n) };
        } catch (err) {
          this.logger.debug("Block fetch failed; will retry next tick", {
            block: n,
            error: err instanceof Error ? err.message : String(err),
          });
          return { n, block: null as RpcBlock | null };
        }
      },
    );
    const byNum = new Map(fetched.map((d) => [d.n, d.block]));
    const fetchMs = Date.now() - tFetch0;

    let winFrom: number;
    let winTo: number;
    if (opts.advanceLiveWatermark) {
      let lastGood = from - 1;
      for (let n = from; n <= to; n++) {
        if (!byNum.get(n)) break;
        lastGood = n;
      }
      if (lastGood < from) return null;
      winFrom = from;
      winTo = lastGood;
    } else {
      let firstGood = to + 1;
      for (let n = to; n >= from; n--) {
        if (!byNum.get(n)) break;
        firstGood = n;
      }
      if (firstGood > to) return null;
      winFrom = firstGood;
      winTo = to;
    }

    const tLogs0 = Date.now();
    // Real receipts per block when enabled (archive-node mode) — status/gas/fee
    // land at ingest instead of waiting on the receipt enricher. Blocks whose
    // receipts fail are simply absent from the map and take the synthesized
    // fallback below; the TX upsert COALESCE-protects receipt fields, so mixed
    // real/synthesized rows are safe and the enricher completes the rest.
    const realReceipts = this.config.liveReceipts
      ? await this.fetchWindowReceipts(winFrom, winTo, byNum, client)
      : undefined;
    // Receipts carry their own logs, so the range getLogs is only needed for
    // blocks WITHOUT real receipts — skip it entirely when every block has them.
    let needsRangeLogs = realReceipts === undefined;
    if (realReceipts !== undefined) {
      for (let n = winFrom; n <= winTo; n++) {
        if (!realReceipts.has(n)) {
          needsRangeLogs = true;
          break;
        }
      }
    }
    const logsByBlock = needsRangeLogs
      ? await this.fetchWindowLogs(winFrom, winTo, client)
      : new Map<number, Log[]>();
    const logsMs = Date.now() - tLogs0;

    // Materialize per-block receipts up front so token metadata for the WHOLE
    // window resolves via one LRU pass + at most one tokens.getMany call,
    // instead of one awaited tokens.get per Transfer log inside decode.
    const perBlock: { block: RpcBlock; receipts: Map<string, RpcReceipt> }[] = [];
    for (let n = winFrom; n <= winTo; n++) {
      const block = byNum.get(n)!;
      perBlock.push({
        block,
        receipts: realReceipts?.get(n) ?? this.synthesizeReceipts(block, logsByBlock.get(n) ?? []),
      });
    }
    const tokenMeta = await this.getTokenMetaForWindow(perBlock.map((b) => b.receipts));

    // Every block of the window, even once stop() has begun. The history walk
    // and the heals commit [winFrom, winTo] as walked or healed, so a window
    // cut short here committed its first blocks as if it held all of them: the
    // floor, or the healer's ledger, moved past blocks never written. Decoding
    // does no I/O and is bounded by the window, and stop() waits for it.
    const decoded: DecodedBlock[] = [];
    for (let i = 0; i < perBlock.length; i++) {
      decoded.push(await this.decodeBlock(perBlock[i].block, perBlock[i].receipts, tokenMeta));
      if (i % 16 === 15) {
        await new Promise<void>((r) => setImmediate(r));
      }
    }
    if (!decoded.length) return null;

    return {
      from: winFrom,
      to: winTo,
      decoded,
      advanceLiveWatermark: opts.advanceLiveWatermark,
      generation,
      fetchMs,
      logsMs,
    };
  }

  /**
   * Commit a prepared window in one transaction.
   *
   * A history or heal window (advanceLiveWatermark false) is a relationship
   * source commit: it takes its turn at the coverage lock with the
   * relationship sweep's passes (relationshipCoverage.ts) and reads the
   * sweep's watermark, explorerRelBlock, inside its own transaction before
   * its rows become visible. That value comes back as `preRelWatermark`, and
   * the caller's hook may aggregate only the novel blocks at or below it; the
   * sweep counts every newer one when it reaches it (RelationshipAggregator).
   *
   * A live window takes neither the lock nor the read (`preRelWatermark` is
   * -1). It only adds blocks above the explorerLastBlock a pass read, which
   * no pass aggregates or skips, so the live tail never waits behind a pass
   * or a heal: the live tail always wins.
   */
  private async commitWindow(
    prepared: PreparedWindow,
    opts?: {
      /**
       * History-walk floor to persist WITH the window's rows. Riding the commit
       * transaction (instead of a follow-up write) means a crash can never land
       * rows without their floor — the replay-a-whole-chunk-on-restart window
       * the 2026-08-13 audit called out ("move watermarks inside the
       * transaction") is gone.
       */
      backfillFloor?: number;
    },
  ): Promise<{ from: number; to: number; count: number; novel: number[]; persistMs: number; preRelWatermark: number }> {
    const tPersist0 = Date.now();
    const count = prepared.decoded.length;
    const live = prepared.advanceLiveWatermark;
    const lastPersisted = prepared.decoded[prepared.decoded.length - 1]?.block.number;
    // A window that was in flight across a fast-forward jump commits its DATA
    // (idempotent, deduped — harmless) but must not touch the watermark: the
    // 2026-08-12 race had such windows writing their old end block back over
    // the jumped watermark, re-arming the jump seconds later (~30k skipped per
    // extra jump).
    const currentGeneration = prepared.generation === this.liveGeneration;
    // Outcome counter: rows landing is the outcome; count it for every live
    // commit (stale-generation ones included — their rows land too), inside
    // the same transaction as the rows so the counter can never overclaim.
    // Only live windows move it, and the live loop commits them one at a
    // time, so this total is still current when the commit lands. A history
    // or heal window never writes it back: it can wait behind a relationship
    // pass while live windows commit, and would regress the counter.
    const nextIngestTotal = this.ingestCounterTotal + count;
    let staleSkip: "stale-generation" | "watermark-regression" | null = null;
    let novel: number[] = [];
    let preRelWatermark = -1;
    // Filled inside the transaction, counted only once it commits.
    const tally = emptyTally();
    const commit = () => this.inPersistTransaction(async (tx) => {
      // Captured before these rows become visible, under the coverage lock,
      // so no pass can move it before this commit lands.
      if (!live) preRelWatermark = (await tx.meta.getNumber(META_REL_BLOCK)) ?? -1;
      novel = await this.persistWindow(tx, prepared.decoded, tally);
      if (opts?.backfillFloor !== undefined) {
        await tx.meta.setNumber(META_EXPLORER_BACKFILL_FLOOR, opts.backfillFloor);
      }
      if (live) {
        await tx.meta.set(
          META_EXPLORER_INGEST_BLOCKS,
          JSON.stringify({
            total: nextIngestTotal,
            updatedAt: Date.now(),
          } satisfies ExplorerIngestCounter),
        );
        if (!currentGeneration) {
          staleSkip = "stale-generation";
        } else if (lastPersisted !== undefined) {
          // Monotonic guard: read-modify-write with max() inside the commit
          // transaction, so META_EXPLORER_LAST_BLOCK can NEVER move backward —
          // not for a stale window, and not for any future caller either. An
          // operator rewind (done with the process stopped, or by writing meta
          // below the next window's end) still works: the next commit above
          // the rewound cursor advances past it.
          const current = await tx.meta.getNumber(META_EXPLORER_LAST_BLOCK);
          if (current === undefined || lastPersisted > current) {
            await tx.meta.setNumber(META_EXPLORER_LAST_BLOCK, lastPersisted);
          } else if (lastPersisted < current) {
            staleSkip = "watermark-regression";
          }
        }
      }
    });
    if (live) {
      await commit();
      this.ingestCounterTotal = nextIngestTotal;
    } else {
      await withRelationshipCoverage(this.repos, commit);
    }
    this.countRetention(tally);
    if (staleSkip) {
      this.logger.warn("Stale window committed data only — watermark left untouched", {
        from: prepared.from,
        to: prepared.to,
        reason: staleSkip,
      });
    }
    this.logger.debug("ingestWindow", {
      from: prepared.from,
      to: prepared.to,
      blocks: count,
      fetchMs: prepared.fetchMs,
      logsMs: prepared.logsMs,
      persistMs: Date.now() - tPersist0,
      live,
    });
    return { from: prepared.from, to: prepared.to, count, novel, persistMs: Date.now() - tPersist0, preRelWatermark };
  }

  /**
   * All logs for a block range via one `eth_getLogs` (no topic filter), grouped
   * by block number. Splits the range on failure (e.g. a node result-size cap)
   * down to single blocks so a hot spot never stalls the whole window.
   */
  private async fetchWindowLogs(
    from: number,
    to: number,
    client: IChainClient = this.client,
  ): Promise<Map<number, Log[]>> {
    const byBlock = new Map<number, Log[]>();
    const collect = async (lo: number, hi: number): Promise<void> => {
      let logs: Log[];
      try {
        logs = await client.getLogs({ fromBlock: lo, toBlock: hi });
      } catch (err) {
        if (lo >= hi) throw err; // single block still failing — let the tick retry
        // Split in half and fetch both sub-ranges CONCURRENTLY (the client's
        // rps/concurrency limiter still paces them). Sequential splitting here was
        // a hidden throughput ceiling: a busy window that exceeds the node's
        // result cap could fan out into many awaited-in-series getLogs calls,
        // dominating tick time regardless of block-fetch concurrency.
        const mid = Math.floor((lo + hi) / 2);
        await Promise.all([collect(lo, mid), collect(mid + 1, hi)]);
        return;
      }
      for (const log of logs) {
        const arr = byBlock.get(log.blockNumber);
        if (arr) arr.push(log);
        else byBlock.set(log.blockNumber, [log]);
      }
    };
    await collect(from, to);
    return byBlock;
  }

  /**
   * Real receipts for every block in `[from, to]`, fetched per block with the
   * same concurrency as block bodies (each {@link fetchReceipts} prefers one
   * eth_getBlockReceipts call). Blocks whose receipt set fails or comes back
   * incomplete are OMITTED — an incomplete set would silently drop some tx's
   * logs, so the caller falls back to synthesized receipts for those blocks
   * instead of stalling the window on RPC degradation.
   */
  private async fetchWindowReceipts(
    from: number,
    to: number,
    byNum: Map<number, RpcBlock | null>,
    client: IChainClient = this.client,
  ): Promise<Map<number, Map<string, RpcReceipt>>> {
    const range: number[] = [];
    for (let n = from; n <= to; n++) range.push(n);

    const results = new Map<number, Map<string, RpcReceipt>>();
    const failed: number[] = [];
    await mapWithConcurrency(range, this.config.blockConcurrency, async (n) => {
      const block = byNum.get(n);
      if (!block) return;
      try {
        const receipts = await this.fetchReceipts(block, client);
        if (receipts.size === block.transactions.length) results.set(n, receipts);
        else failed.push(n);
      } catch {
        failed.push(n);
      }
    });
    if (failed.length > 0) {
      this.logger.warn("Per-block receipts unavailable; falling back to synthesized", {
        blocks: failed.length,
        first: Math.min(...failed),
        last: Math.max(...failed),
      });
    }
    return results;
  }

  /**
   * Build per-transaction "receipts" for a block from range-fetched logs. Logs
   * and contract-creation addresses are exact; receipt-only fields (status, gas)
   * are left null on the live path to avoid the heavy per-block receipt call.
   */
  private synthesizeReceipts(block: RpcBlock, logs: Log[]): Map<string, RpcReceipt> {
    const logsByTx = new Map<string, RpcReceiptLog[]>();
    for (const log of logs) {
      const entry: RpcReceiptLog = {
        address: log.address,
        topics: [...log.topics],
        data: log.data,
        index: log.index,
      };
      const key = log.transactionHash.toLowerCase();
      const arr = logsByTx.get(key);
      if (arr) arr.push(entry);
      else logsByTx.set(key, [entry]);
    }

    const receipts = new Map<string, RpcReceipt>();
    for (const tx of block.transactions) {
      const key = tx.hash.toLowerCase();
      // A tx with no `to` deploys a contract; its address is deterministic
      // (CREATE = keccak(rlp(sender, nonce))), so we derive it without a receipt.
      const createdContract =
        tx.to === null ? getCreateAddress({ from: tx.from, nonce: tx.nonce }).toLowerCase() : null;
      receipts.set(key, {
        hash: tx.hash,
        status: null,
        gasUsed: null,
        effectiveGasPrice: null,
        contractAddress: createdContract,
        logs: logsByTx.get(key) ?? [],
      });
    }
    return receipts;
  }

  /**
   * Heal `[from, to]` from the chain client, or from `via` when given: the gap
   * healer passes its fallback RPC for blocks the node cannot serve. Writes
   * are the same upserts either way. Returns false, committing nothing, when
   * the window could not be prepared IN FULL: prepareWindow keeps the longest
   * contiguous run ending at `to`, so a block that fetches as null mid-window
   * would otherwise commit `[X+1, to]`, report success, and let the healer
   * advance past blocks it never healed or recorded (review, 2026-10-06).
   *
   * Tracked for stop(), like ingestBlock: the healer calls it, and a heal
   * still in flight when the components stop together must keep stop()
   * waiting until the relationship hook it fires is tracked as well.
   */
  public healRange(from: number, to: number, via?: IChainClient): Promise<boolean> {
    return this.background.track(this.healRangeNow(from, to, via));
  }

  private async healRangeNow(from: number, to: number, via?: IChainClient): Promise<boolean> {
    const prepared = await this.prepareWindow(from, to, { advanceLiveWatermark: false, client: via });
    if (!prepared || prepared.from !== from) return false;
    const result = await this.commitWindow(prepared);
    // Feed the relationship aggregator only the novel blocks at or below the
    // watermark this commit read, as exact contiguous runs — the same contract
    // the history walk honors. The sweep counts every newer healed block when
    // it reaches it, so a heal ahead of the sweep (the usual case after a
    // fast-forward) is counted once, and a re-walked block is never counted
    // twice.
    const hook = this.config.onHistoryRangePersisted;
    if (hook && result.novel.length) {
      const runs = contiguousRuns(result.novel.filter((block) => block <= result.preRelWatermark));
      void this.background.track(
        (async () => {
          for (const [runFrom, runTo] of runs) await hook(runFrom, runTo);
        })().catch((err) => {
          this.background.logFailure(this.logger, "warn", "Healed range relationship aggregation failed", {
            from: result.from,
            to: result.to,
            error: err instanceof Error ? err.message : String(err),
          });
        }),
      );
    }
    return true;
  }

  /**
   * Fetch, decode and persist a single block. Idempotent. Returns true when the
   * block was genuinely new (no blocks row existed) — callers that feed additive
   * rollups (AddressBackfiller → relationship aggregation) use this to touch a
   * block's data exactly once; false means the block was already indexed and
   * this call only refreshed its rows. Throws, committing nothing, when a
   * transaction's receipt could not be fetched (see {@link fetchBlock}).
   *
   * The commit is a relationship source commit (see {@link commitWindow}):
   * it takes its turn at the coverage lock after the RPC fetch, and
   * `onCoverage` receives the sweep's watermark as read inside it. A novel
   * block at or below that value is the caller's to aggregate (the sweep
   * passed it while it was absent); one above it is the sweep's.
   */
  public ingestBlock(
    blockNumber: number, onCoverage?: (preRelationshipWatermark: number) => void,
  ): Promise<boolean> {
    return this.background.track(this.ingestBlockNow(blockNumber, onCoverage));
  }

  private async ingestBlockNow(
    blockNumber: number, onCoverage?: (preRelationshipWatermark: number) => void,
  ): Promise<boolean> {
    const decoded = await this.fetchBlock(blockNumber);
    if (!decoded) return false;
    let preRelationshipWatermark = -1;
    const tally = emptyTally();
    const novel = await withRelationshipCoverage(this.repos, () =>
      this.inPersistTransaction(async (tx) => {
        preRelationshipWatermark = (await tx.meta.getNumber(META_REL_BLOCK)) ?? -1;
        return this.persistWindow(tx, [decoded], tally);
      }),
    );
    this.countRetention(tally);
    onCoverage?.(preRelationshipWatermark);
    return novel.includes(blockNumber);
  }

  /**
   * The persist transaction of every path. A partition gate error (Explorer
   * Plan A, amendment A8) rolls the whole transaction back like any error and
   * is rethrown; on the way out it is reported to the partition manager, and
   * a missing partition is stamped in explorer:partition_miss_at for the ops
   * dashboard (design §7).
   */
  private async inPersistTransaction<T>(fn: (tx: IExplorerRepositories) => Promise<T>): Promise<T> {
    try {
      return await this.repos.transaction(fn);
    } catch (err) {
      if (isPartitionGateError(err)) this.reportPartitionError(err);
      throw err;
    }
  }

  private reportPartitionError(err: PartitionGateError): void {
    try {
      this.config.onPartitionError?.(err);
    } catch (hookErr) {
      this.logger.warn("Partition error hook failed", {
        error: hookErr instanceof Error ? hookErr.message : String(hookErr),
      });
    }
    if (!(err instanceof MissingPartitionError)) return;
    const now = Date.now();
    if (now - this.partitionMissStampedAt < PARTITION_MISS_STAMP_MS) return;
    this.partitionMissStampedAt = now;
    void this.repos.meta
      .set(EXPLORER_PARTITION_MISS_KEY, JSON.stringify({ at: now, table: err.table, block: err.blockNumber }))
      .catch((stampErr: unknown) => {
        this.logger.debug("Could not stamp the partition miss", {
          error: stampErr instanceof Error ? stampErr.message : String(stampErr),
        });
      });
  }

  /**
   * Rows past retention this process did not store, and inline Nest Maps edge
   * deltas it applied for them, since boot (committed windows only).
   */
  public retentionWriteTotals(): RetentionWriteTally {
    return { ...this.retentionTotals };
  }

  /** Add a committed window's tally; at most once a minute, report what accumulated. */
  private countRetention(t: RetentionWriteTally): void {
    for (const k of Object.keys(t) as Array<keyof RetentionWriteTally>) {
      this.retentionTotals[k] += t[k];
      this.retentionPending[k] += t[k];
    }
    const now = Date.now();
    if (now - this.retentionReportedAt < RETENTION_REPORT_MS) return;
    const p = this.retentionPending;
    if (p.transactions + p.logs + p.tokenTransfers + p.nativeTransfers + p.inlineEdges > 0) {
      this.logger.info("Explorer rows past retention not stored", {
        ...p,
        sinceMs: now - this.retentionReportedAt,
      });
    }
    for (const k of Object.keys(p) as Array<keyof RetentionWriteTally>) p[k] = 0;
    this.retentionReportedAt = now;
  }

  /**
   * Fetch + decode a block (no DB writes). Returns null if the block is absent.
   *
   * Throws when any transaction's receipt is missing. The block's first insert
   * is the only one that applies its ERC-20 deltas (block novelty), so a block
   * committed from a partial receipt set would keep the missing transfers'
   * deltas out for good: a later complete heal stores their rows but finds the
   * block already present. The window paths never commit a partial set either
   * (fetchWindowReceipts omits it and range getLogs fills the block or throws).
   */
  private async fetchBlock(blockNumber: number): Promise<DecodedBlock | null> {
    const block = await this.client.getBlockWithTransactions!(blockNumber);
    if (!block) return null;
    const receipts = await this.fetchReceipts(block);
    const missing = block.transactions.filter((tx) => !receipts.has(tx.hash.toLowerCase())).length;
    if (missing > 0) {
      throw new Error(
        `Block ${blockNumber}: ${missing} of ${block.transactions.length} receipts unavailable; nothing committed`,
      );
    }
    return await this.decodeBlock(block, receipts);
  }

  /**
   * Receipts for a block. Prefers a single `eth_getBlockReceipts` call and falls
   * back to per-transaction fetches when the RPC doesn't support it (or returns
   * an incomplete set).
   */
  private async fetchReceipts(
    block: RpcBlock,
    client: IChainClient = this.client,
  ): Promise<Map<string, RpcReceipt>> {
    const receipts = new Map<string, RpcReceipt>();
    if (block.transactions.length === 0) return receipts;

    if (typeof client.getBlockReceipts === "function") {
      const list = await client.getBlockReceipts(block.number).catch(() => null);
      if (list && list.length === block.transactions.length) {
        for (const r of list) receipts.set(r.hash.toLowerCase(), r);
        return receipts;
      }
    }

    if (typeof client.getTransactionReceipt === "function") {
      const getReceipt = client.getTransactionReceipt.bind(client);
      await mapWithConcurrency(block.transactions, this.config.receiptConcurrency, async (tx) => {
        const receipt = await getReceipt(tx.hash).catch(() => null);
        if (receipt) receipts.set(tx.hash.toLowerCase(), receipt);
      });
    }
    return receipts;
  }

  /**
   * Token metadata for every distinct ERC-20 token referenced by the given
   * receipt sets, in ONE `tokens.getMany` round trip for whatever the LRU
   * doesn't already hold. Collection mirrors the ERC-20 branch of
   * {@link decodeBlock}: Transfer topic with exactly 3 topics (4 topics is
   * ERC-721, which needs no token metadata). Replaces the per-Transfer-log
   * awaited `tokens.get` that dominated decode time on busy windows.
   */
  private async getTokenMetaForWindow(
    receiptMaps: ReadonlyArray<ReadonlyMap<string, RpcReceipt>>,
  ): Promise<Map<string, Token>> {
    const needed = new Set<string>();
    for (const receipts of receiptMaps) {
      for (const receipt of receipts.values()) {
        for (const log of receipt.logs) {
          if (log.topics[0] === TRANSFER_TOPIC && log.topics.length === 3) {
            needed.add(log.address.toLowerCase());
          }
        }
      }
    }

    const out = new Map<string, Token>();
    const misses: string[] = [];
    for (const addr of needed) {
      const cached = this.tokenCacheGet(addr);
      if (cached) out.set(addr, cached);
      else misses.push(addr);
    }
    if (misses.length > 0) {
      for (const [addr, token] of await this.tokens.getMany(misses)) {
        out.set(addr, token);
        this.tokenCachePut(addr, token);
      }
    }
    return out;
  }

  /** LRU read — a hit is re-inserted so Map iteration order tracks recency. */
  private tokenCacheGet(addr: string): Token | undefined {
    const hit = this.tokenMetaCache.get(addr);
    if (hit !== undefined) {
      this.tokenMetaCache.delete(addr);
      this.tokenMetaCache.set(addr, hit);
    }
    return hit;
  }

  /** LRU write — inserts as most-recent and evicts the oldest past capacity. */
  private tokenCachePut(addr: string, token: Token): void {
    if (this.tokenMetaCache.has(addr)) this.tokenMetaCache.delete(addr);
    this.tokenMetaCache.set(addr, token);
    if (this.tokenMetaCache.size > TOKEN_META_CACHE_MAX) {
      const oldest = this.tokenMetaCache.keys().next().value;
      if (oldest !== undefined) this.tokenMetaCache.delete(oldest);
    }
  }

  /**
   * Pure decoding of a block + receipts into normalized records (unit-testable).
   *
   * `tokenMeta` is the window-scoped token-metadata map from
   * {@link getTokenMetaForWindow}; the one-off paths (ingestBlock, tests) may
   * omit it and get one batched lookup for just this block. Either way the
   * per-log loop below never awaits the repository.
   */
  public async decodeBlock(
    block: RpcBlock,
    receipts: Map<string, RpcReceipt>,
    tokenMeta?: ReadonlyMap<string, Token>,
  ): Promise<DecodedBlock> {
    const tokenMetaByAddr = tokenMeta ?? (await this.getTokenMetaForWindow([receipts]));
    const ts = block.timestamp;
    const transactions: StoredTransaction[] = [];
    const logs: StoredLog[] = [];
    const tokenTransfers: StoredTokenTransfer[] = [];
    const nftTransfers: StoredNftTransfer[] = [];
    const nft1155Transfers: StoredNft1155Transfer[] = [];
    const nativeTransfers: StoredNativeTransfer[] = [];
    const contractCreations: StoredContractCreation[] = [];

    let blockNativeValue = 0n;
    let blockTokenTransfers = 0;
    let deployments = 0;
    let failedTx = 0;

    for (const tx of block.transactions) {
      const receipt = receipts.get(tx.hash.toLowerCase());
      const from = tx.from.toLowerCase();
      const to = tx.to ? tx.to.toLowerCase() : null;
      const selector = tx.data && tx.data.length >= 10 ? tx.data.slice(0, 10) : null;
      const methodName = selector ? (KNOWN_SELECTORS[selector] ?? null) : null;

      let txTokenTransfers = 0;
      const status = receipt?.status ?? null;
      if (status === 0) failedTx++;

      // Logs + ERC-20 transfers from the receipt.
      if (receipt) {
        for (const log of receipt.logs) {
          const topics = log.topics;
          const topic0 = topics[0] ?? null;
          let eventName: string | null = null;
          let decodedJson: string | null = null;

          if (topic0 === TRANSFER_TOPIC) {
            eventName = "Transfer";
            const tFrom = addressFromTopic(topics[1]);
            const tTo = addressFromTopic(topics[2]);
            // ERC-20 Transfer has value in data and exactly 3 topics.
            // 4 topics => ERC-721 (tokenId indexed) — recorded as a log only.
            if (tFrom && tTo && topics.length === 3) {
              const amount = decodeUint(log.data);
              decodedJson = JSON.stringify({ from: tFrom, to: tTo, value: amount });
              const tokenAddr = log.address.toLowerCase();
              const meta = tokenMetaByAddr.get(tokenAddr);
              const isMint = tFrom === ZERO_ADDRESS ? 1 : 0;
              const isBurn = tTo === ZERO_ADDRESS || tTo === DEAD_ADDRESS ? 1 : 0;
              tokenTransfers.push({
                chainId: this.config.chainId,
                txHash: tx.hash.toLowerCase(),
                logIndex: log.index,
                blockNumber: block.number,
                ts,
                token: tokenAddr,
                from: tFrom,
                to: tTo,
                amount,
                decimals: meta?.decimals ?? null,
                symbol: meta?.symbol ?? null,
                name: meta?.name ?? null,
                isMint,
                isBurn,
              });
              txTokenTransfers++;
              blockTokenTransfers++;
            } else if (tFrom && tTo && topics.length === 4) {
              // ERC-721: tokenId is the 4th (indexed) topic. Mints (from == zero)
              // and burns (to == zero/dead) are ordinary transfers here — a burned
              // token's owner becomes the burn address (honest data).
              const tokenId = decodeUint(topics[3] ?? "0x");
              decodedJson = JSON.stringify({ from: tFrom, to: tTo, tokenId });
              if (this.config.nftEnabled) {
                nftTransfers.push({
                  txHash: tx.hash.toLowerCase(),
                  logIndex: log.index,
                  blockNumber: block.number,
                  ts,
                  contract: log.address.toLowerCase(),
                  tokenId,
                  from: tFrom,
                  to: tTo,
                });
              }
            }
          } else if (topic0 === TRANSFER_SINGLE_TOPIC || topic0 === TRANSFER_BATCH_TOPIC) {
            // ERC-1155: operator/from/to are indexed; ids and values live in
            // DATA. A batch expands to one row per (id, value) with a
            // transfer_index so the (tx, log, leg) PK stays unique. Malformed
            // data decodes to null and records nothing beyond the raw log row.
            const isSingle = topic0 === TRANSFER_SINGLE_TOPIC;
            eventName = isSingle ? "TransferSingle" : "TransferBatch";
            const operator = addressFromTopic(topics[1]);
            const tFrom = addressFromTopic(topics[2]);
            const tTo = addressFromTopic(topics[3]);
            if (operator && tFrom && tTo) {
              const single = isSingle ? decode1155Single(log.data) : null;
              const legs = isSingle ? (single ? [single] : null) : decode1155Batch(log.data);
              if (legs) {
                decodedJson = JSON.stringify(
                  isSingle
                    ? { operator, from: tFrom, to: tTo, tokenId: legs[0].tokenId, amount: legs[0].amount }
                    : {
                        operator,
                        from: tFrom,
                        to: tTo,
                        tokenIds: legs.map((l) => l.tokenId),
                        amounts: legs.map((l) => l.amount),
                      },
                );
                if (this.config.nftEnabled) {
                  for (let i = 0; i < legs.length; i++) {
                    nft1155Transfers.push({
                      txHash: tx.hash.toLowerCase(),
                      logIndex: log.index,
                      transferIndex: i,
                      blockNumber: block.number,
                      ts,
                      contract: log.address.toLowerCase(),
                      tokenId: legs[i].tokenId,
                      from: tFrom,
                      to: tTo,
                      amount: legs[i].amount,
                    });
                  }
                }
              }
            }
          } else if (topic0 === APPROVAL_TOPIC) {
            eventName = "Approval";
          }

          const decoderFamily =
            topic0 === TRANSFER_SINGLE_TOPIC || topic0 === TRANSFER_BATCH_TOPIC
              ? "erc1155"
              : "erc20";
          logs.push({
            txHash: tx.hash.toLowerCase(),
            logIndex: log.index,
            blockNumber: block.number,
            ts,
            address: log.address.toLowerCase(),
            topic0,
            topic1: topics[1] ?? null,
            topic2: topics[2] ?? null,
            topic3: topics[3] ?? null,
            data: log.data,
            eventName,
            decoded: decodedJson,
            decoder: eventName ? `${decoderFamily}@v${EXPLORER_DECODER_VERSION}` : null,
          });
        }
      }

      // Top-level native transfer (value moved by the tx itself).
      if (tx.value > 0n && to) {
        nativeTransfers.push({
          txHash: tx.hash.toLowerCase(),
          blockNumber: block.number,
          ts,
          from,
          to,
          value: tx.value.toString(),
          isInternal: 0,
        });
        blockNativeValue += tx.value;
      }

      // Contract creation.
      const createdContract = receipt?.contractAddress ? receipt.contractAddress.toLowerCase() : null;
      if (createdContract) {
        deployments++;
        contractCreations.push({
          address: createdContract,
          creator: from,
          txHash: tx.hash.toLowerCase(),
          blockNumber: block.number,
          ts,
          bytecodeHash: null,
          isProxy: 0,
          implementation: null,
        });
      }

      const category = this.classify({ to, createdContract, data: tx.data, value: tx.value, txTokenTransfers });
      const fee = this.computeFee(receipt);

      transactions.push({
        hash: tx.hash.toLowerCase(),
        blockNumber: block.number,
        blockHash: block.hash || null,
        ts,
        txIndex: tx.index,
        from,
        to,
        createdContract,
        nonce: tx.nonce,
        value: tx.value.toString(),
        gas: tx.gasLimit.toString(),
        gasPrice: tx.gasPrice != null ? tx.gasPrice.toString() : null,
        maxFee: tx.maxFeePerGas != null ? tx.maxFeePerGas.toString() : null,
        maxPriorityFee: tx.maxPriorityFeePerGas != null ? tx.maxPriorityFeePerGas.toString() : null,
        txType: tx.type,
        input: tx.data,
        methodSelector: to && tx.data !== "0x" ? selector : null,
        methodName,
        status,
        gasUsed: receipt && receipt.gasUsed != null ? receipt.gasUsed.toString() : null,
        effectiveGasPrice: receipt?.effectiveGasPrice != null ? receipt.effectiveGasPrice.toString() : null,
        fee,
        logCount: receipt?.logs.length ?? 0,
        tokenTransferCount: txTokenTransfers,
        category,
        error: null,
      });
    }

    const storedBlock: StoredBlock = {
      number: block.number,
      hash: (block.hash || "").toLowerCase(),
      parentHash: block.parentHash ? block.parentHash.toLowerCase() : null,
      ts,
      miner: block.miner ? block.miner.toLowerCase() : null,
      gasUsed: block.gasUsed.toString(),
      gasLimit: block.gasLimit.toString(),
      baseFee: block.baseFeePerGas != null ? block.baseFeePerGas.toString() : null,
      txCount: block.transactions.length,
      nativeValue: blockNativeValue.toString(),
      tokenTransferCount: blockTokenTransfers,
      contractDeployments: deployments,
      failedTxCount: failedTx,
      indexedAt: Math.floor(Date.now() / 1000),
    };

    return {
      block: storedBlock,
      transactions,
      logs,
      tokenTransfers,
      nftTransfers,
      nft1155Transfers,
      nativeTransfers,
      contractCreations,
    };
  }

  private classify(args: {
    to: string | null;
    createdContract: string | null;
    data: string;
    value: bigint;
    txTokenTransfers: number;
  }): string {
    if (args.createdContract) return "CONTRACT_CREATION";
    if (args.txTokenTransfers > 0) return "TOKEN_TRANSFER";
    if (args.data && args.data !== "0x") return "CONTRACT_CALL";
    if (args.value > 0n) return "NATIVE_TRANSFER";
    return "OTHER";
  }

  private computeFee(receipt: RpcReceipt | undefined): string | null {
    if (!receipt || receipt.effectiveGasPrice == null || receipt.gasUsed == null) return null;
    try {
      return (receipt.gasUsed * receipt.effectiveGasPrice).toString();
    } catch {
      return null;
    }
  }

  /**
   * Background loop that resolves bytecode hash / proxy status for newly created
   * contracts. Kept OFF the block-ingestion hot path so contract-creation blocks
   * don't stall the watermark on extra `getCode` round trips.
   */
  private async enrichLoop(): Promise<void> {
    await this.sleep(3000);
    while (this.running) {
      try {
        const resolved = await this.enrichPendingContracts();
        await this.sleep(resolved > 0 ? 250 : 5000);
      } catch (err) {
        this.logger.debug("Contract enrichment pass failed; backing off", {
          error: err instanceof Error ? err.message : String(err),
        });
        await this.sleep(5000);
      }
    }
  }

  private async enrichPendingContracts(): Promise<number> {
    if (!this.config.resolveBytecode || typeof this.client.getCode !== "function") return 0;
    const pending = await this.repos.contractCreations.unresolved(CONTRACT_ENRICH_BATCH);
    if (pending.length === 0) return 0;

    const getCode = this.client.getCode.bind(this.client);
    await mapWithConcurrency(pending, this.config.receiptConcurrency, async (cc) => {
      try {
        const code = await getCode(cc.address);
        const impl = detectMinimalProxy(code);
        // Store "" for empty/self-destructed code so the row is marked resolved
        // and not rescanned every pass.
        const hash = bytecodeHash(code) ?? "";
        await this.repos.contractCreations.setResolved(cc.address, hash, impl ? 1 : 0, impl);
      } catch {
        /* best-effort — leave unresolved so a later pass retries */
      }
    });
    return pending.length;
  }

  /**
   * Persist a whole window of decoded blocks with ONE bulk write per table.
   * Rows are concatenated across blocks and address stats are aggregated in
   * memory (min/max seen, summed counts) so each address yields exactly one
   * row — required because a single INSERT ... ON CONFLICT cannot touch the same
   * conflict target twice. Must run inside {@link IExplorerRepositories.transaction}.
   *
   * Returns the block numbers that were genuinely NEW (ascending). Additive
   * address_stats counters and ERC-20 balance deltas are computed ONLY from
   * those blocks: they land in the same transaction that first inserts the
   * block's row, and blocks are never pruned, so re-ingesting an
   * already-indexed block (address backfill, crash replay, a heal racing the
   * live tail, a reorg replacement, a re-walk after the pruner deleted its
   * transfer rows) can never double-count. The row tables themselves still
   * upsert for every block within retention — re-ingest is how
   * receipt-fidelity fields (status/gasUsed/failed_tx_count) heal — only the
   * additive effects are gated.
   *
   * Retention (Explorer Plan A PR-2): a block's rows of a history table are
   * not stored when the block is past that table's retention, i.e. its number
   * is below the table's floor or its ts below the cutoff the floor was
   * published with (amendment A9; retentionFloors.ts), read once inside this
   * transaction. Those are exactly the rows today's pruner would delete at its
   * next pass, so writing them was pure churn; nothing else changes for the
   * block. Its blocks row, address_stats, NFT, contract-creation and ERC-20
   * balance effects never depended on its rows being stored and are applied
   * exactly as before. Nest Maps edges did depend on it — every edge path
   * (the sweep, the heal and history hooks, AddressBackfiller) aggregates
   * stored rows — so for a NEW block the edges of its unstored rows are
   * applied here, in the same transaction (relationshipDeltas.ts). A row is
   * either stored or not, never both, so each is counted exactly once; an
   * already-indexed block applies none, as before. On the SQLite rollback
   * store, and on Postgres before the pruner first publishes, every floor is 0
   * and nothing is skipped. `tally` receives what this window left out.
   */
  private async persistWindow(
    repos: IExplorerRepositories,
    blocks: DecodedBlock[],
    tally: RetentionWriteTally = emptyTally(),
  ): Promise<number[]> {
    if (blocks.length === 0) return [];

    const allBlocks: StoredBlock[] = [];
    const allTxs: StoredTransaction[] = [];
    const allLogs: StoredLog[] = [];
    const allTransfers: StoredTokenTransfer[] = [];
    const allNft: StoredNftTransfer[] = [];
    const allNft1155: StoredNft1155Transfer[] = [];
    const allNative: StoredNativeTransfer[] = [];
    const allCc: StoredContractCreation[] = [];
    // Rows of new blocks past retention, whose Nest Maps edges apply inline.
    const unstoredTxs: StoredTransaction[] = [];
    const unstoredTransfers: StoredTokenTransfer[] = [];

    interface Touch {
      firstTs: number;
      lastTs: number;
      firstBlock: number;
      lastBlock: number;
      sent: number;
      recv: number;
      isContract: boolean;
      created: number;
    }
    const touches = new Map<string, Touch>();
    const seen = (addr: string | null, ts: number, block: number): Touch | undefined => {
      if (!addr) return undefined;
      const a = addr.toLowerCase();
      let cur = touches.get(a);
      if (!cur) {
        cur = { firstTs: ts, lastTs: ts, firstBlock: block, lastBlock: block, sent: 0, recv: 0, isContract: false, created: 0 };
        touches.set(a, cur);
      } else {
        if (ts < cur.firstTs) cur.firstTs = ts;
        if (ts > cur.lastTs) cur.lastTs = ts;
        if (block < cur.firstBlock) cur.firstBlock = block;
        if (block > cur.lastBlock) cur.lastBlock = block;
      }
      return cur;
    };

    for (const d of blocks) {
      allBlocks.push(d.block);
      for (const n of d.nftTransfers) allNft.push(n);
      for (const n of d.nft1155Transfers) allNft1155.push(n);
      for (const cc of d.contractCreations) allCc.push(cc);
    }

    // Blocks first: the returned novelty set gates the additive counters below.
    // A block whose row already existed had its counters applied by the
    // transaction that first inserted it — deriving them again from the decoded
    // content would inflate sent/recv/created_contracts permanently.
    const novel = new Set(await repos.blocks.upsertMany(allBlocks));

    // Which rows to store. One meta read; zeros (store everything) on SQLite
    // and until the pruner publishes.
    const retention = await repos.retention.readForWrite();
    const past = (t: ExplorerHistoryTable, d: DecodedBlock): boolean =>
      d.block.number < retention.floors[t] || d.block.ts < retention.cutoffs[t];
    for (const d of blocks) {
      const isNew = novel.has(d.block.number);
      if (past("transactions", d)) {
        tally.transactions += d.transactions.length;
        if (isNew) for (const tx of d.transactions) unstoredTxs.push(tx);
      } else {
        for (const tx of d.transactions) allTxs.push(tx);
      }
      if (past("logs", d)) tally.logs += d.logs.length;
      else for (const l of d.logs) allLogs.push(l);
      if (past("token_transfers", d)) {
        tally.tokenTransfers += d.tokenTransfers.length;
        if (isNew) for (const t of d.tokenTransfers) unstoredTransfers.push(t);
      } else {
        for (const t of d.tokenTransfers) allTransfers.push(t);
      }
      if (past("native_transfers", d)) tally.nativeTransfers += d.nativeTransfers.length;
      else for (const nt of d.nativeTransfers) allNative.push(nt);
    }

    for (const d of blocks) {
      if (!novel.has(d.block.number)) continue;
      const ts = d.block.ts;
      const bn = d.block.number;
      for (const tx of d.transactions) {
        const from = seen(tx.from, ts, bn);
        if (from) from.sent += 1;
        const to = seen(tx.to, ts, bn);
        if (to) to.recv += 1;
      }
      for (const cc of d.contractCreations) {
        const created = seen(cc.address, ts, bn);
        if (created) created.isContract = true;
        const creator = seen(cc.creator, ts, bn);
        if (creator) creator.created += 1;
      }
    }
    const balanceDeltas = await this.balanceDeltasFor(repos, blocks, novel);
    // The edges every aggregation path would have counted had these rows been
    // stored: the same per-(src, dst) arithmetic RelationshipAggregator applies
    // to stored rows, over this window's unstored rows of new blocks.
    let inlineEdges: AddressRelationship[] = [];
    if (this.config.relationshipEdges && (unstoredTxs.length > 0 || unstoredTransfers.length > 0)) {
      const edges = new RelationshipDeltaAccumulator();
      edges.addTxAggs(aggregateTxRows(unstoredTxs));
      edges.addTransferAggs(aggregateTransferRows(unstoredTransfers));
      inlineEdges = edges.toArray();
      tally.inlineEdges += inlineEdges.length;
    }

    await repos.transactions.upsertMany(allTxs);
    await repos.logs.insertMany(allLogs);
    await repos.tokenTransfers.insertMany(allTransfers);
    if (balanceDeltas.length > 0) await repos.tokenTransfers.applyBalanceDeltas(balanceDeltas);
    await repos.nft.upsertTransfers(allNft);
    const res1155 = await repos.nft.upsert1155Transfers(allNft1155);
    if (res1155.negativeBalances > 0) {
      // The live path is forward-ordered, so a negative additive balance here
      // means genuinely bad transfer data (a contract moving more than it
      // minted). Never a throw — the raw sum is stored and reads clamp it.
      this.logger.warn("ERC-1155 balance(s) driven negative by ingested transfers", {
        balances: res1155.negativeBalances,
      });
    }
    await repos.nativeTransfers.insertMany(allNative);
    await repos.contractCreations.upsertMany(allCc);
    await repos.addresses.touchMany(
      [...touches.entries()].map(([address, v]) => ({
        address,
        ts: v.firstTs,
        lastTs: v.lastTs,
        block: v.firstBlock,
        lastBlock: v.lastBlock,
        sent: v.sent,
        recv: v.recv,
        isContract: v.isContract,
        createdContracts: v.created,
      })),
    );
    // Last, after every other table (each writer sorts by its own key, and
    // all windows take their locks in this one table order).
    if (inlineEdges.length > 0) await repos.relationships.applyDeltas(inlineEdges);
    return [...novel].sort((a, b) => a - b);
  }

  /**
   * ERC-20 balance deltas for a window, keyed on BLOCK novelty (Explorer Plan
   * A PR-0): the decoded transfers of exactly the blocks whose blocks row this
   * transaction inserted, at or above the frozen delta floor (deltaFloor.ts).
   *
   * Storage-independent on purpose. The old key was token_transfers PK
   * novelty gated on balances:covered_from: a never-ingested block healed
   * after its ts fell below that line inserted its transfers but dropped
   * their deltas, and a block re-ingested while the pruner was mid-drain (its
   * rows deleted, the line not yet advanced) applied them twice. A blocks row
   * is never deleted and is written only here, in the same transaction as the
   * deltas, so each block feeds balances at most once, crash or race.
   *
   * Within the window each block number counts once and each (tx_hash,
   * log_index) once — the dedupe the token_transfers primary key used to give
   * for free. The floor is read inside the transaction, and only when a novel
   * block carries transfers (the read the covered_from gate used to cost).
   */
  private async balanceDeltasFor(
    repos: IExplorerRepositories,
    blocks: DecodedBlock[],
    novel: ReadonlySet<number>,
  ): Promise<BalanceDelta[]> {
    const candidates = blocks.filter((d) => novel.has(d.block.number) && d.tokenTransfers.length > 0);
    if (candidates.length === 0) return [];
    const floor = (await readDeltaFloor(repos)) ?? (await this.seedDeltaFloorLate(repos));
    const deltas = new BalanceDeltaAccumulator();
    const countedBlocks = new Set<number>();
    const countedTransfers = new Set<string>();
    for (const d of candidates) {
      const n = d.block.number;
      if (n < floor || countedBlocks.has(n)) continue;
      countedBlocks.add(n);
      for (const t of d.tokenTransfers) {
        const key = `${t.txHash}:${t.logIndex}`;
        if (countedTransfers.has(key)) continue;
        countedTransfers.add(key);
        deltas.addTransfer(t);
      }
    }
    return deltas.toSortedArray();
  }

  /**
   * The boot seed (Application.initExplorerStore) did not store a floor —
   * it failed, or this store never booted through it (tests, one-off tools).
   * Seed it here, inside the window transaction, from the same rule; the
   * insert-if-absent write makes concurrent windows agree on one value.
   */
  private async seedDeltaFloorLate(repos: IExplorerRepositories): Promise<number> {
    const seed = await ensureDeltaFloor(repos);
    if (seed.seeded) {
      this.logger.warn(`ERC-20 delta floor seeded D=${seed.block} inside a window transaction (no boot seed)`, {
        ...seed.inputs,
      });
    }
    return seed.block;
  }

  private sleep(ms: number): Promise<void> {
    return this.background.sleep(ms);
  }

  private historySleep(ms: number): Promise<void> {
    return this.background.sleep(ms);
  }
}
