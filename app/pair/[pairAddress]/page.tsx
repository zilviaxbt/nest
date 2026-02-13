import { notFound, redirect } from "next/navigation";
import { fetchPoolByPoolName, fetchPoolByTokenPath } from "@/lib/data/pools";
import { decodePoolNameFromUrl, encodePoolNameForUrl } from "@/lib/utils";
import { PairDetailClient } from "./PairDetailClient";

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
  let pool = await fetchPoolByPoolName(poolName);
  if (!pool && poolName.includes("/")) {
    const parts = poolName.split("/");
    if (parts.length >= 2) {
      pool = await fetchPoolByTokenPath(parts[0].trim(), parts[1].trim());
      if (pool) redirect(`/pair/${encodePoolNameForUrl(pool.pool_name)}`);
    }
  }
  if (!pool) notFound();
  const canonicalAddress = encodePoolNameForUrl(pool.pool_name);
  return <PairDetailClient pool={pool} poolAddress={canonicalAddress} />;
}
