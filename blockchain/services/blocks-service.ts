import type { BlockchainProvider } from "../interfaces/blockchain-provider";
import type { BlockSummary } from "../types/block";

export class BlocksService {
  constructor(private readonly provider: BlockchainProvider) {}

  getLatestBlock(): Promise<BlockSummary> {
    return this.provider.getLatestBlock();
  }

  getBlock(blockNumber: number | bigint): Promise<BlockSummary | null> {
    return this.provider.getBlock(blockNumber);
  }
}
