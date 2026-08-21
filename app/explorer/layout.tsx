import type { Metadata } from "next";
import type { ReactNode } from "react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { explorerFlags } from "@/lib/explorer/flags";
import { ExplorerSearch } from "@/components/explorer/ExplorerSearch";
import { ExplorerNavTabs } from "@/components/explorer/ui/ExplorerNavTabs";

export const metadata: Metadata = {
  title: "Nest Explorer — Robinhood Chain",
  description: "Visual, interactive block explorer for Robinhood Chain. Inspect blocks, transactions, wallets, tokens, contracts, and on-chain relationships.",
};

/**
 * Explorer shell — Aurora Wave 4. INTEL routes are SOLID surfaces
 * (docs/AURORA.md → Shape & elevation, DECISION D1): the wrapper declares
 * data-surface="solid" for every explorer route. The header strip speaks the
 * page-header grammar (mono breadcrumb voice, page-level tab bar); it is
 * solid ground — the only sanctioned blur is the L3 backdrop.
 *
 * OWNER RULING (2026-08-21): the indexer freshness chip that used to close
 * this strip is gone. Robinhood Chain mints a block roughly every second, so
 * the banner's `lag > 5` threshold tripped during entirely normal operation
 * and read as a fault to anyone who did not know the chain's cadence.
 * IndexerStatusBanner itself is KEPT, not deleted: it is the honest-freshness
 * implementation and can come back behind a threshold that reflects 1s blocks
 * (minutes of lag, not blocks). Dropping it also removes an explorerClient
 * .health() round-trip from every explorer page render.
 */
export default function ExplorerLayout({ children }: { children: ReactNode }) {
  if (!explorerFlags.enabled) notFound();

  return (
    <div data-surface="solid" className="mx-auto w-full max-w-7xl">
      <div className="sticky top-0 z-30 -mx-4 border-b border-border bg-background px-4 pt-3">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center">
          <Link
            href="/explorer"
            className="flex shrink-0 items-center gap-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            <span className="terminal-title transition-colors duration-150 hover:text-foreground">
              Intel / Explorer
            </span>
            <span className="rounded bg-primary/10 px-1.5 py-0.5 font-mono text-[10px] text-primary">
              RHC · {explorerFlags.chainId}
            </span>
          </Link>
          <div className="flex-1 lg:max-w-2xl">
            <ExplorerSearch />
          </div>
        </div>
        <div className="mt-1">
          <ExplorerNavTabs />
        </div>
      </div>
      <div className="py-5">{children}</div>
    </div>
  );
}
