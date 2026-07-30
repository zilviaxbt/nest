/**
 * Client-safe SwapAction union.
 *
 * The backend normalizes every provider requirement into one of these actions.
 * The frontend action runner executes exactly the action returned by the
 * backend and never fabricates its own transactions or signatures.
 */

export interface WalletTransactionRequest {
  to: `0x${string}`;
  data?: `0x${string}`;
  value?: string;
  gas?: string;
  /** Chain the transaction must be broadcast on. */
  chainId: number;
}

/** EIP-712 typed data payload (opaque provider payload, passed through verbatim). */
export interface TypedDataPayload {
  domain: Record<string, unknown>;
  types: Record<string, unknown>;
  values: Record<string, unknown>;
  primaryType?: string;
}

interface BaseAction {
  id: string;
  /** Server correlation for this swap. */
  swapId: string;
  label: string;
}

export interface SwitchNetworkAction extends BaseAction {
  kind: "SWITCH_NETWORK";
  chainId: number;
}

export interface SignTypedDataAction extends BaseAction {
  kind: "SIGN_TYPED_DATA";
  chainId: number;
  /** Distinguishes a Permit2 approval signature from a swap/order signature. */
  purpose: "PERMIT2" | "ORDER" | "SWAP";
  typedData: TypedDataPayload;
}

export interface SendTransactionAction extends BaseAction {
  kind: "SEND_TRANSACTION";
  chainId: number;
  transaction: WalletTransactionRequest;
  /** Token + spender disclosure for approval transactions. */
  approval?: {
    token: string;
    spender: `0x${string}`;
    unlimited: boolean;
  };
}

export interface SubmitOrderAction extends BaseAction {
  kind: "SUBMIT_ORDER";
  chainId: number;
  typedData: TypedDataPayload;
}

export interface WaitForTransactionAction extends BaseAction {
  kind: "WAIT_FOR_TRANSACTION";
  chainId: number;
  transactionHash?: `0x${string}`;
}

export interface WaitForBridgeAction extends BaseAction {
  kind: "WAIT_FOR_BRIDGE";
  provider?: string;
  estimatedSeconds?: number;
}

export interface RefreshPlanAction extends BaseAction {
  kind: "REFRESH_PLAN";
  planId: string;
}

export interface CompleteAction extends BaseAction {
  kind: "COMPLETE";
}

export type SwapAction =
  | SwitchNetworkAction
  | SignTypedDataAction
  | SendTransactionAction
  | SubmitOrderAction
  | WaitForTransactionAction
  | WaitForBridgeAction
  | RefreshPlanAction
  | CompleteAction;

export type SwapActionKind = SwapAction["kind"];
