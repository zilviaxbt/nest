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
 * A buffered swap plus the pair orientation it was decoded against. Carried
 * through the flush so the archive side does not need a second pair read.
 */
interface PendingSwap {
  swap: Swap;
  baseIsToken0: boolean;
}

/**
 * SwapIndexer — records every trade and its computed value, for both Uniswap V2
 * and V3 pools. Buffers swaps per log batch and flushes in one transaction.
 */
export class SwapIndexer implements IEventHandler, ILifecycle {
  public readonly name = "SwapIndexer";
  public readonly events = ["Swap"] as const;
  private readonly logger: ILogger;
  private readonly wnative: string;
  private pending: PendingSwap[] = [];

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
    // Trails `logger` so existing wiring keeps compiling; without it every pool
    // is treated as base=token0, which inverts the side of WETH-as-token0 pools.
    wrappedNative = "",
  ) {
    this.logger = logger.child("swap-indexer");
    this.wnative = wrappedNative.toLowerCase();
  }

  public async start(): Promise<void> {
    // Refuse to run rather than warn. Without a wrapped native every pool falls
    // back to base=token0, which inverts buy/sell on every WETH-as-token0 pool —
    // about 89% of trades here. Nothing downstream can detect that, because the
    // rows it writes are well-formed and merely wrong, so a warning in a log is
    // not a sufficient guard: it already let ~1M mis-sided rows accumulate.
    if (!this.wnative) {
      throw new Error(
        "SwapIndexer cannot start without a wrapped native address: buy/sell " +
          "would be inverted on every pool holding it as token0. " +
          "Set WRAPPED_NATIVE_ADDRESS.",
      );
    }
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
      swap: {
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
      },
      baseIsToken0: this.baseIsToken0(pair.token0, pair.token1),
    });
  }

  public async flush(): Promise<void> {
    if (this.pending.length === 0) return;
    const pending = this.pending;
    this.pending = [];
    const batch = pending.map((p) => p.swap);
    await this.swaps.insertMany(batch);
    await this.candleRollup.applyMany(batch);
    await this.volumeRollup.applyMany(batch);
    await this.traderRollup.applyMany(batch);
    await this.swapArchive.insertMany(this.toArchive(pending));
    this.metrics?.recordSwapsIngested?.(batch.length);
  }

  private toArchive(pending: PendingSwap[]): ArchivedSwap[] {
    const out: ArchivedSwap[] = [];
    for (const { swap, baseIsToken0 } of pending) {
      const trader = (swap.recipient || swap.sender || "").toLowerCase();
      if (!trader) continue;
      // Same orientation as the trader rollup: base leaving the pool is a buy.
      // V3's signed amounts are already normalized into In/Out by `v3Amounts`.
      const baseOut = Number(baseIsToken0 ? swap.amount0Out : swap.amount1Out);
      const side = baseOut > 0 ? "buy" : "sell";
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

  /** The non-WETH side is the "base", matching TraderRollupService/AnalyticsService. */
  private baseIsToken0(token0: string, token1: string): boolean {
    if (token1 === this.wnative) return true;
    if (token0 === this.wnative) return false;
    return true;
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
