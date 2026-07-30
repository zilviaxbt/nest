import { redirect } from "next/navigation";

export default async function TxAlias({ params }: { params: Promise<{ hash: string }> }) {
  const { hash } = await params;
  redirect(`/explorer/tx/${hash}`);
}
