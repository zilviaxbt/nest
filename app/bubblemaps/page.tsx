import { redirect } from "next/navigation";

/** Legacy route — Bubble Maps replaced by Nest Maps. */
export default async function BubbleMapsRedirect({
  searchParams,
}: {
  searchParams: Promise<{ address?: string; token?: string; mode?: string }>;
}) {
  const params = await searchParams;
  const q = new URLSearchParams();
  if (params.address) q.set("address", params.address);
  if (params.token) q.set("token", params.token);
  if (params.mode) q.set("mode", params.mode);
  const query = q.toString();
  redirect(`/nestmaps${query ? `?${query}` : ""}`);
}
