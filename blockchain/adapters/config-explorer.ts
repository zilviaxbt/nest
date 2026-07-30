import type { ChainConfig } from "../types/chain-config";
import type { ExplorerPort } from "../interfaces/explorer-port";

export class ConfigExplorer implements ExplorerPort {
  constructor(private readonly config: ChainConfig) {}

  private base(): string | null {
    return this.config.explorerUrl?.replace(/\/$/, "") ?? null;
  }

  txUrl(hash: string): string | null {
    const b = this.base();
    return b ? `${b}/tx/${hash}` : null;
  }

  addressUrl(address: string): string | null {
    const b = this.base();
    return b ? `${b}/address/${address}` : null;
  }

  tokenUrl(address: string): string | null {
    const b = this.base();
    return b ? `${b}/token/${address}` : null;
  }

  blockUrl(blockNumber: number | bigint): string | null {
    const b = this.base();
    return b ? `${b}/block/${blockNumber}` : null;
  }
}
