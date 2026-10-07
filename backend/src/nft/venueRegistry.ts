/**
 * NFT venue registry — the single in-code source of truth for which NFT
 * marketplaces/AMMs exist on Robinhood Chain, which fill events attribute a
 * sale to them, and how their listings materialize. Mirrors the launchpad
 * registry style (backend/src/launchpads/registry.ts): a flat seeded array
 * plus prebuilt lookup maps.
 *
 * Attribution requires `fillTopics` AND `settlementContracts` — the venue's settlement/fill
 * events. The NftSaleNormalizer pulls stored logs by these topics and runs the
 * venue's `decoder` over each. A venue with empty fillTopics is REGISTERED but
 * not yet attributable — the discovery script
 * (backend/scripts/discover-nft-venues.mjs) surfaces the real topic0s and
 * settlement contracts for a HUMAN to fill in. ABIs are never guessed.
 */

import type { VenueFillDecoder } from "./types";
import { decodeSeaportOrderFulfilled, SEAPORT_ORDER_FULFILLED_TOPIC } from "./decoders/seaport";

/** How a venue's listings materialize (drives the nft_listings listing_class). */
export type NftListingClass = "onchain" | "offchain" | "amm";

export interface NftVenueEntry {
  /** Stable identifier — the nft_sales.venue value. */
  readonly slug: string;
  /** Human-readable venue name for the UI. */
  readonly name: string;
  /** topic0s of the venue's fill/settlement events (empty = not yet attributable). */
  readonly fillTopics: readonly string[];
  /** Decoder for the fill events, or null while the ABI is unconfirmed. */
  readonly decoder: VenueFillDecoder | null;
  /** Authorized fill emitters (lowercased), also excluded as fallback mediators. */
  readonly settlementContracts: readonly string[];
  readonly listingClass: NftListingClass;
  /**
   * UI checkout affordance tier: 0 = view-only (no checkout path),
   * 1 = link-out to the venue, 2 = native in-app checkout.
   */
  readonly checkoutTier: number;
}

/** The fallback bucket: mediated sales the matcher found but no venue claimed. */
export const UNATTRIBUTED_VENUE = "unattributed";

export const NFT_VENUES: readonly NftVenueEntry[] = [
  {
    slug: "seaport",
    name: "Seaport",
    // OrderFulfilled — verified against the box's logs table (~500k events/7d).
    fillTopics: [SEAPORT_ORDER_FULFILLED_TOPIC],
    decoder: decodeSeaportOrderFulfilled,
    // Canonical Seaport 1.6 deploy, CONFIRMED on Robinhood Chain by
    // discover-nft-venues.mjs 2026-08-22: 804,940 mediated NFT movements
    // across 2,508 collections in 14d — the only venue above threshold.
    settlementContracts: ["0x0000000000000068f116a894984e2db1123eb395"],
    listingClass: "offchain",
    checkoutTier: 1,
  },
  {
    // Fallback bucket for the normalizer's mediated-sale matcher. No topics,
    // no decoder — rows land here with venue='unattributed' by construction.
    slug: UNATTRIBUTED_VENUE,
    name: "Unattributed",
    fillTopics: [],
    decoder: null,
    settlementContracts: [],
    listingClass: "onchain",
    checkoutTier: 0,
  },
  {
    slug: "rhino",
    name: "Rhino",
    // TODO: fill from discover-nft-venues.mjs output (settlement contract +
    // fill topic0s + a verified ABI). Do NOT guess ABIs.
    fillTopics: [],
    decoder: null,
    settlementContracts: [],
    listingClass: "onchain",
    checkoutTier: 0,
  },
  {
    slug: "hood",
    name: "Hood",
    // TODO: fill from discover-nft-venues.mjs output. Do NOT guess ABIs.
    fillTopics: [],
    decoder: null,
    settlementContracts: [],
    listingClass: "onchain",
    checkoutTier: 0,
  },
  {
    slug: "clutch",
    name: "Clutch",
    // TODO: fill from discover-nft-venues.mjs output. Do NOT guess ABIs.
    fillTopics: [],
    decoder: null,
    settlementContracts: [],
    listingClass: "offchain",
    checkoutTier: 0,
  },
  {
    slug: "anvil-amm",
    name: "Anvil AMM",
    // TODO: fill from discover-nft-venues.mjs output (pool factory + swap
    // event topic0s). Sales decoded here get kind='amm_swap', NEVER 'sale'.
    fillTopics: [],
    decoder: null,
    settlementContracts: [],
    listingClass: "amm",
    checkoutTier: 0,
  },
];

const BY_SLUG = new Map<string, NftVenueEntry>(NFT_VENUES.map((v) => [v.slug, v]));

const BY_FILL_TOPIC = new Map<string, NftVenueEntry>();
const SETTLEMENT_CONTRACTS = new Set<string>();
for (const venue of NFT_VENUES) {
  for (const t of venue.fillTopics) BY_FILL_TOPIC.set(t.toLowerCase(), venue);
  for (const c of venue.settlementContracts) SETTLEMENT_CONTRACTS.add(c.toLowerCase());
}

/** The venue whose fill event has this topic0, if any. */
export function venueByFillTopic(topic0: string): NftVenueEntry | undefined {
  return BY_FILL_TOPIC.get(topic0.toLowerCase());
}

export function venueBySlug(slug: string): NftVenueEntry | undefined {
  return BY_SLUG.get(slug.toLowerCase());
}

/** Every registered venue (zero-topic entries included). */
export function allNftVenues(): readonly NftVenueEntry[] {
  return NFT_VENUES;
}

/** All fill topic0s any registered venue claims (the normalizer's log filter). */
export function allFillTopics(): string[] {
  return [...BY_FILL_TOPIC.keys()];
}

/** Whether this address is a known venue settlement contract. */
export function isSettlementContract(address: string): boolean {
  return SETTLEMENT_CONTRACTS.has(address.toLowerCase());
}
