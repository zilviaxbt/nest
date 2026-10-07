import { isAddress } from "viem";
import type { WalletTransactionRequest } from "@/lib/swap/actions";
import { SwapError } from "./errors";

/**
 * Validate a provider-generated transaction before it is handed to the wallet.
 * We validate structure and chain binding but NEVER mutate the provider's
 * `to`/`data`/`value` — doing so could cause loss of funds.
 */
export function validateWalletTransaction(
  tx: WalletTransactionRequest,
  expectedChainId: number
): void {
  if (!Number.isSafeInteger(expectedChainId) || expectedChainId <= 0 || tx.chainId !== expectedChainId) {
    throw new SwapError("NETWORK_MISMATCH", "Transaction targets an unexpected chain.", {
      detail: { expectedChainId, actual: tx.chainId },
    });
  }
  if (!tx.to || !isAddress(tx.to)) {
    throw new SwapError("SIMULATION_FAILED", "Provider transaction has an invalid destination.");
  }
  if (tx.data !== undefined && !/^0x(?:[0-9a-fA-F]{2})*$/.test(tx.data)) {
    throw new SwapError("SIMULATION_FAILED", "Provider transaction has malformed calldata.");
  }
  if (tx.value !== undefined) {
    let v: bigint;
    try {
      v = BigInt(tx.value);
    } catch {
      throw new SwapError("SIMULATION_FAILED", "Provider transaction has a non-integer value.");
    }
    if (v < BigInt(0)) {
      throw new SwapError("SIMULATION_FAILED", "Provider transaction has a negative value.");
    }
  }
}

/** Validate a transaction hash format reported by the client. */
export function isValidTxHash(hash: string): hash is `0x${string}` {
  return /^0x[0-9a-fA-F]{64}$/.test(hash);
}
