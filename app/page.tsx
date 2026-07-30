import { LandingPage } from "@/components/landing/LandingPage";

export const metadata = {
  title: "Nest — Blockchain Analytics",
  description:
    "Screen markets, track wallets, and trade on Robinhood Chain and other EVM networks.",
  openGraph: {
    title: "Nest — Blockchain Analytics",
    description:
      "Live screener, portfolio, and explorer — chain intelligence in one nest.",
  },
};

export default function HomePage() {
  return <LandingPage />;
}
