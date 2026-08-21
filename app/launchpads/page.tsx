import { Metadata } from "next";
import { LaunchpadsClient } from "./LaunchpadsClient";

export const metadata: Metadata = {
  title: "Launchpads | Nest",
  description: "Every launchpad on Robinhood Chain — new launches, graduation progress, and per-pad activity",
};

export default function LaunchpadsPage() {
  return (
    <div data-surface="solid" className="page-enter space-y-4">
      <LaunchpadsClient />
    </div>
  );
}
