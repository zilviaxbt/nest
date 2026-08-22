import dynamic from "next/dynamic";
import type { TransferDto } from "@/lib/explorer/types";

// React Flow (~100KB gz plus its stylesheet) stays out of the tx route's
// initial JS: the graph chunk streams in after first paint instead of blocking
// it — the same lazy-load treatment the pair page gives BubbleMapPanel
// (app/pair/[pairAddress]/PairDetailClient.tsx).
const TxFlowGraph = dynamic(
  () => import("./graph/TxFlowGraph").then((m) => m.TxFlowGraph),
  { loading: () => <div className="skeleton h-[320px] w-full rounded-lg" /> },
);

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
