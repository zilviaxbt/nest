import type { Metadata } from "next";
import Link from "next/link";
import { env } from "@/lib/env";
import { nestApiHeaders } from "@/lib/http/nest-api";
import { parseCollectionDetail, type CollectionDetail } from "@/lib/nft/collection";
import { CollectionClient } from "./CollectionClient";

/**
 * NFT Stage B — the per-collection surface the leaderboard links into.
 * Server shell fetches the detail once (real <title>, honest error states);
 * the client half owns the window switcher and the cursor-paged sales tape.
 *
 * Same honesty stack as /nft: floors never render without their source, the
 * wash panel explains detectors rather than delivering verdicts, and the
 * venue split shows the unattributed slice instead of hiding it.
 */

const ADDR_RE = /^0x[a-fA-F0-9]{40}$/;

async function fetchDetail(contract: string): Promise<CollectionDetail | null | "error"> {
  try {
    const res = await fetch(`${env.NEST_API_URL}/explorer/nft/collections/${contract}`, {
      headers: nestApiHeaders(),
      next: { revalidate: 20 },
    });
    if (res.status === 404) return null;
    if (!res.ok) return "error";
    return parseCollectionDetail(await res.json()) ?? "error";
  } catch {
    return "error";
  }
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ contract: string }>;
}): Promise<Metadata> {
  const { contract } = await params;
  if (!ADDR_RE.test(contract)) return { title: "Collection | Nest" };
  const detail = await fetchDetail(contract.toLowerCase());
  const name = detail && detail !== "error" ? detail.name : null;
  return {
    title: `${name ?? "Collection"} | Nest NFT`,
    description: `Indexed sales, wash context, and venue split for ${name ?? contract} on Robinhood Chain.`,
  };
}

export default async function NftCollectionPage({
  params,
}: {
  params: Promise<{ contract: string }>;
}) {
  const { contract } = await params;
  const addr = contract.toLowerCase();

  if (!ADDR_RE.test(contract)) {
    return (
      <Shell contract={contract}>
        <p className="text-[12px] text-muted-foreground">Not a valid collection address.</p>
        <BackLink />
      </Shell>
    );
  }

  const detail = await fetchDetail(addr);

  // Fetch failure ≠ empty collection: the two states must never share copy —
  // caching "no history" over a blip would be publishing a lie.
  if (detail === "error") {
    return (
      <Shell contract={addr}>
        <p className="text-[14px] font-semibold text-foreground">This collection could not be loaded right now</p>
        <p className="max-w-sm text-[12px] leading-relaxed text-muted-foreground">
          The indexer did not answer. The collection may be fine — try again shortly.
        </p>
        <BackLink />
      </Shell>
    );
  }

  if (detail === null) {
    return (
      <Shell contract={addr}>
        <p className="text-[14px] font-semibold text-foreground">No indexed sales for this collection</p>
        <p className="max-w-sm text-[12px] leading-relaxed text-muted-foreground">
          Nothing our Seaport-era decoders recognize as a sale has touched this contract.
        </p>
        <BackLink />
      </Shell>
    );
  }

  return <CollectionClient initialDetail={detail} contract={addr} />;
}

function Shell({ contract, children }: { contract: string; children: React.ReactNode }) {
  return (
    <div data-surface="solid" className="page-enter space-y-4">
      <section className="space-y-1">
        <h1 className="terminal-title text-foreground">Collection</h1>
        <p className="break-all font-mono text-[11px] text-muted-foreground">{contract}</p>
      </section>
      <div className="flex flex-col items-center justify-center gap-3 rounded border border-border/60 bg-card/60 px-6 py-12 text-center">
        {children}
      </div>
    </div>
  );
}

function BackLink() {
  return (
    <Link
      href="/nft"
      className="inline-flex h-8 items-center rounded border border-border bg-secondary/50 px-3 text-[12px] font-medium text-foreground transition-colors duration-150 hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
    >
      ← Back to collections
    </Link>
  );
}
