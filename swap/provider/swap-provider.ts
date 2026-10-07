import type { RouteSummaryStep, TokenRef } from "@/lib/swap/types";
import type { TypedDataPayload, WalletTransactionRequest } from "@/lib/swap/actions";
import type { ResolvedFeePolicy } from "../domain/fee-policy";
import type { ProviderRouting, ExecutionKind } from "../domain/route-kind";
import type { ProviderName, StoredSwapQuote } from "../domain/types";

/**
 * Provider adapter boundary.
 *
 * All third-party (Uniswap) types are mapped into these Nest-normalized shapes
 * so that a change in the upstream API affects only the adapter module, never
 * the application. Raw provider payloads that must be echoed back for execution
 * are carried opaquely as `unknown` and preserved verbatim.
 */

export interface ProviderQuoteInput {
  tokenIn: TokenRef;
  tokenOut: TokenRef;
  tokenInChainId: number;
  tokenOutChainId: number;
  /** Base-unit integer string. */
  amount: string;
  swapper: `0x${string}`;
  recipient: `0x${string}`;
  tradeType: "EXACT_INPUT";
  slippageBps: number;
  fee: ResolvedFeePolicy;
  /** Whether UniswapX routings are permitted for this request. */
  allowUniswapX: boolean;
  /**
   * When true, request the proxy-approval flow (`x-permit2-disabled`) instead of
   * Permit2 signatures. Used for smart-contract / EIP-7702 accounts whose EIP-1271
   * signature format Permit2 cannot validate. Quotes then return no permit data
   * and the swap routes through the approval proxy contract.
   */
  permit2Disabled?: boolean;
}

export interface ProviderQuote {
  providerQuoteId?: string;
  routing: ProviderRouting;
  executionKind: ExecutionKind;

  amountOut: string;
  minimumAmountOut?: string;
  priceImpactBps?: number;

  tokenInUsd?: string;
  tokenOutUsd?: string;

  estimatedNetworkCostUsd?: string;
  estimatedBridgeCostUsd?: string;
  estimatedProviderFeeUsd?: string;
  estimatedDurationSeconds?: number;

  /** Fee output as reported by the provider (base units), if the route has one. */
  feeAmount?: string;
  feeToken?: `0x${string}`;

  routeProvider?: string;
  routeSummary: RouteSummaryStep[];

  /** Permit2 typed data to sign before a classic swap, or null when not needed. */
  permit: TypedDataPayload | null;

  /**
   * Verbatim provider quote payload, stored server-side and echoed back to the
   * provider when building execution. Never mutated, never sent to the browser.
   */
  raw: unknown;
}

export interface ApprovalStatusInput {
  chainId: number;
  token: `0x${string}`;
  owner: `0x${string}`;
  /** Base-unit integer string. */
  amount: string;
  /** When true, check the approval for the proxy-approval flow (`x-permit2-disabled`). */
  permit2Disabled?: boolean;
}

export type ApprovalRequirement =
  | { kind: "NONE" }
  | {
      kind: "TRANSACTION";
      chainId: number;
      transaction: WalletTransactionRequest;
      token: `0x${string}`;
      spender: `0x${string}`;
      unlimited: boolean;
    }
  | {
      kind: "TYPED_DATA";
      chainId: number;
      typedData: TypedDataPayload;
    };

export interface BuildExecutionInput {
  quote: StoredSwapQuote;
  permitSignature?: `0x${string}`;
  simulate: boolean;
}

export type ExecutionPayload =
  | {
      kind: "TRANSACTION";
      chainId: number;
      transaction: WalletTransactionRequest;
    }
  | {
      kind: "ORDER_SIGNATURE";
      chainId: number;
      typedData: TypedDataPayload;
      /** Opaque payload needed to submit the signed order. */
      orderPayload: unknown;
    };

export interface SubmitOrderInput {
  quote: StoredSwapQuote;
  signature: `0x${string}`;
  orderPayload: unknown;
}

export interface SubmitOrderResult {
  orderId: string;
}

export type PlanStepMethod = "SEND_TX" | "SIGN_MSG" | "SEND_CALLS";
export type PlanStepPayloadType = "TX" | "EIP_712" | "EIP_5792";
export type PlanStepStatus =
  | "NOT_READY"
  | "AWAITING_ACTION"
  | "IN_PROGRESS"
  | "COMPLETE"
  | "STEP_ERROR";

export interface NormalizedPlanStep {
  stepIndex: number;
  stepType: string;
  method: PlanStepMethod;
  payloadType: PlanStepPayloadType;
  status: PlanStepStatus;
  chainId?: number;
  tokenInChainId?: number;
  transaction?: WalletTransactionRequest;
  typedData?: TypedDataPayload;
  tokenOut?: string;
  tokenOutChainId?: number;
  amountOut?: string;
  provider?: string;
  estimatedSeconds?: number;
}

export interface SwapPlan {
  planId: string;
  status: string;
  currentStepIndex: number;
  expectedOutput?: string;
  steps: NormalizedPlanStep[];
}

export interface CreatePlanInput {
  quote: StoredSwapQuote;
}

export interface AdvancePlanInput {
  planId: string;
  stepIndex: number;
  txHash?: `0x${string}`;
  signature?: `0x${string}`;
}

export interface ProviderStatusInput {
  kind: "SWAP" | "ORDER" | "PLAN";
  id: string;
  chainId?: number;
  destinationChainId?: number;
}

export interface ProviderSwapStatus {
  /** Raw provider status preserved for debugging. */
  rawStatus: string;
  /** True when the provider considers the trade fully settled. */
  settled: boolean;
  failed: boolean;
  sourceTransactionHash?: string;
  destinationTransactionHash?: string;
  destinationChainId?: number;
  actualAmountOut?: string;
}

export interface SwapProvider {
  readonly name: ProviderName;

  getQuote(input: ProviderQuoteInput): Promise<ProviderQuote>;
  getApprovalStatus(input: ApprovalStatusInput): Promise<ApprovalRequirement>;
  buildExecution(input: BuildExecutionInput): Promise<ExecutionPayload>;

  /** UniswapX order submission (only used for UNISWAPX execution). */
  submitOrder?(input: SubmitOrderInput): Promise<SubmitOrderResult>;

  /** Chained-action plan lifecycle (only used for CHAINED execution). */
  createPlan?(input: CreatePlanInput): Promise<SwapPlan>;
  advancePlan?(input: AdvancePlanInput): Promise<SwapPlan>;
  /** Re-fetch full plan state (steps + payloads) for resume/refresh. */
  getPlan?(planId: string): Promise<SwapPlan>;

  getStatus(input: ProviderStatusInput): Promise<ProviderSwapStatus>;
}
