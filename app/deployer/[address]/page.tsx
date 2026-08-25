import type { Metadata } from "next";
import Link from "next/link";
import { env } from "@/lib/env";
import { nestApiHeaders } from "@/lib/http/nest-api";
import { DeployerDossierClient, type DeployerDossier } from "./DossierClient";

/**
 * The deployer dossier — the launch-card chip's record, opened up: every
 * launch this wallet made with its judged outcome, the tier math visible,
 * and a Follow button that creates the existing launch-deployer alert.
 *
 * Honesty stack: the same criteria copy as the chips (served with the DTO,
 * never re-typed here), coverage stated before any clean claim, and the
 * behaviour-not-identity line closing the page. A fetch failure renders
 * could-not-load — never "no record".
 */

const ADDR_RE = /^0x[a-fA-F0-9]{40}$/;

async function fetchDossier(address: string): Promise<DeployerDossier | null | "error"> {
  try {
    const res = await fetch(`${env.NEST_API_URL}/deployers/${address}`, {
      headers: nestApiHeaders(),
      next: { revalidate: 60 },
    });
    if (res.status === 404) return null;
    if (!res.ok) return "error";
    return (await res.json()) as DeployerDossier;
  } catch {
    return "error";
  }
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ address: string }>;
}): Promise<Metadata> {
  const { address } = await params;
  return {
    title: "Deployer record | Nest",
    description: `Judged launch record for ${address} on Robinhood Chain — outcomes, not opinions.`,
  };
}

export default async function DeployerPage({
  params,
}: {
  params: Promise<{ address: string }>;
}) {
  const { address } = await params;
  const addr = address.toLowerCase();

  if (!ADDR_RE.test(address)) {
    return (
      <Shell address={address}>
        <p className="text-[12px] text-muted-foreground">Not a valid wallet address.</p>
      </Shell>
    );
  }

  const dossier = await fetchDossier(addr);

  if (dossier === "error") {
    return (
      <Shell address={addr}>
        <p className="text-[14px] font-semibold text-foreground">Could not load this record right now</p>
        <p className="max-w-sm text-[12px] leading-relaxed text-muted-foreground">
          The indexer did not answer. The record may be fine — try again shortly.
        </p>
      </Shell>
    );
  }

  if (dossier === null) {
    return (
      <Shell address={addr}>
        <p className="text-[14px] font-semibold text-foreground">No token launches by this wallet</p>
        <p className="max-w-sm text-[12px] leading-relaxed text-muted-foreground">
          Nothing our launch indexers attribute to this address. Its general activity lives on the{" "}
          <Link href={`/explorer/address/${addr}`} className="text-foreground underline underline-offset-2">
            explorer page
          </Link>
          .
        </p>
      </Shell>
    );
  }

  return <DeployerDossierClient dossier={dossier} />;
}

function Shell({ address, children }: { address: string; children: React.ReactNode }) {
  return (
    <div data-surface="solid" className="page-enter space-y-4">
      <section className="space-y-1">
        <h1 className="terminal-title text-foreground">Deployer record</h1>
        <p className="break-all font-mono text-[11px] text-muted-foreground">{address}</p>
      </section>
      <div className="flex flex-col items-center justify-center gap-3 rounded border border-border/60 bg-card/60 px-6 py-12 text-center">
        {children}
      </div>
    </div>
  );
}
