import { notFound } from "next/navigation";
import { fetchAssetById } from "@/lib/data/tokens";
import { fetchPools } from "@/lib/data/pools";
import { TokenDetailClient } from "./TokenDetailClient";

type Props = { params: Promise<{ tokenAddress: string }> };

export default async function TokenPage({ params }: Props) {
  const { tokenAddress } = await params;
  const assetId = decodeURIComponent(tokenAddress);
  const [token, allPools] = await Promise.all([
    fetchAssetById(assetId),
    fetchPools({ limit: 100 }),
  ]);
  if (!token) notFound();
  const pairs = allPools.filter(
    (p) =>
      p.token0 === assetId.split("/")[0] ||
      p.token1 === assetId.split("/")[0] ||
      p.pool_name?.includes(assetId.replace(/\//g, "$"))
  );
  return (
    <TokenDetailClient token={token} pairs={pairs.slice(0, 20)} />
  );
}
