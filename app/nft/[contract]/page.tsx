import type { Metadata } from "next";
import Link from "next/link";

export const metadata: Metadata = {
  title: "Collection | Nest",
  description: "NFT collection detail on Robinhood Chain.",
};

/**
 * Stage B stub — leaderboard rows link here so nothing is a dead end, but
 * the detail surface (sales tape, floor history, holder map) ships with NFT
 * Stage B. No data work happens on this page by design.
 */
export default async function NftCollectionStubPage({
  params,
}: {
  params: Promise<{ contract: string }>;
}) {
  const { contract } = await params;
  return (
    <div data-surface="solid" className="page-enter space-y-4">
      <section className="space-y-1">
        <h1 className="terminal-title text-foreground">Collection</h1>
        <p className="break-all font-mono text-[11px] text-muted-foreground">{contract}</p>
      </section>
      <div className="flex flex-col items-center justify-center gap-3 rounded border border-border/60 bg-card/60 px-6 py-12 text-center">
        {/* Plain voice, no Clash headline: the display-face leash enumerates
            its surfaces per-file; a Stage B stub doesn't earn one. */}
        <p className="text-[16px] font-semibold leading-tight text-foreground">
          Collection detail ships in Stage B
        </p>
        <p className="max-w-sm text-[12px] leading-relaxed text-muted-foreground">
          The per-collection surface — sales tape, floor history, holders — is the next stage of
          the NFT build. For now the leaderboard carries everything indexed.
        </p>
        <Link
          href="/nft"
          className="inline-flex h-8 items-center rounded border border-border bg-secondary/50 px-3 text-[12px] font-medium text-foreground transition-colors duration-150 hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          ← Back to collections
        </Link>
      </div>
    </div>
  );
}
