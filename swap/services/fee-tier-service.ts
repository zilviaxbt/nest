import { getSwapConfig, type FeeTierDef } from "../config/swap-config";
import type { NestHoldingsService } from "./nest-holdings-service";

/** One tier of the fee/loyalty ladder, formatted for display. */
export interface FeeTierPerk {
  tier: number;
  name: string;
  /** Inclusive $NEST holdings threshold (USD) to reach this tier. */
  minUsd: number;
  /** Interface fee in bps for this tier. */
  bps: number;
  /** Human percent string, e.g. "0.30". */
  percent: string;
  /** Airdrop reward multiplier (null until finalized). */
  airdropMultiplier: number | null;
  /** Staking reward multiplier (null until finalized). */
  stakingMultiplier: number | null;
}

/**
 * The resolved fee tier for a wallet, plus the full ladder for the UI. `bps` is
 * authoritative for what the swap will actually charge.
 */
export interface FeeTierResult {
  /** Current tier number (1-based). Defaults to 1 when holdings are unknown. */
  tier: number;
  name: string;
  /** Applied fee in bps for this wallet. */
  bps: number;
  /** Human percent string, e.g. "0.15". */
  percent: string;
  /** Airdrop multiplier for the current tier (null until finalized). */
  airdropMultiplier: number | null;
  /** Staking multiplier for the current tier (null until finalized). */
  stakingMultiplier: number | null;
  /** Whether the tier program is active (a $NEST token is configured). */
  discountEnabled: boolean;
  /** The wallet's $NEST holding in USD, or null if unknown/not evaluated. */
  holdingUsd: number | null;
  /** The wallet's $NEST balance (human units), or null if not evaluated. */
  holdingBalance: number | null;
  /** $NEST price in USD used for the valuation, or null. */
  nestPriceUsd: number | null;
  /** The full ladder for display. */
  tiers: FeeTierPerk[];
  /** The next tier up (to show progress), or null when already at the top. */
  nextTier: FeeTierPerk | null;
}

function toPerk(t: FeeTierDef): FeeTierPerk {
  return {
    tier: t.tier,
    name: t.name,
    minUsd: t.minUsd,
    bps: t.bps,
    percent: (t.bps / 100).toFixed(2),
    airdropMultiplier: t.airdropMultiplier,
    stakingMultiplier: t.stakingMultiplier,
  };
}

/** Highest tier index whose threshold the holding meets. */
function tierIndexForUsd(tiers: readonly FeeTierDef[], usd: number): number {
  let idx = 0;
  for (let i = 0; i < tiers.length; i++) {
    if (usd >= tiers[i]!.minUsd) idx = i;
  }
  return idx;
}

/**
 * Resolves the treasury fee tier for a wallet from its $NEST holdings.
 *
 * A wallet is placed in the highest tier whose USD threshold its $NEST holdings
 * meet; higher tiers pay lower fees (and, later, earn larger reward multipliers).
 * The decision is made entirely server-side (see {@link NestHoldingsService});
 * the client cannot influence it.
 */
export class FeeTierService {
  constructor(private readonly holdings: NestHoldingsService) {}

  async resolve(wallet?: string | null): Promise<FeeTierResult> {
    const cfg = getSwapConfig();
    const ladder = cfg.fee.tiers;
    const perks = ladder.map(toPerk);
    const discountEnabled = !!cfg.fee.nestToken;

    const build = (
      index: number,
      holdingUsd: number | null,
      holdingBalance: number | null,
      nestPriceUsd: number | null,
    ): FeeTierResult => {
      const t = perks[index]!;
      return {
        tier: t.tier,
        name: t.name,
        bps: t.bps,
        percent: t.percent,
        airdropMultiplier: t.airdropMultiplier,
        stakingMultiplier: t.stakingMultiplier,
        discountEnabled,
        holdingUsd,
        holdingBalance,
        nestPriceUsd,
        tiers: perks,
        nextTier: index + 1 < perks.length ? perks[index + 1]! : null,
      };
    };

    // Without a wallet or a configured token, we cannot value holdings — default
    // to Tier 1 (base fee). Never grant a lower fee we can't verify.
    if (!wallet || !discountEnabled) {
      return build(0, null, null, null);
    }

    // A holdings failure must never block the swap itself: NestHoldingsService
    // returns nulls on its own failures, but a throwing implementation (or a bug
    // reached through it) would otherwise propagate up and fail quote creation
    // outright — QuoteService awaits this unguarded. Unknown holdings charge the
    // standard fee; they never deny service and never grant a discount.
    let holding: Awaited<ReturnType<typeof this.holdings.getHoldingUsd>>;
    try {
      holding = await this.holdings.getHoldingUsd(wallet);
    } catch {
      return build(0, null, null, null);
    }
    if (holding.usdValue == null) {
      return build(0, null, holding.balance, holding.priceUsd);
    }

    const index = tierIndexForUsd(ladder, holding.usdValue);
    return build(index, holding.usdValue, holding.balance, holding.priceUsd);
  }
}
