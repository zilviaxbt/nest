export interface BlockSummary {
  number: number;
  hash: string;
  timestamp: number;
  parentHash: string;
  transactionCount: number;
}
