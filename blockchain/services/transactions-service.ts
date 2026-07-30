import type { Hex } from "viem";
import type { BlockchainProvider } from "../interfaces/blockchain-provider";
import type { ExplorerPort } from "../interfaces/explorer-port";
import type { TransactionSummary } from "../types/transaction";

export class TransactionsService {
  constructor(
    private readonly provider: BlockchainProvider,
    private readonly explorer: ExplorerPort
  ) {}

  getTransaction(hash: string): Promise<TransactionSummary | null> {
    return this.provider.getTransaction(hash as Hex);
  }

  getExplorerTxUrl(hash: string): string | null {
    return this.explorer.txUrl(hash);
  }
}
