import { notFound, redirect } from "next/navigation";
import { getServices } from "@/blockchain";
import { decodePoolNameFromUrl, encodePoolNameForUrl } from "@/lib/utils";
import { PairDetailShell } from "./PairDetailShell";

type Props = { params: Promise<{ pairAddress: string }> };

export default async function PairPage({ params }: Props) {
  const { pairAddress } = await params;
  let poolName = decodePoolNameFromUrl(pairAddress);
  if (!poolName.includes("/")) {
    try {
      poolName = decodeURIComponent(pairAddress);
    } catch {
      poolName = pairAddress;
    }
  }

  const { pools } = getServices();
  let pool = await pools.fetchPoolById(poolName);

  if (!pool && poolName.includes("/")) {
    const parts = poolName.split("/");
    if (parts.length >= 2) {
      const candidates = await pools.fetchPools({
        limit: 50,
        token0: parts[0].trim(),
        token1: parts[1].trim(),
      });
      pool = candidates[0] ?? null;
      if (pool) redirect(`/pair/${encodePoolNameForUrl(pool.pool_name)}`);
    }
  }

  if (!pool) notFound();
  const canonicalAddress = encodePoolNameForUrl(pool.pool_name);
  return <PairDetailShell pool={pool} poolAddress={canonicalAddress} />;
}
