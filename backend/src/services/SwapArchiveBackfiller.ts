import type {
  ArchivedSwap,
  ArchivedSwapKey,
  IBackfillTracker,
  IChainClient,
  ILifecycle,
  ILogger,
  IMetaRepository,
  IPairRepository,
  ISwapArchiveRepository,
  ISwapRepository,
  ITraderStatsRepository,
} from "../interfaces";
import type { LogDecoderService } from "../indexer/LogDecoderService";
import {
  isDexHistoryBackfillComplete,
  waitWhileDexLiveLagHigh,
} from "../indexer/dexLivePriority";
import type { DecodedEvent, Pair, Swap } from "../types";
import { BackgroundWork } from "../lifecycle/BackgroundWork";
import { mapWithConcurrency } from "../utils/concurrency";
import { TraderRollupService } from "./TraderRollupService";

export const META_SWAP_ARCHIVE_BACKFILLED = "swapArchiveBackfilled";
export const META_SWAP_ARCHIVE_FLOOR = "swapArchiveBackfillFloor";
/**
 * Phase A checkpoint: the hot `swaps` rows have been archived + rolled up once.
 * Without it every restart re-walked up to 5000 hot swaps per pair — harmless
 * for the archive (PK dedupe) but pure waste, and it kept the completion flag
 * unreachable: the flag needed BOTH phases to finish inside one process
 * lifetime, which a genesis-to-head Phase B walk almost never managed.
 */
export const META_SWAP_ARCHIVE_HOT_DONE = "swapArchiveHotPhaseDone";

const V2_SWAP_TOPIC =
  "0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822";
const V3_SWAP_TOPIC =
  "0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67";

/**
 * Seeds the permanent swap_archive (and trader rollup) from:
 *  1) existing hot `swaps` rows (cheap, no RPC)
 *  2) a targeted eth_getLogs walk by Swap topic across known pairs (historical)
 *
 * Phase B waits until DEX LogPoller history has reached its floor, and yields
 * whenever live lag is high so it never races the live tail for RPC.
 *
 * Both phases feed the ADDITIVE pair_trader_stats rollup only the rows the
 * archive insert reported as genuinely new (the SwapIndexer idiom): the hot
 * window overlaps what the live indexer already rolled up, and every restart
 * re-walks it — feeding unfiltered rows inflated trader volume on each boot.
 * Progress is checkpointed per phase (hot-done flag + Phase B floor), so a
 * restart resumes where it died and the completion flag is reachable across
 * process lifetimes instead of demanding one flawless genesis-to-head run.
 */
export class SwapArchiveBackfiller implements ILifecycle {
  private readonly logger: ILogger;
  private readonly traderRollup: TraderRollupService;
  private readonly wnative: string;
  /**
   * Cancellation flag, not a started flag — `stop()` clears it to abandon a run
   * mid-flight. It starts true so `run()` is a self-contained pass that can be
   * driven directly under test without going through `start()`.
   */
  private running = true;
  /** The run, for stop() to wait on. */
  private readonly background = new BackgroundWork();

  constructor(
    private readonly client: IChainClient,
    private readonly decoder: LogDecoderService,
    private readonly swaps: ISwapRepository,
    private readonly archive: ISwapArchiveRepository,
    traderStats: ITraderStatsRepository,
    private readonly pairs: IPairRepository,
    private readonly meta: IMetaRepository,
    wrappedNative: string,
    private readonly backfillBlocks: number,
    /** Parallel block-timestamp fetches per Phase B chunk (TIMESTAMP_CONCURRENCY). */
    private readonly timestampConcurrency: number,
    logger: ILogger,
    private readonly tracker?: IBackfillTracker,
  ) {
    this.logger = logger.child("swap-archive-backfill");
    this.wnative = wrappedNative.toLowerCase();
    this.traderRollup = new TraderRollupService(traderStats, pairs, wrappedNative);
  }

  public async start(): Promise<void> {
    if ((await this.meta.get(META_SWAP_ARCHIVE_BACKFILLED)) === "1") {
      this.tracker?.markComplete("swap-archive");
      this.logger.info("Skipped — swap archive already backfilled");
      return;
    }
    this.running = true;
    this.background.reset();
    void this.background.track(this.run());
  }

  /** Resolves once the run has stopped at its next pair or chunk (checkpoints cover finished ones). */
  public async stop(): Promise<void> {
    this.running = false;
    await this.background.settle();
  }

  /** One full backfill pass (both phases). Public so tests can drive it directly. */
  public async run(): Promise<void> {
    try {
      let archived = 0;
      if ((await this.meta.get(META_SWAP_ARCHIVE_HOT_DONE)) === "1") {
        // Checkpointed on an earlier boot — go straight to the log walk.
        this.tracker?.start("swap-archive", 1, "hot swaps already applied");
        this.logger.info("Skipping hot-swap phase — already applied");
      } else {
        // Wait for ingest after a store cutover instead of archiving nothing.
        let pairAddrs = await this.swaps.distinctPairs();
        while (this.running && pairAddrs.length === 0) {
          this.logger.info("Waiting for swaps before swap-archive backfill");
          this.tracker?.update("swap-archive", { status: "pending", detail: "Waiting for swaps" });
          await this.background.sleep(30_000);
          if (!this.running) return;
          pairAddrs = await this.swaps.distinctPairs();
        }
        if (!this.running) return;

        this.tracker?.start(
          "swap-archive",
          Math.max(1, pairAddrs.length),
          `hot swaps · ${pairAddrs.length} pairs`,
        );

        for (let i = 0; i < pairAddrs.length; i++) {
          if (!this.running) return;
          const pair = pairAddrs[i];
          const pairRow = await this.pairs.get(pair);
          const rows = await this.swaps.recentByPair(pair, 5000);
          const mapped = rows
            .map((s) => this.toArchived(s, pairRow))
            .filter((r): r is ArchivedSwap => r != null);
          // Only rows the archive did not already hold feed the rollup: the
          // hot window is exactly what the live SwapIndexer rolled up as it
          // ingested, so on every boot but the very first, most of `rows` is
          // already counted — re-applying them inflated pair_trader_stats a
          // little more on every restart.
          const fresh = this.freshKeySet(await this.archive.insertMany(mapped));
          await this.traderRollup.applyMany(
            rows.filter((s) => fresh.has(`${s.txHash}:${s.logIndex}`)),
          );
          archived += fresh.size;
          this.tracker?.update("swap-archive", {
            current: i + 1,
            progressPercent: ((i + 1) / Math.max(1, pairAddrs.length)) * 40,
            detail: `hot · ${archived.toLocaleString()} archived`,
          });
          await new Promise((r) => setImmediate(r));
        }
        await this.meta.set(META_SWAP_ARCHIVE_HOT_DONE, "1");
      }

      // Phase B: eth_getLogs for history beyond the hot window. Wait until the
      // DEX poller history floor is caught up so we don't run a second Swap
      // getLogs walker in parallel with LogPoller.backfillLoop.
      this.tracker?.update("swap-archive", {
        status: "pending",
        detail: "Waiting for DEX history floor before log walk",
      });
      while (this.running) {
        const headForGate = await this.client.getBlockNumber();
        if (await isDexHistoryBackfillComplete(this.meta, headForGate, this.backfillBlocks)) break;
        this.logger.info("Swap-archive Phase B waiting for DEX history backfill", {
          backfillBlocks: this.backfillBlocks,
        });
        await this.background.sleep(15_000);
      }
      if (!this.running) return;

      const head = await this.client.getBlockNumber();
      const allPairs = await this.pairs.list(50_000);
      const addresses = allPairs.map((p) => p.address);
      // Kept in memory so each log's side can be oriented without a pair read.
      const pairByAddress = new Map(allPairs.map((p) => [p.address, p]));
      let floor = (await this.meta.getNumber(META_SWAP_ARCHIVE_FLOOR)) ?? 0;
      const chunk = 2_000;
      const startFloor = floor;
      const span = Math.max(1, head - startFloor);
      this.logger.info("Starting swap-archive Phase B (eth_getLogs)", {
        floor,
        head,
        pairs: addresses.length,
      });

      while (this.running && floor < head && addresses.length > 0) {
        const ok = await waitWhileDexLiveLagHigh(
          () => this.running,
          this.client,
          this.meta,
          this.logger,
          5_000,
          "Swap-archive Phase B",
          (ms) => this.background.sleep(ms),
        );
        if (!ok) return;

        const to = Math.min(head, floor + chunk - 1);
        // Cap address filter size — providers reject huge address lists.
        const addrFilter = addresses.length <= 80 ? addresses : undefined;
        const logs = await this.client.getLogs({
          fromBlock: floor,
          toBlock: to,
          address: addrFilter,
          topics: [[V2_SWAP_TOPIC, V3_SWAP_TOPIC]],
        });

        // Decode first so the chunk's distinct blocks are known up front.
        const decodedLogs: Array<{ addr: string; pairRow: Pair; decoded: DecodedEvent }> = [];
        for (const log of logs) {
          const addr = log.address.toLowerCase();
          const pairRow = pairByAddress.get(addr);
          if (!pairRow) continue;
          const decoded = this.decoder.decode(log);
          if (!decoded || decoded.event !== "Swap") continue;
          decodedLogs.push({ addr, pairRow, decoded });
        }

        // Resolve every distinct block timestamp for the chunk in parallel.
        // Serially awaiting per block meant up to `chunk` (2000) paced RPCs
        // (~a minute) per chunk on this sub-second-block chain — for a walk
        // that starts at genesis. The chain client already caches timestamps
        // and coalesces concurrent misses, so repeat blocks are free and no
        // extra cache is kept here. Timestamps stay EXACT rather than
        // interpolated: these rows seed the permanent archive, and on the
        // self-hosted post-cutover node the extra calls cost nothing.
        const blocks = [...new Set(decodedLogs.map((d) => d.decoded.block))];
        const tsByBlock = new Map<number, number>();
        await mapWithConcurrency(blocks, this.timestampConcurrency, async (block) => {
          // Deliberately NOT caught: a block that exists always has a timestamp,
          // so a post-retry failure here is an RPC outage, not bad data. Skipping
          // would punch a permanent, silent hole in the archive; throwing lands
          // in the outer catch, the floor does not advance past this chunk, and
          // the next pass retries it. Completeness beats liveness for a
          // permanent-archive fill.
          tsByBlock.set(block, await this.client.getBlockTimestamp(block));
        });

        const batch: ArchivedSwap[] = [];
        const swaps: Swap[] = [];

        for (const { addr, pairRow, decoded } of decodedLogs) {
          const ts = tsByBlock.get(decoded.block);
          if (ts == null) continue; // unreachable: a resolve failure fails the chunk

          const isV3 = decoded.abi === "UniswapV3Pool";
          let amount0In = "0",
            amount1In = "0",
            amount0Out = "0",
            amount1Out = "0";
          if (isV3) {
            const a0 = BigInt(String(decoded.args.amount0 ?? "0"));
            const a1 = BigInt(String(decoded.args.amount1 ?? "0"));
            amount0In = a0 > 0n ? a0.toString() : "0";
            amount0Out = a0 < 0n ? (-a0).toString() : "0";
            amount1In = a1 > 0n ? a1.toString() : "0";
            amount1Out = a1 < 0n ? (-a1).toString() : "0";
          } else {
            amount0In = String(decoded.args.amount0In ?? "0");
            amount1In = String(decoded.args.amount1In ?? "0");
            amount0Out = String(decoded.args.amount0Out ?? "0");
            amount1Out = String(decoded.args.amount1Out ?? "0");
          }

          const swap: Swap = {
            id: `${decoded.block}-${decoded.logIndex}`,
            pair: addr,
            block: decoded.block,
            ts,
            txHash: decoded.txHash,
            logIndex: decoded.logIndex,
            sender: String(decoded.args.sender ?? ""),
            recipient: String(decoded.args.recipient ?? decoded.args.to ?? ""),
            amount0In,
            amount1In,
            amount0Out,
            amount1Out,
            price: null,
            priceUsd: null,
            amountNative: null,
            amountUsd: null,
          };
          const arch = this.toArchived(swap, pairRow);
          if (arch) {
            batch.push(arch);
            swaps.push(swap);
          }
        }

        if (batch.length > 0) {
          // Same fresh-only gating as Phase A: the walk overlaps the hot window
          // (and any earlier partial walk), and only genuinely-new archive rows
          // may feed the additive rollup.
          const fresh = this.freshKeySet(await this.archive.insertMany(batch));
          await this.traderRollup.applyMany(
            swaps.filter((s) => fresh.has(`${s.txHash}:${s.logIndex}`)),
          );
          archived += fresh.size;
        }

        floor = to + 1;
        await this.meta.setNumber(META_SWAP_ARCHIVE_FLOOR, floor);
        this.tracker?.update("swap-archive", {
          current: floor,
          total: head,
          progressPercent: 40 + ((floor - startFloor) / span) * 60,
          detail: `logs · block ${floor}/${head} · ${archived.toLocaleString()} archived`,
        });
        await new Promise((r) => setImmediate(r));
      }

      // A stop() mid-walk exits the loop with the floor short of head; the
      // per-phase checkpoints above mean the next boot resumes right there, so
      // completion must not be claimed for it.
      if (!this.running) return;
      await this.meta.set(META_SWAP_ARCHIVE_BACKFILLED, "1");
      this.tracker?.complete("swap-archive", `${archived.toLocaleString()} archived swaps`);
      this.logger.info("Swap archive backfill complete", { archived, head });
    } catch (err) {
      this.tracker?.fail("swap-archive", err instanceof Error ? err.message : String(err));
      this.logger.error("Swap archive backfill failed (will retry on next restart)", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** Composite `${txHash}:${logIndex}` lookup from insertMany's new-row report. */
  private freshKeySet(keys: ArchivedSwapKey[]): Set<string> {
    return new Set(keys.map((k) => `${k.txHash}:${k.logIndex}`));
  }

  /** Archive row for a swap, or null when its pool/trader is unknown. */
  private toArchived(swap: Swap, pair: Pair | undefined): ArchivedSwap | null {
    const trader = (swap.recipient || swap.sender || "").toLowerCase();
    if (!trader || !pair) return null;
    // Same orientation as the trader rollup: base leaving the pool is a buy.
    // V3's signed amounts are normalized into In/Out before this point.
    const baseIsToken0 = this.baseIsToken0(pair.token0, pair.token1);
    const baseOut = Number(baseIsToken0 ? swap.amount0Out : swap.amount1Out);
    const side = baseOut > 0 ? "buy" : "sell";
    return {
      txHash: swap.txHash,
      logIndex: swap.logIndex,
      pair: swap.pair.toLowerCase(),
      trader,
      side,
      amountUsd: swap.amountUsd,
      amountNative: swap.amountNative,
      priceUsd: swap.priceUsd,
      ts: swap.ts,
      block: swap.block,
    };
  }

  /** The non-WETH side is the "base", matching {@link TraderRollupService}. */
  private baseIsToken0(token0: string, token1: string): boolean {
    if (token1 === this.wnative) return true;
    if (token0 === this.wnative) return false;
    return true;
  }
}
