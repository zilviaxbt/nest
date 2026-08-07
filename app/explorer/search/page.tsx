import Link from "next/link";
import { explorerClient } from "@/lib/explorer/client";
import { shortenAddress } from "@/lib/explorer/format";
import { SectionCard, EmptyState, ErrorState } from "@/components/explorer/ui/primitives";
import type { SearchResult } from "@/lib/explorer/types";

export const dynamic = "force-dynamic";

function routeFor(r: SearchResult): string {
  switch (r.type) {
    case "transaction": return `/explorer/tx/${r.hash}`;
    case "block": return `/explorer/block/${r.number ?? r.hash}`;
    case "token": return `/explorer/token/${r.address}`;
    case "contract": return `/explorer/contract/${r.address}`;
    case "pool": return `/explorer/pool/${r.address}`;
    default: return `/explorer/address/${r.address}`;
  }
}

export default async function SearchPage({ searchParams }: { searchParams: Promise<{ q?: string }> }) {
  const { q } = await searchParams;
  const query = (q ?? "").trim();
  const data = query.length >= 2 ? await explorerClient.search(query, 25) : { results: [] };
  const failed = query.length >= 2 && data === null;
  const results = data?.results ?? [];

  return (
    <div className="page-enter">
      <SectionCard title={query ? `Results for “${query}”` : "Search"}>
        {failed ? (
          <ErrorState title="Search unavailable" description="The explorer backend didn’t respond. Try again in a moment." />
        ) : results.length === 0 ? (
          <EmptyState title={query ? "No indexed results" : "Enter a query"} description="Search by address, transaction hash, block number, token, contract, or label." />
        ) : (
          <ul className="divide-y divide-border/50">
            {results.map((r, i) => (
              <li key={`${r.type}-${i}`}>
                <Link
                  href={routeFor(r)}
                  className="flex items-center justify-between gap-3 px-2 py-3 transition-colors duration-150 hover:bg-primary/[0.06] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                >
                  <span className="flex min-w-0 items-center gap-2">
                    {/* Type chip — the neutral furniture voice (mono 11px). */}
                    <span className="inline-flex h-6 shrink-0 items-center rounded border border-border bg-card/60 px-2 font-mono text-[11px] text-muted-foreground">{r.type}</span>
                    <span className="truncate text-[13px] text-foreground">{r.displayName || r.name || r.symbol || (r.type === "block" ? `Block #${r.number}` : shortenAddress(r.address ?? r.hash, 8))}</span>
                  </span>
                  {(r.address || r.hash) && (
                    <span className="shrink-0 font-mono text-xs text-muted-foreground" title={r.address ?? r.hash ?? undefined}>
                      {shortenAddress(r.address ?? r.hash, 6)}
                    </span>
                  )}
                </Link>
              </li>
            ))}
          </ul>
        )}
      </SectionCard>
    </div>
  );
}
