import { notFound, redirect } from "next/navigation";

import { profileSlug } from "@/lib/profile/slug";
import { getProfileByName } from "@/lib/profile/store";
import type { PublicProfile } from "@/lib/profile/types";

export const dynamic = "force-dynamic";

/** Store hiccups (Redis blip) must 404 the vanity URL, not crash it. */
async function getProfileByNameSafe(name: string): Promise<PublicProfile | null> {
  try {
    return await getProfileByName(name);
  } catch {
    return null;
  }
}

/**
 * /u/<name> — vanity alias for a claimed profile. This page deliberately
 * renders nothing: it resolves the slug and redirects to the explorer address
 * page, which is the ONE canonical profile surface — so shared vanity links
 * canonicalize instead of forking into a second profile page to maintain.
 */
export default async function VanityProfilePage({
  params,
}: {
  params: Promise<{ name: string }>;
}) {
  const { name } = await params;

  // The URL segment arrives percent-encoded; a malformed sequence is just an
  // unknown name, never a 500.
  let decoded = name;
  try {
    decoded = decodeURIComponent(name);
  } catch {
    /* keep raw */
  }

  // Lenient resolution: "/u/Moon-Walker" and "/u/moon%20walker" normalize to
  // the same slug the uniqueness index uses, so any casing/spacing of a name
  // someone types still lands. Empty slugs are non-addressable by design.
  if (!profileSlug(decoded)) notFound();
  const profile = await getProfileByNameSafe(decoded);
  if (!profile) notFound();

  redirect(`/explorer/address/${profile.address}`);
}
