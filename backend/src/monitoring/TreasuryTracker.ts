import type { Contracts } from "../chain/Contracts";
import type { IChainClient, ILifecycle, ILogger } from "../interfaces";
import { BackgroundWork } from "../lifecycle/BackgroundWork";
import type { PriceService } from "../pricing";
import type { TreasuryConfig } from "../types";
import { rawToNumber } from "../utils/decimal";
import type { TreasuryAssetMetrics, TreasuryMetrics } from "./types";

/** First poll runs shortly after boot so the dashboard isn't empty. */
const FIRST_POLL_DELAY_MS = 8_000;

function emptyAsset(symbol: string): TreasuryAssetMetrics {
  return { symbol, balance: 0, balanceRaw: "0", priceUsd: null, valueUsd: null };
}

/**
 * Periodically reads the treasury wallet's native (ETH) and $NEST balances from
 * chain and values them in USD, caching the result so the dashboard's frequent
 * snapshot polling never triggers an RPC read.
 *
 * Disabled (reports `enabled: false`) when no treasury address is configured.
 */
export class TreasuryTracker implements ILifecycle {
  private readonly logger: ILogger;
  private timer: NodeJS.Timeout | undefined;
  private kick: NodeJS.Timeout | undefined;
  /** The refresh in flight, for stop() to wait on. */
  private readonly background = new BackgroundWork();
  private inFlight = false;
  private nativeSymbol = "ETH";
  private nestSymbol = "NEST";
  private nestDecimals: number | null = null;

  private state: TreasuryMetrics;

  constructor(
    private readonly contracts: Contracts,
    private readonly client: IChainClient,
    private readonly price: PriceService,
    private readonly config: TreasuryConfig,
    logger: ILogger,
  ) {
    this.logger = logger.child("treasury");
    this.state = {
      enabled: !!config.address,
      address: config.address ?? null,
      lastRefreshAt: null,
      lastError: null,
      native: emptyAsset(this.nativeSymbol),
      nest: emptyAsset(this.nestSymbol),
      totalUsd: null,
    };
  }

  public async start(): Promise<void> {
    if (!this.config.address) {
      this.logger.info("Treasury tracking disabled (no NEST_TREASURY_ADDRESS set)");
      return;
    }
    this.background.reset();
    this.timer = setInterval(() => this.background.run(() => this.refresh()), this.config.pollIntervalMs);
    this.timer.unref?.();
    this.kick = setTimeout(() => this.background.run(() => this.refresh()), FIRST_POLL_DELAY_MS);
  }

  /** Resolves once the refresh in flight has finished. */
  public async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    if (this.kick) {
      clearTimeout(this.kick);
      this.kick = undefined;
    }
    await this.background.settle();
  }

  /** Cached snapshot — never performs RPC. */
  public snapshot(): TreasuryMetrics {
    return this.state;
  }

  private async refresh(): Promise<void> {
    const address = this.config.address;
    if (!address || this.inFlight) return;
    this.inFlight = true;
    try {
      const nativeUsd = await this.price.getNativeUsd();

      const native = await this.readNative(address, nativeUsd);
      const nest = await this.readNest(address);

      const values = [native.valueUsd, nest.valueUsd].filter((v): v is number => v != null);
      const totalUsd = values.length > 0 ? values.reduce((a, b) => a + b, 0) : null;

      this.state = {
        enabled: true,
        address,
        lastRefreshAt: Date.now(),
        lastError: null,
        native,
        nest,
        totalUsd,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.background.logFailure(this.logger, "warn", "Treasury refresh failed", { error: message });
      this.state = { ...this.state, lastError: message };
    } finally {
      this.inFlight = false;
    }
  }

  private async readNative(address: string, nativeUsd: number | null): Promise<TreasuryAssetMetrics> {
    const raw = await this.client.getBalance(address);
    const balance = rawToNumber(raw, 18);
    const valueUsd = nativeUsd != null ? balance * nativeUsd : null;
    return {
      symbol: this.nativeSymbol,
      balance,
      balanceRaw: raw.toString(),
      priceUsd: nativeUsd,
      valueUsd,
    };
  }

  private async readNest(address: string): Promise<TreasuryAssetMetrics> {
    const token = this.config.nestTokenAddress;
    if (!token) return emptyAsset(this.nestSymbol);

    // Resolve token metadata once (symbol + decimals), then cache it.
    if (this.nestDecimals == null) {
      try {
        const meta = await this.contracts.getTokenMetadata(token);
        this.nestDecimals = meta.decimals;
        if (meta.symbol) this.nestSymbol = meta.symbol;
      } catch {
        this.nestDecimals = 18;
      }
    }

    const raw = await this.contracts.getBalanceOf(token, address);
    const balance = rawToNumber(raw, this.nestDecimals ?? 18);
    const priceUsd = await this.price.tokenPriceUsd(token);
    const valueUsd = priceUsd != null ? balance * priceUsd : null;
    return {
      symbol: this.nestSymbol,
      balance,
      balanceRaw: raw.toString(),
      priceUsd,
      valueUsd,
    };
  }
}
