import { redirect } from "next/navigation";

type Props = {
  params: Promise<{ walletAddress: string }>;
  searchParams: Promise<{ pair?: string; token?: string }>;
};

/** Legacy per-wallet route — redirects to Nest Maps. */
export default async function NestWalletPage({ params, searchParams }: Props) {
  const { walletAddress } = await params;
  const { pair, token } = await searchParams;

  let wallet = walletAddress;
  try {
    wallet = decodeURIComponent(walletAddress);
  } catch {
    wallet = walletAddress;
  }

  const q = new URLSearchParams();
  q.set("address", wallet);
  if (pair) q.set("pair", pair);
  if (token) q.set("token", token);

  redirect(`/nestmaps?${q.toString()}`);
}
