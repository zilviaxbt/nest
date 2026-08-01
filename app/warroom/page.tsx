import { notFound } from "next/navigation";

import { warroomEnabled } from "@/lib/warroom/access";
import { WarRoomClient } from "./WarRoomClient";

export const metadata = {
  title: "War Room | Nest",
};

// Gating reads runtime env — never bake the enabled state into a static page.
export const dynamic = "force-dynamic";

/**
 * Operator system map: RPC sources → indexer/explorer roles → stores → API →
 * web → browser, fed by the redacted /api/warroom aggregate. Enabled by default
 * outside production; in production it 404s unless NEST_WARROOM_ENABLED=true
 * (see .env.example), so the page's existence leaks nothing.
 */
export default function WarRoomPage() {
  if (!warroomEnabled()) notFound();
  return <WarRoomClient />;
}
