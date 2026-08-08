import { Suspense } from "react";
import { PageHeader } from "@/components/layout/PageHeader";
import { ScreenerDataAge } from "@/components/home/ScreenerDataAge";
import { AlertsCenterClient } from "./AlertsCenterClient";

export const metadata = {
  title: "Alerts | Nest",
  description:
    "Price-cross, 24h-move and volume alerts on any tracked pair — watched on Nest's servers, so they fire with this tab closed, and delivered to your wallet's inbox.",
};

/**
 * Alerts Center (docs/AURORA.md → "New features" P1 alerts;
 * docs/nest-alerts-architecture.md).
 * A DESK route, but its lists are dense data — DECISION D1 puts them on
 * solid ground via data-surface="solid".
 *
 * Evaluation is SERVER-side (the backend evaluator + SnapshotWatcher), so an
 * alert fires whether or not this page is open. The data-age tick in the header
 * strip belongs to the pools feed the create form prices its picker from — the
 * same rollup the backend compares against, not a second engine.
 *
 * (The breadcrumb prop is gone from PageHeader — the zone crumb lives in the
 * app header now; the tick is the part this page owns.)
 */
export default function NotificationsPage() {
  return (
    <div className="page-enter mx-auto max-w-6xl space-y-4" data-surface="solid">
      {/* No page title: the app header's breadcrumb already says DESK /
          ALERTS. The strip stays only to carry the tick — this page has no
          description line and the book below is a two-column grid with no
          toolbar row to hang it on. */}
      <PageHeader>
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
