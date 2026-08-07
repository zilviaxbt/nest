import { explorerClient } from "@/lib/explorer/client";
import { NATIVE_SYMBOL } from "@/lib/explorer/format";
import { SectionCard, ErrorState, CursorPager } from "@/components/explorer/ui/primitives";
import { TransactionTable } from "@/components/explorer/tables";

export const dynamic = "force-dynamic";

export default async function TransactionsPage({ searchParams }: { searchParams: Promise<{ cursor?: string }> }) {
  const { cursor } = await searchParams;
  const cursorNum = cursor ? Number(cursor) : undefined;
  const data = await explorerClient.listTransactions(25, Number.isFinite(cursorNum) ? cursorNum : undefined);

  if (!data) {
    return (
      <div className="page-enter">
        <ErrorState />
      </div>
    );
  }

  return (
    <div className="page-enter">
      <SectionCard title="Transactions">
        <TransactionTable transactions={data.items} showBlock nativeSymbol={NATIVE_SYMBOL} />
        <CursorPager basePath="/explorer/transactions" nextCursor={data.cursor} />
      </SectionCard>
    </div>
  );
}
