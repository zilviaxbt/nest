import { RoostClient } from "./RoostClient";

export const metadata = {
  title: "The Roost | Nest",
  description:
    "Nest's leaderboard room — daily movers, whale wallets from the live tape, and top pools by APR.",
};

/**
 * /leaderboards — THE ROOST (docs/AURORA.md → "New features" P1): the one
 * loud brand room. Loud data on solid calm chrome (MARKETS/INTEL loudness
 * classification), so the route wrapper pins data-surface="solid". All state
 * and fetching live in RoostClient, which also renders the PageHeader so the
 * active tab can drive the data-age tick.
 */
export default function LeaderboardsPage() {
  return (
    <div data-surface="solid" className="page-enter mx-auto w-full max-w-5xl space-y-4">
      <RoostClient />
    </div>
  );
}
