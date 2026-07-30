import type {
  ArchivedSwap,
  IEventHandler,
  ILifecycle,
  ILogger,
  IMetrics,
  IPairRepository,
  ISwapArchiveRepository,
  ISwapRepository,
} from "../../interfaces";
import type { CandleRollupService } from "../../services/CandleRollupService";
import type { TraderRollupService } from "../../services/TraderRollupService";
import type { VolumeRollupService } from "../../services/VolumeRollupService";
import type { PairService } from "../../services";
import type { PriceService } from "../../pricing";
import type { DecodedEvent, Swap } from "../../types";

/** ABI name the registry assigns to Uniswap V3 pool logs. */
const V3_ABI = "UniswapV3Pool";

/** Directional amounts as the V2 `amountXIn/Out` convention. */
interface Directional {
  amount0In: string;
  amount1In: string;
  amount0Out: string;
  amount1Out: string;
}

/**
 * SwapIndexer — records every trade and its computed value, for both Uniswap V2
 * and V3 pools. Buffers swaps per log batch and flushes in one transaction.
 */
export class SwapIndexer implements IEventHandler, ILifecycle {
  public readonly name = "SwapIndexer";
  public readonly events = ["Swap"] as const;
  private readonly logger: ILogger;
  private pending: Swap[] = [];

  constructor(
    private readonly pairService: PairService,
    private readonly priceService: PriceService,
    private readonly swaps: ISwapRepository,
    private readonly pairs: IPairRepository,
    private readonly candleRollup: CandleRollupService,
    private readonly volumeRollup: VolumeRollupService,
    private readonly traderRollup: TraderRollupService,
    private readonly swapArchive: ISwapArchiveRepository,
    private readonly metrics: IMetrics | undefined,
    logger: ILogger,
  ) {
    this.logger = logger.child("swap-indexer");
  }

  public async start(): Promise<void> {
    this.logger.info("started", { events: this.events });
  }

  public async stop(): Promise<void> {
    await this.flush();
  }

  public async handleEvent(event: DecodedEvent): Promise<void> {
    const pair = await this.pairService.ensure(event.contract, event.block, event.ts);
    if (!pair) return;

    const isV3 = event.abi === V3_ABI;
    const amounts = isV3 ? this.v3Amounts(event) : this.v2Amounts(event);

    if (isV3 && event.args.sqrtPriceX96 !== undefined && event.args.sqrtPriceX96 !== null) {
      await this.pairs.updateSqrtPrice(
        pair.address,
        String(event.args.sqrtPriceX96),
        event.block,
        event.ts,
      );
    }

    const valuation = await this.priceService.valueSwap(
      pair,
      amounts.amount0In,
      amounts.amount1In,
      amounts.amount0Out,
      amounts.amount1Out,
    );

    this.pending.push({
      id: `${event.block}-${event.logIndex}`,
      pair: pair.address,
      block: event.block,
      ts: event.ts,
      txHash: event.txHash,
      logIndex: event.logIndex,
      sender: String(event.args.sender ?? ""),
      recipient: String(event.args.recipient ?? event.args.to ?? ""),
      amount0In: amounts.amount0In,
      amount1In: amounts.amount1In,
      amount0Out: amounts.amount0Out,
      amount1Out: amounts.amount1Out,
      price: valuation.price,
      priceUsd: valuation.priceUsd,
      amountNative: valuation.amountNative,
      amountUsd: valuation.amountUsd,
    });
  }

  public async flush(): Promise<void> {
    if (this.pending.length === 0) return;
    const batch = this.pending;
    this.pending = [];
    await this.swaps.insertMany(batch);
    await this.candleRollup.applyMany(batch);
    await this.volumeRollup.applyMany(batch);
    await this.traderRollup.applyMany(batch);
    await this.swapArchive.insertMany(this.toArchive(batch));
    this.metrics?.recordSwapsIngested?.(batch.length);
  }

  private toArchive(swaps: Swap[]): ArchivedSwap[] {
    const out: ArchivedSwap[] = [];
    for (const swap of swaps) {
      const trader = (swap.recipient || swap.sender || "").toLowerCase();
      if (!trader) continue;
      // Coarse side; refined orientation lives in the trader rollup.
      const side =
        Number(swap.amount0Out) > 0 || Number(swap.amount1Out) > 0 ? "buy" : "sell";
      out.push({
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
      });
    }
    return out;
  }

  private v2Amounts(event: DecodedEvent): Directional {
    return {
      amount0In: String(event.args.amount0In ?? "0"),
      amount1In: String(event.args.amount1In ?? "0"),
      amount0Out: String(event.args.amount0Out ?? "0"),
      amount1Out: String(event.args.amount1Out ?? "0"),
    };
  }

  private v3Amounts(event: DecodedEvent): Directional {
    const a0 = this.toBigInt(event.args.amount0);
    const a1 = this.toBigInt(event.args.amount1);
    return {
      amount0In: a0 > 0n ? a0.toString() : "0",
      amount0Out: a0 < 0n ? (-a0).toString() : "0",
      amount1In: a1 > 0n ? a1.toString() : "0",
      amount1Out: a1 < 0n ? (-a1).toString() : "0",
    };
  }

  private toBigInt(value: unknown): bigint {
    try {
      return BigInt(String(value ?? "0"));
    } catch {
      return 0n;
    }
  }
}
