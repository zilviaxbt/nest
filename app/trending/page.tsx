import TrendingClient from "./TrendingClient";
import { DensityToggle } from "@/components/layout/DensityToggle";
import { PageHeader } from "@/components/layout/PageHeader";

export const metadata = {
  title: "Trending | Nest",
};

export default function TrendingPage() {
  return (
    <div data-surface="solid" className="page-enter space-y-4">
      <PageHeader breadcrumb={["Markets", "Trending"]} title="Trending">
        <DensityToggle />
      </PageHeader>
      <TrendingClient />
    </div>
  );
}
