import { StatusClient } from "./StatusClient";

export const metadata = {
  title: "Status | Nest",
  description:
    "Live service health for Nest — chain, indexer, trade feed, and API, measured from real probes.",
};

/**
 * /status — the public system-health page (docs/AURORA.md → "New features"
 * P1 "/status + header eggs"; Wave 5 SYSTEM scope). Operational honesty as
 * brand: per-service rows with the CURRENT state read from real sources only
 * — the explorer health probe (chain + indexer, incl. lag), the shared
 * live-trades stamp (feed), and a timed fetch of /api/pools (API). Nest
 * stores no uptime history, so none is drawn: observed windows are labeled
 * "since page open". Terminal grammar on a solid surface; the header eggs
 * link here.
 */
export default function StatusPage() {
  return (
    <div data-surface="solid" className="page-enter mx-auto w-full max-w-3xl space-y-4">
      {/* No page title: the app header's breadcrumb already says SYSTEM /
          STATUS, so the service rows lead the page. */}
      <StatusClient />
    </div>
  );
}
