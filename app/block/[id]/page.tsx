import { redirect } from "next/navigation";

export default async function BlockAlias({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  redirect(`/explorer/block/${id}`);
}
