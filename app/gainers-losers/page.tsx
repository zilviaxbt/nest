import GainersLosersClient from "./GainersLosersClient";
import { DensityToggle } from "@/components/layout/DensityToggle";
import { PageHeader } from "@/components/layout/PageHeader";

export const metadata = {
  title: "Gainers & Losers | Nest",
  description: "Top gaining and losing tokens by 24h price change on Robinhood Chain DEX.",
};

export default function GainersLosersPage() {
  return (
    <div data-surface="solid" className="page-enter space-y-4">
      <PageHeader breadcrumb={["Markets", "Gainers & Losers"]} title="Gainers & Losers">
        <DensityToggle />
      </PageHeader>
      <GainersLosersClient />
    </div>
  );
}
