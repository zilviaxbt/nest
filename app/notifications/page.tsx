import { Suspense } from "react";
import { PageHeader } from "@/components/layout/PageHeader";
import { ScreenerDataAge } from "@/components/home/ScreenerDataAge";
import { AlertsCenterClient } from "./AlertsCenterClient";

export const metadata = {
  title: "Alerts | Nest",
  description:
    "Price-cross, 24h-move and volume alerts on any tracked pair — evaluated live in your browser, delivered as toasts and an inbox.",
};

/**
 * Alerts Center (docs/AURORA.md → "New features" P1 alerts).
 * A DESK route, but its lists are dense data — DECISION D1 puts them on
 * solid ground via data-surface="solid". The data-age tick in the header
 * strip is the same pools feed the alert engine evaluates against.
 *
 * (The breadcrumb prop is gone from PageHeader — the zone crumb lives in the
 * app header now; the tick is the part this page owns.)
 */
export default function NotificationsPage() {
  return (
    <div className="page-enter mx-auto max-w-6xl space-y-4" data-surface="solid">
      <PageHeader title="Alerts">
        <ScreenerDataAge />
      </PageHeader>
      {/* Suspense: the client reads ?create=… (useSearchParams) for the
          pair-page "Create alert" entry point. */}
      <Suspense fallback={null}>
        <AlertsCenterClient />
      </Suspense>
    </div>
  );
}
