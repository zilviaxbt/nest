import { SocialClient } from "./SocialClient";
import { PROFILE_DIRECTORY_PAGE_SIZE } from "@/lib/profile/directory-display";
import { listProfiles } from "@/lib/profile/store";
import type { PublicProfile } from "@/lib/profile/types";

export const metadata = {
  title: "Social | Nest",
};

// The Community directory reads the profile store per request.
export const dynamic = "force-dynamic";

export default async function SocialPage() {
  // First directory page server-rendered via a direct store read (same
  // process as the API route) so the community listing is crawlable; a store
  // hiccup degrades to an empty directory, never a broken page.
  let items: PublicProfile[] = [];
  let total = 0;
  try {
    ({ items, total } = await listProfiles({ limit: PROFILE_DIRECTORY_PAGE_SIZE, offset: 0 }));
  } catch {
    /* empty directory */
  }
  return <SocialClient directoryItems={items} directoryTotal={total} />;
}
