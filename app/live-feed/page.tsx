import { LiveFeedClient } from "./LiveFeedClient";

export const metadata = {
  title: "Live Feed | Nest",
  description: "Real-time global trade feed across all Robinhood Chain DEX pools.",
};

export default function LiveFeedPage() {
  return <LiveFeedClient />;
}
