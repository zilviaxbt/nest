import { getAddress } from "viem";
import { getRpcClient } from "../rpc/rpc-clients";

export interface TxVerification {
  found: boolean;
  confirmed: boolean;
  success: boolean;
  from?: string;
  to?: string;
}

/**
 * Verifies wallet-broadcast transactions against the relevant chain RPC.
 * The Uniswap plan/order API remains the authority for cross-chain progression;
 * this adds a Nest-side trust anchor (sender, chain, revert status) where an RPC
 * is configured. When no RPC is configured, verification is reported as
 * unconfirmed rather than falsely asserting success.
 */
export class TransactionStatusService {
  async verify(
    chainId: number,
    txHash: `0x${string}`,
    expectedFrom?: `0x${string}`
  ): Promise<TxVerification> {
    const client = getRpcClient(chainId);
    if (!client) {
      return { found: false, confirmed: false, success: false };
    }
    try {
      const receipt = await client.getTransactionReceipt({ hash: txHash });
      const fromMatches =
        !expectedFrom || getAddress(receipt.from) === getAddress(expectedFrom);
      return {
        found: true,
        confirmed: true,
        success: receipt.status === "success" && fromMatches,
        from: receipt.from,
        to: receipt.to ?? undefined,
      };
    } catch {
      // Not yet mined or unavailable.
      return { found: false, confirmed: false, success: false };
    }
  }
}
