import { PageHeader } from "@/components/layout/PageHeader";
import { FirstFlightClient } from "./FirstFlightClient";

export const metadata = {
  title: "First Flight | Nest",
  description:
    "A one-minute setup: connect a wallet (optional), pick a theme and density, and star your first tokens.",
};

/**
 * /first-time — rebuilt as First Flight (Aurora Wave 5, docs/AURORA.md →
 * "New features" P1 / "Rollout waves" WAVE 5). Server shell only: page-header
 * grammar + page-enter; the 3-step flow, the done-flag guard, and the
 * one-time egg-crack payoff live in FirstFlightClient.
 */
export default function FirstTimePage() {
  return (
    <div className="page-enter mx-auto max-w-2xl space-y-4">
      <PageHeader breadcrumb={["System", "First Flight"]} title="First Flight" />
      <FirstFlightClient />
    </div>
  );
}
