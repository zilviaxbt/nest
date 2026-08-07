import { LandingPage } from "@/components/landing/LandingPage";

export const metadata = {
  title: "Nest — Every egg. One basket. On purpose.",
  description:
    "Screener, swap, explorer, wallet maps, portfolio, and live feed — the entire on-chain stack for Robinhood Chain + EVM in one window.",
  openGraph: {
    title: "Nest — Every egg. One basket. On purpose.",
    description:
      "The on-chain everything-app: screen, trace, chart, and act without leaving the window.",
  },
};

export default function HomePage() {
  return <LandingPage />;
}
