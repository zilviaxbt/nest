import { redirect } from "next/navigation";

// /socials moved to /contactus. The permanent redirect lives in next.config.ts;
// this stub only exists because the stale .next dev-cache types still reference
// this route — the whole app/socials directory can be deleted after the next
// dev-server restart regenerates .next/types.
export default function SocialsPage() {
  redirect("/contactus");
}
