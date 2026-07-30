import { redirect } from "next/navigation";

interface SwapPageProps {
  searchParams: Promise<{
    chainId?: string;
    tokenOut?: string;
    fromChainId?: string;
    tokenIn?: string;
  }>;
}

/** Legacy /swap route — My Nest now lives at `/my-nest`. */
export default async function SwapPage({ searchParams }: SwapPageProps) {
  const sp = await searchParams;
  const q = new URLSearchParams();
  if (sp.chainId) q.set("chainId", sp.chainId);
  if (sp.tokenOut) q.set("tokenOut", sp.tokenOut);
  if (sp.fromChainId) q.set("fromChainId", sp.fromChainId);
  if (sp.tokenIn) q.set("tokenIn", sp.tokenIn);
  const qs = q.toString();
  redirect(qs ? `/my-nest?${qs}` : "/my-nest");
}
