import { Metadata } from "next";
import { LaunchesClient } from "./LaunchesClient";

export const metadata: Metadata = {
  title: "New Launches | MoonWatcher",
  description: "Most recent token launches from Pump.gala.com (GalaChain launchpad)",
};

export default function LaunchesPage() {
  return (
    <div className="space-y-3">
      <LaunchesClient />
    </div>
  );
}
