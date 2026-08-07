import { Metadata } from "next";
import { LaunchesClient } from "./LaunchesClient";
import { DensityToggle } from "@/components/layout/DensityToggle";
import { PageHeader } from "@/components/layout/PageHeader";

export const metadata: Metadata = {
  title: "New Launches | Nest",
  description: "Most recent token launches from the Robinhood Chain launchpad",
};

export default function LaunchesPage() {
  return (
    <div data-surface="solid" className="page-enter space-y-4">
      <PageHeader breadcrumb={["Markets", "Launches"]} title="New Launches">
        <DensityToggle />
      </PageHeader>
      <LaunchesClient />
    </div>
  );
}
