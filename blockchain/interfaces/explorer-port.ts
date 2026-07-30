/**
 * Explorer URL / API port.
 * TODO: Wire to Robinhood explorer REST API when available.
 */
export interface ExplorerPort {
  txUrl(hash: string): string | null;
  addressUrl(address: string): string | null;
  tokenUrl(address: string): string | null;
  blockUrl(blockNumber: number | bigint): string | null;
}
