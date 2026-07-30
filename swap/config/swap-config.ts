import { z } from "zod";
import { getAddress, isAddress } from "viem";
import type { SwapFeatureFlags } from "@/lib/swap/types";

/**
 * Server-only Nest Swap configuration.
 *
 * Validated once at module load. Invalid values (bad addresses, negative or
 * out-of-range fees) fail fast rather than silently defaulting, because they are
 * a deployment misconfiguration for a money-moving feature.
 *
 * SECURITY: none of these values may be exposed to the browser except through
 * the sanitized `/api/swap/config` endpoint. The API key is never returned.
 */

/** Absolute safety ceiling for the Nest interface fee, independent of env. */
export const NEST_FEE_HARD_CAP_BPS = 100; // 1.00%

/**
 * A single Nest fee/loyalty tier. Higher $NEST holdings unlock lower fees and
 * (later) larger airdrop + staking reward multipliers. This ladder is a product
 * decision, not a per-deployment secret, so it lives in code as the source of
 * truth. `airdropMultiplier`/`stakingMultiplier` are intentionally `null` until
 * the values are finalized, and the UI renders them as "coming soon".
 */
export interface FeeTierDef {
  /** 1-based tier number (1 = base, higher = better). */
  readonly tier: number;
  /** Display name. */
  readonly name: string;
  /** Inclusive lower bound of $NEST holdings (USD) to reach this tier. */
  readonly minUsd: number;
  /** Interface fee in basis points for this tier. */
  readonly bps: number;
  /** Airdrop reward multiplier (TBD → null). */
  readonly airdropMultiplier: number | null;
  /** Staking reward multiplier (TBD → null). */
  readonly stakingMultiplier: number | null;
}

/**
 * The Nest fee tier ladder. Ordered ascending by `minUsd`; fees must be
 * non-increasing as tiers rise. Wallets are placed in the highest tier whose
 * `minUsd` their $NEST holdings meet.
 */
export const NEST_FEE_TIERS: readonly FeeTierDef[] = [
  { tier: 1, name: "Tier 1", minUsd: 0, bps: 30, airdropMultiplier: null, stakingMultiplier: null },
  { tier: 2, name: "Tier 2", minUsd: 100, bps: 25, airdropMultiplier: null, stakingMultiplier: null },
  { tier: 3, name: "Tier 3", minUsd: 500, bps: 20, airdropMultiplier: null, stakingMultiplier: null },
  { tier: 4, name: "Tier 4", minUsd: 1000, bps: 15, airdropMultiplier: null, stakingMultiplier: null },
  { tier: 5, name: "Tier 5", minUsd: 5000, bps: 10, airdropMultiplier: null, stakingMultiplier: null },
];

const boolFromEnv = (def: boolean) =>
  z
    .string()
    .optional()
    .transform((v) => {
      if (v === undefined || v === "") return def;
      return v.toLowerCase() === "true" || v === "1";
    });

const addressField = z
  .string()
  .optional()
  .transform((v) => (v && v.trim().length > 0 ? v.trim() : undefined))
  .refine((v) => v === undefined || isAddress(v), {
    message: "must be a valid 0x address",
  })
  .transform((v) => (v ? getAddress(v) : undefined));

const swapEnvSchema = z.object({
  UNISWAP_API_KEY: z
    .string()
    .optional()
    .transform((v) => (v && v.length > 0 ? v : undefined)),
  UNISWAP_API_BASE_URL: z
    .string()
    .url()
    .optional()
    .transform((v) => (v && v.length > 0 ? v.replace(/\/$/, "") : "https://trade-api.gateway.uniswap.org/v1")),

  NEST_SWAP_ENABLED: boolFromEnv(true),
  // The fee ladder itself (thresholds + bps per tier) is defined in code
  // (NEST_FEE_TIERS) since it is a product decision, not a deployment secret.
  // The official $NEST token contract (Robinhood Chain). When unset, tier
  // holdings cannot be evaluated and every wallet pays the Tier 1 fee (safe
  // default).
  NEST_TOKEN_ADDRESS: addressField,
  // How long (seconds) to cache a wallet's $NEST holding valuation before
  // re-reading it on-chain. Bounds RPC load under heavy quote volume.
  NEST_FEE_HOLDINGS_TTL_SECONDS: z.coerce.number().int().min(5).max(600).default(30),
  NEST_TREASURY_ADDRESS: addressField,

  ETHEREUM_RPC_URL: z.string().url().optional().or(z.literal("").transform(() => undefined)),
  ROBINHOOD_RPC_URL: z.string().url().optional().or(z.literal("").transform(() => undefined)),

  // Nest analytics backend base URL, used server-side to price $NEST in USD for
  // the fee-discount check. Defaults to the local backend.
  NEST_API_URL: z
    .string()
    .optional()
    .transform((v) => (v && v.length > 0 ? v.replace(/\/$/, "") : "http://localhost:4000/api")),

  SWAP_QUOTE_TTL_SECONDS: z.coerce.number().int().min(5).max(300).default(30),
  SWAP_MAX_SLIPPAGE_BPS: z.coerce.number().int().min(1).max(5000).default(500),
  SWAP_DEFAULT_SLIPPAGE_BPS: z.coerce.number().int().min(1).max(5000).default(50),

  SWAP_CROSS_CHAIN_ENABLED: boolFromEnv(true),
  // Stage 6: UniswapX order submission is architecturally supported but not
  // wired end-to-end, so enabling it is refused outright in `build()` rather
  // than merely defaulted off.
  SWAP_UNISWAPX_ENABLED: boolFromEnv(false),
  SWAP_ETH_TO_RH_ETH_ENABLED: boolFromEnv(true),
  SWAP_ETH_TO_RH_TOKEN_ENABLED: boolFromEnv(false),

  /** Provider selection: "uniswap" (default) or "mock" (non-production only). */
  SWAP_PROVIDER: z.enum(["uniswap", "mock"]).optional().default("uniswap"),

  UNISWAP_UNIVERSAL_ROUTER_VERSION: z
    .string()
    .optional()
    .transform((v) => (v && v.length > 0 ? v : "2.1.1")),

  /** Upstream request timeout, ms. */
  SWAP_UPSTREAM_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60000).default(12000),
});

export interface SwapConfig {
  readonly enabled: boolean;
  readonly provider: "uniswap" | "mock";
  readonly uniswap: {
    readonly apiKey?: string;
    readonly baseUrl: string;
    readonly universalRouterVersion: string;
    readonly timeoutMs: number;
  };
  readonly fee: {
    /** The full fee/loyalty tier ladder (ascending by minUsd). */
    readonly tiers: readonly FeeTierDef[];
    /** Base (Tier 1) fee in bps — charged when holdings are unknown/too low. */
    readonly baseBps: number;
    /** $NEST token contract used for the holdings check (Robinhood Chain). */
    readonly nestToken?: `0x${string}`;
    /** Seconds to cache a wallet's holding valuation. */
    readonly holdingsTtlSeconds: number;
    readonly treasury?: `0x${string}`;
  };
  readonly slippage: {
    readonly defaultBps: number;
    readonly maxBps: number;
  };
  readonly quoteTtlSeconds: number;
  readonly rpc: {
    readonly ethereum?: string;
    readonly robinhood?: string;
  };
  /** Nest analytics backend base URL (server-side price source for $NEST). */
  readonly analyticsApiUrl: string;
  readonly flags: SwapFeatureFlags;
}

function build(): SwapConfig {
  const parsed = swapEnvSchema.safeParse(process.env);
  if (!parsed.success) {
    // Fail fast: a money feature must not boot with an invalid fee/treasury/etc.
    throw new Error(
      `Invalid Nest Swap configuration:\n${JSON.stringify(parsed.error.flatten().fieldErrors, null, 2)}`
    );
  }
  const e = parsed.data;

  if (e.SWAP_DEFAULT_SLIPPAGE_BPS > e.SWAP_MAX_SLIPPAGE_BPS) {
    throw new Error(
      "SWAP_DEFAULT_SLIPPAGE_BPS cannot exceed SWAP_MAX_SLIPPAGE_BPS"
    );
  }

  const isProd = process.env.NODE_ENV === "production";
  if (isProd && e.SWAP_PROVIDER === "mock") {
    throw new Error("SWAP_PROVIDER=mock is not allowed when NODE_ENV=production");
  }

  if (e.SWAP_UNISWAPX_ENABLED) {
    // Refusing to boot is the point: the flag is one env var away from shipping
    // a flow that cannot complete. `buildOrderAction` consumes the quote and
    // returns AWAITING_ORDER_SIGNATURE, but nothing calls `provider.submitOrder`,
    // so the client's re-call to /execute with the order signature is rejected
    // as QUOTE_ALREADY_USED and the order never reaches the filler network.
    throw new Error(
      "SWAP_UNISWAPX_ENABLED cannot be turned on: the UniswapX order-submission path is unimplemented. Leave it unset until orders are actually submitted to the provider."
    );
  }

  // Validate the code-defined tier ladder: sorted by minUsd, fees within cap and
  // non-increasing as tiers rise (higher holdings must never pay a higher fee).
  for (let i = 0; i < NEST_FEE_TIERS.length; i++) {
    const t = NEST_FEE_TIERS[i]!;
    if (t.bps < 0 || t.bps > NEST_FEE_HARD_CAP_BPS) {
      throw new Error(`Fee tier ${t.tier} bps (${t.bps}) is out of range [0, ${NEST_FEE_HARD_CAP_BPS}]`);
    }
    if (i > 0) {
      const prev = NEST_FEE_TIERS[i - 1]!;
      if (t.minUsd <= prev.minUsd) {
        throw new Error(`Fee tier ${t.tier} minUsd must exceed tier ${prev.tier}`);
      }
      if (t.bps > prev.bps) {
        throw new Error(`Fee tier ${t.tier} bps must not exceed tier ${prev.tier} (higher holdings, lower fee)`);
      }
    }
  }

  return {
    enabled: e.NEST_SWAP_ENABLED,
    provider: e.SWAP_PROVIDER,
    uniswap: {
      apiKey: e.UNISWAP_API_KEY,
      baseUrl: e.UNISWAP_API_BASE_URL,
      universalRouterVersion: e.UNISWAP_UNIVERSAL_ROUTER_VERSION,
      timeoutMs: e.SWAP_UPSTREAM_TIMEOUT_MS,
    },
    fee: {
      tiers: NEST_FEE_TIERS,
      baseBps: NEST_FEE_TIERS[0]!.bps,
      nestToken: e.NEST_TOKEN_ADDRESS,
      holdingsTtlSeconds: e.NEST_FEE_HOLDINGS_TTL_SECONDS,
      treasury: e.NEST_TREASURY_ADDRESS,
    },
    slippage: {
      defaultBps: e.SWAP_DEFAULT_SLIPPAGE_BPS,
      maxBps: e.SWAP_MAX_SLIPPAGE_BPS,
    },
    quoteTtlSeconds: e.SWAP_QUOTE_TTL_SECONDS,
    rpc: {
      ethereum: e.ETHEREUM_RPC_URL || undefined,
      robinhood: e.ROBINHOOD_RPC_URL || undefined,
    },
    analyticsApiUrl: e.NEST_API_URL,
    flags: {
      swapEnabled: e.NEST_SWAP_ENABLED,
      sameChainEnabled: e.NEST_SWAP_ENABLED,
      crossChainEnabled: e.NEST_SWAP_ENABLED && e.SWAP_CROSS_CHAIN_ENABLED,
      uniswapXEnabled: e.NEST_SWAP_ENABLED && e.SWAP_UNISWAPX_ENABLED,
      ethereumToRobinhoodEthEnabled:
        e.NEST_SWAP_ENABLED && e.SWAP_CROSS_CHAIN_ENABLED && e.SWAP_ETH_TO_RH_ETH_ENABLED,
      ethereumToRobinhoodTokenEnabled:
        e.NEST_SWAP_ENABLED && e.SWAP_CROSS_CHAIN_ENABLED && e.SWAP_ETH_TO_RH_TOKEN_ENABLED,
    },
  };
}

let cached: SwapConfig | null = null;

export function getSwapConfig(): SwapConfig {
  if (!cached) cached = build();
  return cached;
}

/** Test-only reset so different env fixtures can be exercised. */
export function resetSwapConfigCache(): void {
  cached = null;
}
