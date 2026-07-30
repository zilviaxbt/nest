import { createPublicClient, http, type PublicClient } from "viem";
import { getSwapConfig } from "../config/swap-config";
import { ETHEREUM_CHAIN_ID, ROBINHOOD_CHAIN_ID } from "../domain/chains";

/**
 * Read-only RPC clients used for transaction/receipt verification and token
 * metadata reads. Ethereum uses ETHEREUM_RPC_URL; Robinhood uses ROBINHOOD_RPC_URL.
 * Nest's indexer is preferred for durable Robinhood enrichment where available;
 * these clients are the trust anchor for verifying broadcast transactions.
 */

const clients = new Map<number, PublicClient | null>();

function build(chainId: number): PublicClient | null {
  const cfg = getSwapConfig();
  const url =
    chainId === ETHEREUM_CHAIN_ID
      ? cfg.rpc.ethereum
      : chainId === ROBINHOOD_CHAIN_ID
        ? cfg.rpc.robinhood
        : undefined;
  if (!url) return null;
  return createPublicClient({ transport: http(url) }) as PublicClient;
}

export function getRpcClient(chainId: number): PublicClient | null {
  if (!clients.has(chainId)) {
    clients.set(chainId, build(chainId));
  }
  return clients.get(chainId) ?? null;
}

export function resetRpcClients(): void {
  clients.clear();
}
