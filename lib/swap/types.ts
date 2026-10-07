/**
 * Client-safe shared types for Nest Swap.
 *
 * This module is imported by BOTH the browser and the server. It must never
 * import server-only code (no secrets, no provider clients, no Node APIs).
 * Only plain types and constants live here.
 */

import type { SwapAction } from "./actions";

/** Token identity is (chainId + address). A symbol is never a unique identity. */
export interface TokenRef {
  chainId: number;
  address: string;
  symbol: string;
  name: string;
  decimals: number;
  isNative: boolean;
  logoUrl?: string | null;
  verified?: boolean;
}

/** How the trade maps across chains (user-facing categorisation). */
export type RouteKind = "SAME_CHAIN" | "CROSS_CHAIN" | "WRAP" | "UNWRAP";

/** How the trade is executed under the hood (provider routing family). */
export type ExecutionKind = "CLASSIC" | "UNISWAPX" | "CHAINED";

export type TradeType = "EXACT_INPUT";

export type SwapWarningSeverity = "INFO" | "WARNING" | "DANGER";

export interface SwapWarning {
  code: string;
  severity: SwapWarningSeverity;
  title: string;
  message: string;
  requiresAcknowledgement: boolean;
}

export interface RouteSummaryStep {
  label: string;
  chainId?: number;
  provider?: string;
  kind?: string;
}

/** Normalized, sanitized quote returned to the browser. */
export interface NestSwapQuote {
  quoteId: string;
  expiresAt: string;

  tokenIn: TokenRef;
  tokenOut: TokenRef;

  amountIn: string;
  amountOut: string;
  minimumAmountOut?: string;

  formattedAmountIn: string;
  formattedAmountOut: string;

  tokenInUsd?: string;
  tokenOutUsd?: string;

  exchangeRate?: string;
  inverseExchangeRate?: string;
  priceImpactBps?: number;

  routeKind: RouteKind;
  executionKind: ExecutionKind;

  sourceChainId: number;
  destinationChainId: number;

  estimatedNetworkCostUsd?: string;
  estimatedBridgeCostUsd?: string;
  estimatedProviderFeeUsd?: string;
  estimatedNestFeeUsd?: string;

  nestFeeBps: number;
  nestFeeAmount?: string;
  nestFeeToken?: TokenRef;
  /** Human string for the fee line, e.g. "0.15%" or "$0.00". */
  nestFeeDisplay: string;

  estimatedDurationSeconds?: number;
  routeSummary: RouteSummaryStep[];

  warnings: SwapWarning[];
}

/** Normalized Nest swap status returned to the UI. */
export type NestSwapStatus =
  | "QUOTE_READY"
  | "QUOTE_EXPIRED"
  | "AWAITING_NETWORK_SWITCH"
  | "AWAITING_APPROVAL_SIGNATURE"
  | "APPROVAL_SUBMITTED"
  | "APPROVAL_PENDING"
  | "APPROVAL_CONFIRMED"
  | "AWAITING_PERMIT_SIGNATURE"
  | "AWAITING_SWAP_SIGNATURE"
  | "AWAITING_ORDER_SIGNATURE"
  | "ORDER_SUBMITTED"
  | "SOURCE_TRANSACTION_SUBMITTED"
  | "SOURCE_TRANSACTION_PENDING"
  | "SOURCE_TRANSACTION_CONFIRMED"
  | "BRIDGE_PENDING"
  | "DESTINATION_EXECUTION_PENDING"
  | "DESTINATION_TRANSACTION_CONFIRMED"
  | "COMPLETED"
  | "FAILED"
  | "CANCELLED";

/** One tier of the Nest fee/loyalty ladder. */
export interface NestFeeTierPerk {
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

/** Public, non-secret swap configuration for the browser. */
export interface NestSwapConfig {
  enabled: boolean;
  supportedChains: { chainId: number; name: string }[];
  /** Base (Tier 1) fee in bps — before any $NEST holdings. */
  defaultFeeBps: number;
  defaultFeePercent: string;
  /** The full fee/loyalty tier ladder. */
  feeTiers: NestFeeTierPerk[];
  /** Whether the $NEST tier program is active (token configured). */
  feeTiersEnabled: boolean;
  supportedTradeTypes: TradeType[];
  crossChainEnabled: boolean;
  uniswapXEnabled: boolean;
  defaultSlippageBps: number;
  maxSlippageBps: number;
  featureFlags: SwapFeatureFlags;
}

/** Per-wallet fee tier, resolved server-side from $NEST holdings. */
export interface NestFeeTier {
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
  /** True when the tier program is configured (a $NEST token is set). */
  discountEnabled: boolean;
  /** The wallet's $NEST holding in USD, or null if unknown/not evaluated. */
  holdingUsd: number | null;
  /** The wallet's $NEST balance (human units), or null if not evaluated. */
  holdingBalance: number | null;
  /** $NEST price in USD used for the valuation, or null. */
  nestPriceUsd: number | null;
  /** The full ladder for display. */
  tiers: NestFeeTierPerk[];
  /** The next tier up (to show progress), or null when already at the top. */
  nextTier: NestFeeTierPerk | null;
}

export interface SwapFeatureFlags {
  swapEnabled: boolean;
  sameChainEnabled: boolean;
  crossChainEnabled: boolean;
  uniswapXEnabled: boolean;
  ethereumToRobinhoodEthEnabled: boolean;
  ethereumToRobinhoodTokenEnabled: boolean;
}

/** Client → server quote request. */
export interface NestQuoteRequest {
  swapper: `0x${string}`;
  tokenInChainId: number;
  tokenOutChainId: number;
  tokenIn: `0x${string}`;
  tokenOut: `0x${string}`;
  amount: string;
  tradeType: "EXACT_INPUT";
  slippageBps?: number;
}

/** Client → server execute request. */
export interface NestExecuteRequest {
  quoteId: string;
  walletAddress: `0x${string}`;
  permitSignature?: `0x${string}`;
}

/** Client → server plan advance request. */
export interface AdvancePlanRequest {
  quoteId: string;
  swapId: string;
  completedStepId?: string;
  transactionHash?: `0x${string}`;
  signature?: `0x${string}`;
}

/** Client → server wallet-broadcast submission report. */
export interface SubmissionReport {
  actionId: string;
  chainId: number;
  transactionHash: `0x${string}`;
}

/** Server → client execution response (next action to perform). */
export interface SwapExecutionResponse {
  swapId: string;
  status: NestSwapStatus;
  action: SwapAction;
  planId?: string;
}

/** Server → client normalized swap status. */
export interface SwapStatusResponse {
  swapId: string;
  status: NestSwapStatus;
  action?: SwapAction;
  sourceTransactionHash?: string;
  destinationTransactionHash?: string;
  actualAmountOut?: string;
  failureCode?: string;
  failureMessage?: string;
}

/**
 * The token a REGION_RESTRICTED refusal names. Display data for the ticket:
 * identity is still chainId + address, and `symbol` is already sanitized
 * (lib/swap/region-copy.ts → regionTicker).
 */
export interface SwapErrorToken {
  chainId: number;
  /** Lower-case. */
  address: string;
  symbol: string | null;
}

/** Structured API error body returned by every swap endpoint on failure. */
export interface SwapErrorBody {
  error: string;
  code: string;
  retryable: boolean;
  correlationId: string;
  requiresAcknowledgement?: boolean;
  /** Present on REGION_RESTRICTED (HTTP 451): the token that was refused. */
  token?: SwapErrorToken;
}

/** Per-viewer restriction on a token, carried by GET /api/swap/token. */
export interface SwapTokenRestriction {
  code: "REGION_RESTRICTED";
}

/**
 * GET /api/swap/token response. Per viewer and sent `private, no-store`:
 * `restriction` null means this viewer may swap the token. The viewer's country
 * is never returned.
 */
export interface SwapTokenResponse {
  token: TokenRef;
  restriction: SwapTokenRestriction | null;
}
