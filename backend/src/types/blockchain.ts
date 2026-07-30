/**
 * Blockchain primitive types.
 *
 * We re-export the concrete ethers v6 types the pipeline works with so the rest
 * of the codebase depends on a single, local module instead of reaching into
 * `ethers` everywhere. If we ever swap the underlying library, this is the only
 * file that changes.
 */
import type {
  Block,
  Log,
  Network,
  TransactionReceipt,
  TransactionResponse,
} from "ethers";

export type { Block, Log, Network, TransactionReceipt, TransactionResponse };

/** A resolved view of the chain we are connected to. */
export interface ChainNetwork {
  /** EIP-155 chain id. */
  readonly chainId: number;
  /** Human-readable network name (may be "unknown" for custom chains). */
  readonly name: string;
}
