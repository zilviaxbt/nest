import { LiveFeedClient } from "./LiveFeedClient";

export const metadata = {
  title: "Live Feed | MoonWatcher",
  description: "Real-time global trade feed across all GalaChain DEX pools.",
};

export default function LiveFeedPage() {
  return <LiveFeedClient />;
}
