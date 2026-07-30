import type { Block, ChainNetwork, TransactionReceipt } from "../types";

/** Callback invoked with the number of each newly observed block. */
export type BlockListener = (blockNumber: number) => void;

/**
 * Abstraction over the chain connection.
 *
 * The rest of the app depends on this interface — not on ethers directly — so we
 * can later add alternative implementations (HTTP polling, multi-endpoint
 * failover, a historical replay provider, etc.) without touching the indexer.
 */
export interface IBlockchainProvider {
  /** Establish the connection (and begin auto-reconnect management). */
  connect(): Promise<void>;

  /** Tear down the connection permanently (disables reconnect). */
  disconnect(): Promise<void>;

  /** Register a listener fired for every new block. Survives reconnects. */
  onBlock(listener: BlockListener): void;

  /** Fetch a block, optionally prefetching full transaction objects. */
  getBlock(blockNumber: number, prefetchTransactions?: boolean): Promise<Block | null>;

  /** Fetch a single transaction receipt (contains logs). */
  getTransactionReceipt(txHash: string): Promise<TransactionReceipt | null>;

  /** Resolve the connected network identity. */
  getNetwork(): Promise<ChainNetwork>;
}
