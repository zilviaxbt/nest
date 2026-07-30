import { redirect } from "next/navigation";

export default async function AddressAlias({ params }: { params: Promise<{ address: string }> }) {
  const { address } = await params;
  redirect(`/explorer/address/${address}`);
}
