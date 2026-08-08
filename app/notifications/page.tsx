import { Suspense } from "react";
import { PageHeader } from "@/components/layout/PageHeader";
import { AlertsCenterClient } from "./AlertsCenterClient";

export const metadata = {
  title: "Alerts | Nest",
  description:
    "Wallet-activity, whale-trade and price-cross alerts, evaluated by the Nest indexer and delivered to your wallet's inbox.",
};

/**
 * Alerts Center (docs/nest-alerts-architecture.md §8). A DESK route, but its
 * lists are dense data — DECISION D1 puts them on solid ground via
 * data-surface="solid". Everything below the header is client-fetched against
 * the alerts BFF with the wallet session token, so nothing here renders from
 * RSC and there is no data-age tick to show: the evaluator's own heartbeat is
 * an ops surface (spec §9), not a page ornament.
 */
export default function NotificationsPage() {
  return (
    <div className="page-enter mx-auto max-w-6xl space-y-4" data-surface="solid">
      <PageHeader title="Alerts" />
      {/* Suspense: the client reads ?create=… (useSearchParams) for the
          pair-page "Create alert" entry point. */}
      <Suspense fallback={null}>
        <AlertsCenterClient />
      </Suspense>
    </div>
  );
}
