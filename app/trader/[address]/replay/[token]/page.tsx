import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import { ReplayPlayer, type ReplayData } from "@/components/trader/ReplayPlayer";
import { env } from "@/lib/env";
import { shortenAddress } from "@/lib/explorer/format";
import { nestApiHeaders } from "@/lib/http/nest-api";
import { getProfiles } from "@/lib/profile/store";

/**
 * One position, played forward (mandate #3.5). The server fetches the whole
 * replay payload so the page arrives complete; the client only animates.
 * Failure renders as unavailable — never as "no trades" (the share-card
 * lesson, learned once already).
 */

const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
export const revalidate = 60;

async function fetchReplay(address: string, token: string): Promise<ReplayData | null | "error"> {
  try {
    const res = await fetch(`${env.NEST_API_URL}/traders/${address}/replay/${token}`, {
      headers: { accept: "application/json", ...nestApiHeaders() },
      next: { revalidate: 60 },
    });
    if (res.status === 404) return null;
    if (!res.ok) return "error";
    return (await res.json()) as ReplayData;
  } catch {
    return "error";
  }
}

type Props = { params: Promise<{ address: string; token: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { address: rawA, token: rawT } = await params;
  if (!ADDR_RE.test(rawA) || !ADDR_RE.test(rawT)) return { title: "Replay | Nest" };
  const address = rawA.toLowerCase();
  const [replay, profiles] = await Promise.all([
    fetchReplay(address, rawT.toLowerCase()),
    getProfiles([address]),
  ]);
  const name = profiles.get(address)?.displayName ?? shortenAddress(address, 6);
  const sym = replay && replay !== "error" ? `$${replay.symbol}` : "a token";
  return {
    title: `${name} × ${sym} replay | Nest`,
    description: `Watch ${name}'s ${sym} position play out on the real chart — every trade a verifiable on-chain receipt.`,
  };
}

export default async function ReplayPage({ params }: Props) {
  const { address: rawA, token: rawT } = await params;
  if (!ADDR_RE.test(rawA) || !ADDR_RE.test(rawT)) notFound();
  const address = rawA.toLowerCase();
  const token = rawT.toLowerCase();

  const [replay, profiles] = await Promise.all([fetchReplay(address, token), getProfiles([address])]);
  const name = profiles.get(address)?.displayName ?? shortenAddress(address, 6);

  return (
    <div className="page-enter mx-auto max-w-3xl space-y-4 px-4 py-8">
      <header className="space-y-1">
        <p className="font-mono text-[10px] uppercase tracking-[0.08em] text-muted-foreground">
          nest · trade replay · verified on-chain
        </p>
        <h1 className="font-display text-[20px] font-semibold leading-tight text-foreground">
          <Link href={`/trader/${address}`} className="hover:text-primary">
            {name}
          </Link>
          {replay && replay !== "error" ? ` × $${replay.symbol}` : ""}
        </h1>
      </header>

      {replay === "error" ? (
        <div className="rounded-lg border border-border bg-card px-5 py-8 text-center">
          <p className="text-[14px] text-foreground">This replay could not be loaded right now.</p>
          <p className="mt-2 text-[12px] text-muted-foreground">
            Nothing is wrong with the position — the data service did not answer. Refresh in a
            moment.
          </p>
        </div>
      ) : replay === null || replay.trades.length === 0 ? (
        <div className="rounded-lg border border-border bg-card px-5 py-8 text-center">
          <p className="text-[14px] text-foreground">
            No indexed trades for this wallet on this token.
          </p>
          <p className="mt-2 text-[12px] text-muted-foreground">
            <Link href={`/trader/${address}`} className="underline underline-offset-2">
              Back to the trader&apos;s record →
            </Link>
          </p>
        </div>
      ) : (
        <ReplayPlayer trader={address} data={replay} />
      )}

      <p className="text-[11px] leading-relaxed text-muted-foreground/70">
        The counter applies Nest&apos;s clamp rule as the tape plays: sells realize profit only
        against inventory the chain shows being bought, at lifetime average cost. A trade without a
        verifiable USD price advances the tape but scores nothing — understated, never inflated.
      </p>
    </div>
  );
}
