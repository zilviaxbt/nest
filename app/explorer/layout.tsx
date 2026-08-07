import type { Metadata } from "next";
import { Suspense, type ReactNode } from "react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { explorerClient } from "@/lib/explorer/client";
import { explorerFlags } from "@/lib/explorer/flags";
import { ExplorerSearch } from "@/components/explorer/ExplorerSearch";
import { IndexerStatusBanner } from "@/components/explorer/ui/IndexerStatusBanner";

export const metadata: Metadata = {
  title: "Nest Explorer — Robinhood Chain",
  description: "Visual, interactive block explorer for Robinhood Chain. Inspect blocks, transactions, wallets, tokens, contracts, and on-chain relationships.",
};

const TABS = [
  { href: "/explorer", label: "Overview" },
  { href: "/explorer/blocks", label: "Blocks" },
  { href: "/explorer/transactions", label: "Transactions" },
];

/**
 * Streams in after first paint so the explorer shell never blocks on the
 * backend health round-trip (worst case was a 15s frozen navigation).
 */
async function ExplorerIndexerStatus() {
  const health = await explorerClient.health();
  return (
    <IndexerStatusBanner
      indexedBlock={health?.indexedBlock ?? null}
      chainHead={health?.chainHead ?? null}
      lag={health?.lag ?? null}
    />
  );
}

export default function ExplorerLayout({ children }: { children: ReactNode }) {
  if (!explorerFlags.enabled) notFound();

  return (
    <div className="mx-auto w-full max-w-7xl">
      <div className="sticky top-0 z-30 -mx-4 border-b border-border bg-background/80 px-4 py-3 backdrop-blur">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center">
          <Link href="/explorer" className="flex shrink-0 items-center gap-2">
            <span className="text-base font-bold tracking-tight text-foreground">Nest Explorer</span>
            <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-primary">RHC · {explorerFlags.chainId}</span>
          </Link>
          <div className="flex-1 lg:max-w-2xl">
            <ExplorerSearch />
          </div>
          <div className="hidden shrink-0 lg:block">
            <Suspense fallback={null}>
              <ExplorerIndexerStatus />
            </Suspense>
          </div>
        </div>
        <nav className="mt-3 flex items-center gap-1 text-sm">
          {TABS.map((t) => (
            <Link key={t.href} href={t.href} className="rounded-md px-3 py-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground">
              {t.label}
            </Link>
          ))}
        </nav>
      </div>
      <div className="py-5">{children}</div>
    </div>
  );
}
