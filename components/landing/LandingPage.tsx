import { CommandDeckHero } from "@/components/landing/CommandDeckHero";
import { DeckFooter } from "@/components/landing/DeckFooter";
import { FlightDeck } from "@/components/landing/FlightDeck";
import { OneBasketCta } from "@/components/landing/OneBasketCta";
import { OneThread } from "@/components/landing/OneThread";
import { ProofRow } from "@/components/landing/ProofRow";
import { StatusRail } from "@/components/landing/StatusRail";
import { TabGraveyard } from "@/components/landing/TabGraveyard";
import { fetchLandingStats } from "@/lib/landing/fetch-stats";

/**
 * The marketing landing — a live trading command deck. RSC throughout except
 * the LiveFeedPanel island inside the hero.
 */
export async function LandingPage() {
  const live = await fetchLandingStats();

  return (
    <div className="landing-page relative min-h-screen overflow-x-hidden bg-background text-foreground">
      <StatusRail live={live} />
      <main>
        <CommandDeckHero />
        <TabGraveyard />
        <OneThread />
        <FlightDeck />
        <ProofRow live={live} />
        <OneBasketCta />
      </main>
      <DeckFooter />
    </div>
  );
}
