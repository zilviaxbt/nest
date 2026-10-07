import type { TypedDataPayload } from "@/lib/swap/actions";
import type { FeeCollectionMode } from "./fee-policy";
import type { StockSource } from "./stock-tokens";
import type { NestSwapStatus } from "./swap-status";
import type { TokenRef } from "./token-ref";

export type ProviderName = "UNISWAP" | "MOCK";

/** Provider route family stored with the quote (raw routing family). */
export type StoredRouteKind = "CLASSIC" | "UNISWAPX" | "CHAINED" | "WRAP" | "UNWRAP" | "BRIDGE";

/**
 * Short-lived, server-held quote record. The browser only receives a `quoteId`
 * plus a sanitized view; the raw provider payload never leaves the server.
 */
export interface StoredSwapQuote {
  id: string;
  provider: ProviderName;
  providerQuoteId?: string;
  correlationId: string;

  walletAddress: `0x${string}`;
  recipient: `0x${string}`;

  tokenIn: TokenRef;
  tokenOut: TokenRef;

  tokenInChainId: number;
  tokenOutChainId: number;

  amountIn: string;
  expectedAmountOut: string;
  minimumAmountOut?: string;

  tradeType: "EXACT_INPUT";
  slippageBps: number;

  routeKind: StoredRouteKind;
  routeProvider?: string;

  /** True when a Permit2 signature must be collected before building the swap. */
  requiresPermitSignature: boolean;
  /** Permit2 typed data the user signs (their own permit; safe to surface). */
  permitTypedData?: TypedDataPayload | null;

  /**
   * True when this quote uses the proxy-approval flow (`x-permit2-disabled`)
   * instead of Permit2 signatures — selected for smart-contract / EIP-7702
   * accounts. Approval and execution must both honor this flag so the ERC-20
   * approval targets the proxy and the swap is built without a permit signature.
   */
  permit2Disabled: boolean;

  feeMode: FeeCollectionMode;
  feeBps: number;
  feeRecipient?: `0x${string}`;
  expectedFeeAmount?: string;
  feeToken?: `0x${string}`;

  /**
   * The verbatim provider quote payload required to build execution. Preserved
   * opaquely (never reconstructed) and never returned to the browser.
   */
  providerPayload: unknown;

  /**
   * Stock-token verdict per side at quote time (null = not a Stock Token), so
   * execute and approval can refuse a codehash-detected token without another
   * RPC call. Optional: quotes minted before the region block lack it, and they
   * live at most SWAP_QUOTE_TTL_SECONDS.
   */
  stockTokens?: { tokenIn: StockSource | null; tokenOut: StockSource | null };

  createdAt: number;
  expiresAt: number;
  consumedAt?: number;
}

/**
 * Durable, normalized swap history record.
 * Token quantities are base-unit STRINGS — never JS floats.
 */
export interface SwapRecord {
  id: string;
  provider: ProviderName;
  quoteId: string;
  correlationId: string;
  providerPlanId?: string;
  providerOrderId?: string;

  walletAddress: string;
  recipient: string;

  tokenInChainId: number;
  tokenOutChainId: number;
  tokenIn: string;
  tokenOut: string;

  quotedAmountIn: string;
  quotedAmountOut: string;
  minimumAmountOut?: string;

  actualAmountIn?: string;
  actualAmountOut?: string;

  routeKind: string;
  routeProvider?: string;

  feeMode: string;
  feeBps: number;
  quotedFeeAmount?: string;
  actualFeeAmount?: string;
  feeToken?: string;
  feeRecipient?: string;

  status: NestSwapStatus;
  failureCode?: string;
  failureMessage?: string;

  sourceTransactionHash?: string;
  destinationTransactionHash?: string;

  createdAt: number;
  updatedAt: number;
  completedAt?: number;
}
