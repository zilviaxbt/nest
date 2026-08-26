/**
 * NftCollectionRow → FanPair — the mapping that lets the NFT page speak the
 * fan and mini-card organisms instead of growing lookalikes (owner-approved
 * plan, 2026-08-26). Pure and node-testable; the page passes its already
 * sorted, already windowed leaderboard rows straight through.
 *
 * The card face is the DEX grammar wearing collection numbers: the foot
 * override carries Floor / Vol / Sales / Hodl (all native-denominated or
 * counts — a collection has no USD price row), the provenance chip carries
 * the token standard, and a wash_score at or over the flag threshold rides
 * the badge slot so a suspect collection is marked in the gallery exactly as
 * it is in the table.
 */

import type { FanPair } from "@/components/home/HotPairsFan";
import { NATIVE_SYMBOL } from "@/lib/explorer/format";
import { EM_DASH } from "@/lib/format";
import {
  collectionLabel,
  formatCount,
  formatNativeAmount,
  standardChip,
  washChip,
  type NftCollectionRow,
} from "@/lib/nft/leaderboard";
import { displayImageUrl } from "@/lib/nft/collection";

export function nftRowToFanPair(row: NftCollectionRow): FanPair {
  const wash = washChip(row);
  const standard = standardChip(row.standard);
  return {
    key: row.contract,
    href: `/nft/${row.contract}`,
    symbol: collectionLabel(row),
    // Empty quote lets the header's second line fall through to the chip.
    quote: "",
    image: displayImageUrl(row.imageUrl),
    // Unused behind the foot override, but FanPair requires them; zeros and
    // nulls keep the header honest (price renders as an em dash, no % line).
    volume24h: 0,
    change24h: null,
    priceUsd: null,
    chip: standard ? { text: standard } : undefined,
    badge: wash ? { text: "wash?", tone: "bg-heat/20 text-heat" } : undefined,
    foot: [
      [`Floor ${NATIVE_SYMBOL}`, formatNativeAmount(row.floor_native) ?? EM_DASH],
      [`Vol ${NATIVE_SYMBOL}`, formatNativeAmount(row.volume_native) ?? EM_DASH],
      ["Sales", formatCount(row.sale_count) ?? EM_DASH],
      ["Hodl", formatCount(row.holders) ?? EM_DASH],
    ],
  };
}

/**
 * The hero fan's deck: the ranked rows re-ordered so collections WITH artwork
 * lead. Only 3.7% of all collections carry a cover today, so an unpreferring
 * fan would deal a hand of letter avatars; within each group the incoming
 * (sort-ranked) order is preserved, so the fan still reflects the active sort.
 */
export function heroFanRows(rows: NftCollectionRow[], count: number): NftCollectionRow[] {
  const withArt: NftCollectionRow[] = [];
  const without: NftCollectionRow[] = [];
  for (const row of rows) {
    (displayImageUrl(row.imageUrl) ? withArt : without).push(row);
  }
  return [...withArt, ...without].slice(0, count);
}
