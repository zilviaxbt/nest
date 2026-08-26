import { LiveFeedClient } from "./LiveFeedClient";

export const metadata = {
  title: "Live Feed | Nest",
  description: "Real-time global trade feed across all Robinhood Chain DEX pools.",
};

/**
 * INTEL route — loud data on solid calm chrome (docs/AURORA.md → Shape &
 * elevation, DECISION D1): data-surface="solid" grounds every panel, and
 * the page-enter wrapper runs the one sanctioned route entrance.
 */
export default function LiveFeedPage() {
  return (
    <div data-surface="solid" className="page-enter">
      <LiveFeedClient />
    </div>
  );
}
