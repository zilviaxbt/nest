import type { ExplorerPort } from "../interfaces/explorer-port";

export class ExplorerService {
  constructor(private readonly explorer: ExplorerPort) {}

  txUrl(hash: string): string | null {
    return this.explorer.txUrl(hash);
  }

  addressUrl(address: string): string | null {
    return this.explorer.addressUrl(address);
  }

  tokenUrl(address: string): string | null {
    return this.explorer.tokenUrl(address);
  }

  blockUrl(blockNumber: number | bigint): string | null {
    return this.explorer.blockUrl(blockNumber);
  }
}
