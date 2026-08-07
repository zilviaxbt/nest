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
 * three client islands: the LiveFeedPanel inside the hero, the LandingTape
 * in the StatusRail (the shared Tape organism), and the RoostStrip in the
 * ProofRow (live top-3 movers).
 */
export async function LandingPage() {
  const live = await fetchLandingStats();

  return (
    <div className="landing-page relative min-h-screen overflow-x-hidden bg-background text-foreground">
      <StatusRail />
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
