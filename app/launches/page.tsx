import { Metadata } from "next";
import { LaunchesClient } from "./LaunchesClient";

export const metadata: Metadata = {
  title: "New Launches | Nest",
  description: "Most recent token launches from the Robinhood Chain launchpad",
};

export default function LaunchesPage() {
  return (
    <div className="space-y-3">
      <LaunchesClient />
    </div>
  );
}
