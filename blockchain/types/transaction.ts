export interface TransactionSummary {
  hash: string;
  blockNumber: number | null;
  from: string;
  to: string | null;
  value: string;
  gas: string | null;
  gasPrice: string | null;
  input: string;
  status?: "success" | "reverted" | null;
}
