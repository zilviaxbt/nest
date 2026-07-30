import {
  createPublicClient,
  http,
  type Abi,
  type Address,
  type Hex,
  type Log,
  type PublicClient,
  type Chain,
  erc20Abi,
  erc721Abi,
  defineChain,
} from "viem";
import type { ChainConfig } from "../types/chain-config";
import type { BlockSummary } from "../types/block";
import type { TransactionSummary } from "../types/transaction";
import type { TokenInfo } from "../types/token";
import type { NftInfo } from "../types/nft";
import type {
  BlockchainProvider,
  CallContractParams,
  EstimateGasParams,
  GetLogsParams,
} from "../interfaces/blockchain-provider";

function toViemChain(config: ChainConfig): Chain {
  return defineChain({
    id: config.chainId || 1,
    name: config.name,
    nativeCurrency: config.nativeCurrency,
    rpcUrls: {
      default: {
        http: config.rpcUrl ? [config.rpcUrl] : [],
      },
    },
    blockExplorers: config.explorerUrl
      ? {
          default: { name: `${config.name} Explorer`, url: config.explorerUrl },
        }
      : undefined,
  });
}

function mapBlock(block: {
  number: bigint | null;
  hash: Hex | null;
  timestamp: bigint;
  parentHash: Hex;
  transactions: unknown[] | Hex[];
}): BlockSummary {
  return {
    number: block.number != null ? Number(block.number) : 0,
    hash: block.hash ?? "",
    timestamp: Number(block.timestamp),
    parentHash: block.parentHash,
    transactionCount: Array.isArray(block.transactions) ? block.transactions.length : 0,
  };
}

/**
 * Shared EVM implementation (~95% of chain logic).
 * Chain-specific providers only supply ChainConfig.
 */
export class EvmProvider implements BlockchainProvider {
  protected readonly config: ChainConfig;
  protected readonly client: PublicClient | null;

  constructor(config: ChainConfig) {
    this.config = config;
    if (config.rpcUrl) {
      this.client = createPublicClient({
        chain: toViemChain(config),
        transport: http(config.rpcUrl),
      });
    } else {
      this.client = null;
    }
  }

  getConfig(): ChainConfig {
    return this.config;
  }

  isConfigured(): boolean {
    return this.client != null && Boolean(this.config.rpcUrl);
  }

  protected requireClient(): PublicClient {
    if (!this.client) {
      throw new Error(
        `RPC is not configured for chain "${this.config.key}". Set RPC_URL in the environment.`
      );
    }
    return this.client;
  }

  async getLatestBlock(): Promise<BlockSummary> {
    const client = this.requireClient();
    const block = await client.getBlock({ blockTag: "latest" });
    return mapBlock(block);
  }

  async getBlock(blockNumber: bigint | number): Promise<BlockSummary | null> {
    const client = this.requireClient();
    try {
      const block = await client.getBlock({
        blockNumber: BigInt(blockNumber),
      });
      return mapBlock(block);
    } catch {
      return null;
    }
  }

  async getTransaction(hash: Hex): Promise<TransactionSummary | null> {
    const client = this.requireClient();
    try {
      const tx = await client.getTransaction({ hash });
      let status: TransactionSummary["status"] = null;
      try {
        const receipt = await client.getTransactionReceipt({ hash });
        status = receipt.status === "success" ? "success" : "reverted";
      } catch {
        status = null;
      }
      return {
        hash: tx.hash,
        blockNumber: tx.blockNumber != null ? Number(tx.blockNumber) : null,
        from: tx.from,
        to: tx.to,
        value: tx.value.toString(),
        gas: tx.gas?.toString() ?? null,
        gasPrice: tx.gasPrice?.toString() ?? null,
        input: tx.input,
        status,
      };
    } catch {
      return null;
    }
  }

  async getBalance(address: Address): Promise<bigint> {
    return this.requireClient().getBalance({ address });
  }

  async getToken(address: Address): Promise<TokenInfo | null> {
    const client = this.requireClient();
    try {
      const [symbol, name, decimals, totalSupply] = await Promise.all([
        client.readContract({ address, abi: erc20Abi, functionName: "symbol" }),
        client.readContract({ address, abi: erc20Abi, functionName: "name" }),
        client.readContract({ address, abi: erc20Abi, functionName: "decimals" }),
        client.readContract({ address, abi: erc20Abi, functionName: "totalSupply" }),
      ]);
      return {
        address,
        symbol: String(symbol),
        name: String(name),
        decimals: Number(decimals),
        totalSupply: (totalSupply as bigint).toString(),
      };
    } catch {
      return null;
    }
  }

  async getTokenBalance(token: Address, owner: Address): Promise<bigint> {
    return this.requireClient().readContract({
      address: token,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [owner],
    });
  }

  async getNft(contract: Address, tokenId: bigint): Promise<NftInfo | null> {
    const client = this.requireClient();
    try {
      const [owner, name] = await Promise.all([
        client.readContract({
          address: contract,
          abi: erc721Abi,
          functionName: "ownerOf",
          args: [tokenId],
        }),
        client
          .readContract({ address: contract, abi: erc721Abi, functionName: "name" })
          .catch(() => null),
      ]);
      return {
        contractAddress: contract,
        tokenId: tokenId.toString(),
        owner: owner as string,
        name: name != null ? String(name) : null,
      };
    } catch {
      return null;
    }
  }

  async getLogs(params: GetLogsParams): Promise<Log[]> {
    const client = this.requireClient();
    return client.getLogs({
      address: params.address,
      fromBlock: params.fromBlock,
      toBlock: params.toBlock,
      // event/args typed loosely for chain-agnostic use
      ...(params.event ? { event: params.event as never, args: params.args as never } : {}),
    });
  }

  async callContract<T = unknown>(params: CallContractParams): Promise<T> {
    const result = await this.requireClient().readContract({
      address: params.address,
      abi: params.abi,
      functionName: params.functionName,
      args: params.args as never,
    });
    return result as T;
  }

  async estimateGas(params: EstimateGasParams): Promise<bigint> {
    return this.requireClient().estimateGas({
      to: params.to,
      data: params.data,
      value: params.value,
      account: params.account,
    });
  }

  async getGasPrice(): Promise<bigint> {
    return this.requireClient().getGasPrice();
  }

  /** Expose abi helper for services that need raw reads. */
  getAbiHelpers() {
    return { erc20Abi, erc721Abi };
  }
}
