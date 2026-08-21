import type { NftStandard, StoredLog } from "../types";

/**
 * One canonical NFT leg decoded out of a venue fill event. The normalizer maps
 * legs 1:1 onto nft_sales rows: (txHash, logIndex) come from the fill log,
 * fillIndex is the leg ordinal within the event.
 */
export interface DecodedNftFillLeg {
  /** Leg ordinal within the fill event (nft_sales PK third component). */
  fillIndex: number;
  contract: string;
  tokenId: string;
  standard: NftStandard;
  /** ERC-1155 quantity ("1" for ERC-721). */
  amount: string;
  /**
   * Buyer/seller from the event's own orientation. Either may be the zero
   * address when the event genuinely does not carry the party (e.g. Seaport
   * matchOrders emits recipient=0x0) — the normalizer patches those from the
   * same-tx nft_transfers join, never guesses.
   */
  buyer: string;
  seller: string;
  /**
   * Whether the event carried an unambiguous payment for this leg. When false
   * (mixed currencies, NFT-for-NFT trades), currency/priceRaw are zeroed and
   * price_native stays null — the sale row is KEPT, honestly unpriced.
   */
  priced: boolean;
  /** ERC-20 currency address, or null for the native asset. Meaningless when !priced. */
  currency: string | null;
  /** Exact raw currency units allocated to this leg (pro-rata across legs). */
  priceRaw: string;
}

/**
 * What a venue fill decoder returns for one stored log:
 *  - `fills`: complete legs (possibly zero when the order had no NFT side);
 *  - `needs-item-join`: the event lacks item legs entirely — the normalizer
 *    joins nft_transfers/nft_1155_transfers on tx_hash and allocates the
 *    payment across the joined legs;
 *  - `null`: malformed data — skip, never guess (the raw log stays stored).
 */
export type VenueFillDecodeResult =
  | { kind: "fills"; legs: DecodedNftFillLeg[] }
  | {
      kind: "needs-item-join";
      buyer: string | null;
      seller: string | null;
      priced: boolean;
      currency: string | null;
      priceRaw: string;
    }
  | null;

export type VenueFillDecoder = (log: StoredLog) => VenueFillDecodeResult;
