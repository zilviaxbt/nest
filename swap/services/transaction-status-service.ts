import { decodeEventLog, erc20Abi, getAddress, type PublicClient } from "viem";
import type { WalletTransactionRequest } from "@/lib/swap/actions";
import { isNativeAddress } from "../domain/native-token";
import { getRpcClient } from "../rpc/rpc-clients";

export interface TxVerification {
  found: boolean;
  confirmed: boolean;
  success: boolean;
  transactionFound: boolean;
  matchesAction: boolean;
  from?: string;
  to?: string;
  nonce?: number;
  actualAmountOut?: string;
}

/** A receipt can settle only the exact transaction Nest issued to this wallet. */
export class TransactionStatusService {
  constructor(private readonly rpc: (chainId: number) => PublicClient | null = getRpcClient) {}

  async verify(
    chainId: number,
    txHash: `0x${string}`,
    expectedFrom?: `0x${string}`,
    expectedTransaction?: WalletTransactionRequest,
    output?: { token: string; recipient: string },
  ): Promise<TxVerification> {
    const absent: TxVerification = {
      found: false, confirmed: false, success: false, transactionFound: false, matchesAction: false,
    };
    const client = this.rpc(chainId);
    if (!client) return absent;
    try {
      if (await client.getChainId() !== chainId) return absent;
      const tx = await client.getTransaction({ hash: txHash });
      const matchesAction = !!expectedTransaction && expectedTransaction.chainId === chainId &&
        (!expectedFrom || getAddress(tx.from) === getAddress(expectedFrom)) &&
        !!tx.to && getAddress(tx.to) === getAddress(expectedTransaction.to) &&
        tx.input.toLowerCase() === (expectedTransaction.data ?? "0x").toLowerCase() &&
        tx.value === BigInt(expectedTransaction.value ?? "0");
      const pending = { ...absent, transactionFound: true, matchesAction, from: tx.from,
        to: tx.to ?? undefined, nonce: tx.nonce };
      if (!matchesAction) return pending;
      const receipt = await client.getTransactionReceipt({ hash: txHash }).catch(() => null);
      if (!receipt) return pending;
      let actualAmountOut: string | undefined;
      if (receipt.status === "success" && output && !isNativeAddress(output.token)) {
        let net = 0n;
        let seen = false;
        for (const log of receipt.logs) {
          if (log.address.toLowerCase() !== output.token.toLowerCase()) continue;
          try {
            const event = decodeEventLog({ abi: erc20Abi, eventName: "Transfer", data: log.data, topics: log.topics });
            if (event.args.to.toLowerCase() === output.recipient.toLowerCase()) { net += event.args.value; seen = true; }
            if (event.args.from.toLowerCase() === output.recipient.toLowerCase()) { net -= event.args.value; seen = true; }
          } catch { /* unrelated log on the output token */ }
        }
        if (seen && net >= 0n) actualAmountOut = net.toString();
      }
      return { ...pending, found: true, confirmed: true, success: receipt.status === "success", actualAmountOut };
    } catch {
      return absent;
    }
  }
}
