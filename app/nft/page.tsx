import type { Metadata } from "next";
import NftLeaderboardClient from "./NftLeaderboardClient";

export const metadata: Metadata = {
  title: "NFT Collections | Nest",
  description:
    "NFT collections on Robinhood Chain ranked by distinct buyers — floors with their provenance, wash-trade flags explained, and AMM volume split out.",
};

export default function NftPage() {
  return (
    <div data-surface="solid" className="page-enter space-y-4">
      <NftLeaderboardClient />
    </div>
  );
}
