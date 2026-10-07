import type { ChainNetwork, Log, RpcBlock, RpcReceipt } from "../types";

/** Filter for an `eth_getLogs` request. */
export interface LogFilter {
  readonly fromBlock: number;
  readonly toBlock: number;
  /**
   * Topic filter. `topics[0]` is usually an array of allowed event signatures.
   * Follows the standard JSON-RPC topics encoding.
   */
  readonly topics?: ReadonlyArray<string | string[] | null>;
  /** Optional address filter. */
  readonly address?: string | string[];
}

/**
 * Nitro's `eth_syncing` progress object, decoded to numbers. Message indices
 * have equalled block numbers on this chain (messageOfLastBlock == blockNum),
 * but consumers must apply `messageOfLastBlock - blockNum` as an offset rather
 * than assume it is zero.
 */
export interface SyncStatus {
  /** Highest block the node has EXECUTED. */
  readonly blockNum: number;
  /** Highest message index the consensus side has seen (sits a few above the target). */
  readonly consensusMaxMessageCount: number;
  /** Message index execution is syncing toward. */
  readonly executionSyncTarget: number;
  /** Message index of `blockNum`. */
  readonly messageOfLastBlock: number;
}

/**
 * Read-only view of the chain used by the indexer and services.
 *
 * This is intentionally small and transport-agnostic: an HTTP polling client and
 * a WebSocket client can both satisfy it. Depending on this interface (not on
 * ethers) keeps the pipeline swappable and testable.
 */
export interface IChainClient {
  /** Current best block number (head). */
  getBlockNumber(): Promise<number>;

  /** Fetch logs matching a filter (caller is responsible for chunking ranges). */
  getLogs(filter: LogFilter): Promise<Log[]>;

  /** Unix timestamp (seconds) of a block. Implementations should cache this. */
  getBlockTimestamp(blockNumber: number): Promise<number>;

  /** Perform an `eth_call` (used for token metadata and pair reserves). */
  call(to: string, data: string): Promise<string>;

  /** Native (ETH) balance of an address in wei. */
  getBalance(address: string): Promise<bigint>;

  /** Resolve the connected network identity. */
  getNetwork(): Promise<ChainNetwork>;

  /**
   * Full block with its transactions (for the explorer's block/tx ingestion).
   * Optional: not all clients implement it (log-only pipeline does not need it).
   */
  getBlockWithTransactions?(blockNumber: number): Promise<RpcBlock | null>;

  /** Transaction receipt (status, gas, effective price, logs, created contract). */
  getTransactionReceipt?(hash: string): Promise<RpcReceipt | null>;

  /**
   * All receipts for a block in one `eth_getBlockReceipts` call. Optional — not
   * every RPC supports it; callers should fall back to per-tx receipts on null.
   */
  getBlockReceipts?(blockNumber: number): Promise<RpcReceipt[] | null>;

  /** Deployed bytecode at an address ("0x" when not a contract). */
  getCode?(address: string): Promise<string>;

  /**
   * Sender (`from`) of a transaction via eth_getTransactionByHash — null when
   * the tx is unknown. Optional: used by launch synthesis to attribute a pool's
   * deployer when the explorer transactions store has no row for the hash.
   */
  getTransactionSender?(hash: string): Promise<string | null>;

  /**
   * Raw calldata (`input`) of a transaction via eth_getTransactionByHash —
   * null when the tx is unknown. Optional: used by LaunchImageJob to extract
   * the IPFS image source pads embed in their creation calldata.
   */
  getTransactionInput?(hash: string): Promise<string | null>;

  /**
   * The endpoint's own `eth_syncing` answer: the progress object while the node
   * is catching up, `false` when it reports itself synced, null when the call
   * failed or the answer was not a recognisable Nitro object. Never throws.
   *
   * Only meaningful on a direct client for ONE endpoint: a wrapper that can
   * route to a different endpoint (FailoverChainClient) must not implement it,
   * or a fallback-mode call would report the hosted provider's state as the
   * node's.
   */
  getSyncStatus?(): Promise<SyncStatus | false | null>;

  /**
   * The endpoint's own `eth_chainId`, read from the wire. Unlike
   * {@link getNetwork}, which may answer from configuration without asking,
   * this is what the endpoint itself serves. Optional; FailoverChainClient
   * uses it to check a fallback is on the primary's chain before using it.
   *
   * Only meaningful on a direct client for ONE endpoint, for the same reason
   * as {@link getSyncStatus}: a routing wrapper must not implement it.
   */
  getChainId?(): Promise<number>;
}
