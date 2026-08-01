import type { TransferDto } from "@/lib/explorer/types";
import { TxFlowGraph } from "./graph/TxFlowGraph";

/**
 * Deterministic transaction flow. Renders only what indexed logs/receipts
 * support — no inferred hops. Uses Nest Maps bubble nodes + labeled transfer
 * edges so the visual language matches the investigation graph.
 */
export function TransactionFlow({
  from,
  to,
  createdContract,
  method,
  nativeValue,
  tokenTransfers,
  nativeSymbol = "ETH",
}: {
  from: string;
  to: string | null;
  createdContract: string | null;
  method?: string | null;
  nativeValue?: string;
  tokenTransfers: TransferDto[];
  nativeSymbol?: string;
}) {
  return (
    <TxFlowGraph
      from={from}
      to={to}
      createdContract={createdContract}
      method={method}
      nativeValue={nativeValue}
      tokenTransfers={tokenTransfers}
      nativeSymbol={nativeSymbol}
    />
  );
}
