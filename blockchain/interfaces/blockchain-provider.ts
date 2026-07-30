import type { Abi, Address, Hex, Log } from "viem";
import type { ChainConfig } from "../types/chain-config";
import type { BlockSummary } from "../types/block";
import type { TransactionSummary } from "../types/transaction";
import type { TokenInfo } from "../types/token";
import type { NftInfo } from "../types/nft";

export interface GetLogsParams {
  address?: Address | Address[];
  fromBlock?: bigint;
  toBlock?: bigint;
  event?: unknown;
  args?: Record<string, unknown>;
}

export interface CallContractParams {
  address: Address;
  abi: Abi;
  functionName: string;
  args?: readonly unknown[];
}

export interface EstimateGasParams {
  to?: Address;
  data?: Hex;
  value?: bigint;
  account?: Address;
}

/**
 * Chain-agnostic blockchain provider contract.
 * UI and services must depend on this interface, never on a concrete chain.
 */
export interface BlockchainProvider {
  getConfig(): ChainConfig;

  getLatestBlock(): Promise<BlockSummary>;
  getBlock(blockNumber: bigint | number): Promise<BlockSummary | null>;
  getTransaction(hash: Hex): Promise<TransactionSummary | null>;

  getBalance(address: Address): Promise<bigint>;
  getToken(address: Address): Promise<TokenInfo | null>;
  getTokenBalance(token: Address, owner: Address): Promise<bigint>;
  getNft(contract: Address, tokenId: bigint): Promise<NftInfo | null>;

  getLogs(params: GetLogsParams): Promise<Log[]>;
  callContract<T = unknown>(params: CallContractParams): Promise<T>;
  estimateGas(params: EstimateGasParams): Promise<bigint>;
  getGasPrice(): Promise<bigint>;

  /** Whether an RPC endpoint is configured and reachable. */
  isConfigured(): boolean;
}
