import type { StoredLog } from "../../types";
import { addressFromTopic } from "../../indexers/core/decode";
import type { DecodedNftFillLeg, VenueFillDecodeResult } from "../types";

/**
 * keccak256("OrderFulfilled(bytes32,address,address,address,(uint8,address,uint256,uint256)[],(uint8,address,uint256,uint256,address)[])")
 * — verified against the live logs table (~500k events in the 7d window).
 */
export const SEAPORT_ORDER_FULFILLED_TOPIC =
  "0x9d9af8e38d66c62e2c12f0225249fd9d721c54b83f48d9352c97c6cacdcb6f31";

/** Seaport ItemType enum (v1.1+). 4/5 are criteria types, resolved before emit. */
const ITEM_NATIVE = 0n;
const ITEM_ERC20 = 1n;
const ITEM_ERC721 = 2n;
const ITEM_ERC1155 = 3n;

/**
 * Hard bound on offer/consideration lengths. Real fills are gas-bounded far
 * below this; a longer "array" is malformed/hostile data and the whole log is
 * skipped (decode.ts MAX_1155_BATCH idiom).
 */
const MAX_ITEMS = 256;

/** Split ABI data into 32-byte words as bigints, or null when not word-aligned. */
function dataWords(data: string): bigint[] | null {
  if (!data || !data.startsWith("0x")) return null;
  const hex = data.slice(2);
  if (hex.length === 0 || hex.length % 64 !== 0) return null;
  const out: bigint[] = [];
  try {
    for (let i = 0; i < hex.length; i += 64) out.push(BigInt("0x" + hex.slice(i, i + 64)));
  } catch {
    return null;
  }
  return out;
}

/** Lower 20 bytes of a word as an address; null when the upper 12 bytes are set. */
function addressWord(w: bigint): string | null {
  if (w >= 1n << 160n) return null;
  return "0x" + w.toString(16).padStart(40, "0");
}

interface SpentItem {
  itemType: bigint;
  token: string;
  identifier: bigint;
  amount: bigint;
}

interface ReceivedItem extends SpentItem {
  recipient: string;
}

/**
 * Decode one Seaport `OrderFulfilled` log into canonical sale legs — a
 * word-aligned manual ABI parse in the decode.ts style: every offset and length
 * is validated and anything out of shape returns null (skip, never guess).
 *
 * Event: OrderFulfilled(bytes32 orderHash, address indexed offerer,
 *   address indexed zone, address recipient, SpentItem[] offer,
 *   ReceivedItem[] consideration)
 * DATA layout (offerer/zone ride the topics):
 *   word0 orderHash | word1 recipient | word2 byte-offset→offer |
 *   word3 byte-offset→consideration; each array is a length word followed by
 *   4-word SpentItems (itemType, token, identifier, amount) or 5-word
 *   ReceivedItems (… , recipient).
 *
 * Orientation:
 *  - NFT legs on the OFFER side (a listing): items leave the offerer →
 *    seller = offerer, buyer = event `recipient`; payment = consideration
 *    legs of itemType 0/1 (their sum is the buyer's full cost — seller
 *    proceeds + fees + royalties).
 *  - NFT legs on the CONSIDERATION side (an accepted bid): each leg is
 *    delivered to its own recipient (the bidder) → buyer = leg recipient,
 *    seller = event `recipient` (where the offered payment went); payment =
 *    OFFER legs of itemType 0/1. Consideration payment legs on this shape are
 *    fee redistribution out of the seller's proceeds and are NOT the price.
 *  - NFT on both sides (NFT-for-NFT): legs emit unpriced (kept, honest).
 *
 * Pricing: one canonical sale per NFT leg. When several NFT legs share one
 * payment the total is allocated pro-rata per leg (equal integer split, the
 * division remainder assigned to the first leg so the sum reconciles exactly).
 * Payment legs in more than one currency make the fill unpriceable — legs are
 * emitted unpriced rather than guessed.
 */
export function decodeSeaportOrderFulfilled(log: StoredLog): VenueFillDecodeResult {
  const offerer = addressFromTopic(log.topic1 ?? undefined);
  const zone = addressFromTopic(log.topic2 ?? undefined);
  if (!offerer || zone === null) return null; // malformed topics — skip, never guess

  const w = dataWords(log.data);
  if (!w || w.length < 4) return null;

  const recipient = addressWord(w[1]);
  if (recipient === null) return null;

  /** Resolve a head byte-offset into item tuples of `size` words each. */
  const arrayAt = (offsetWord: bigint, size: number): bigint[][] | null => {
    if (offsetWord % 32n !== 0n) return null;
    const lenIdx = Number(offsetWord / 32n);
    if (!Number.isSafeInteger(lenIdx) || lenIdx >= w.length) return null;
    const len = w[lenIdx];
    if (len > BigInt(MAX_ITEMS)) return null;
    const n = Number(len);
    if (lenIdx + 1 + n * size > w.length) return null; // elements out of range
    const items: bigint[][] = [];
    for (let i = 0; i < n; i++) {
      const base = lenIdx + 1 + i * size;
      items.push(w.slice(base, base + size));
    }
    return items;
  };

  const offerRaw = arrayAt(w[2], 4);
  const considerationRaw = arrayAt(w[3], 5);
  if (!offerRaw || !considerationRaw) return null;

  const offer: SpentItem[] = [];
  for (const t of offerRaw) {
    const token = addressWord(t[1]);
    if (token === null || t[0] > 5n) return null; // malformed item — skip the log
    offer.push({ itemType: t[0], token, identifier: t[2], amount: t[3] });
  }
  const consideration: ReceivedItem[] = [];
  for (const t of considerationRaw) {
    const token = addressWord(t[1]);
    const itemRecipient = addressWord(t[4]);
    if (token === null || itemRecipient === null || t[0] > 5n) return null;
    consideration.push({
      itemType: t[0],
      token,
      identifier: t[2],
      amount: t[3],
      recipient: itemRecipient,
    });
  }

  const isNft = (i: SpentItem): boolean => i.itemType === ITEM_ERC721 || i.itemType === ITEM_ERC1155;
  const isPayment = (i: SpentItem): boolean =>
    i.itemType === ITEM_NATIVE || i.itemType === ITEM_ERC20;

  const offerNfts = offer.filter(isNft);
  const considerationNfts = consideration.filter(isNft);

  // Payment side is OPPOSITE the NFT side; both-sided NFTs price nothing.
  const bothSides = offerNfts.length > 0 && considerationNfts.length > 0;
  const paymentItems: SpentItem[] = bothSides
    ? []
    : offerNfts.length > 0
      ? consideration.filter(isPayment)
      : offer.filter(isPayment);

  // A single unambiguous currency across payment legs, else unpriceable.
  // Native and each ERC-20 address are distinct currencies.
  let currency: string | null = null;
  let priced = false;
  let total = 0n;
  if (paymentItems.length > 0) {
    const keys = new Set(paymentItems.map((p) => (p.itemType === ITEM_NATIVE ? "native" : p.token)));
    if (keys.size === 1) {
      priced = true;
      currency = paymentItems[0].itemType === ITEM_NATIVE ? null : paymentItems[0].token;
      for (const p of paymentItems) total += p.amount;
    }
  }

  const nftLegCount = offerNfts.length + considerationNfts.length;
  const base = priced && nftLegCount > 0 ? total / BigInt(nftLegCount) : 0n;
  const remainder = priced && nftLegCount > 0 ? total % BigInt(nftLegCount) : 0n;

  const legs: DecodedNftFillLeg[] = [];
  const pushLeg = (item: SpentItem, buyer: string, seller: string): void => {
    const fillIndex = legs.length;
    legs.push({
      fillIndex,
      contract: item.token,
      tokenId: item.identifier.toString(),
      standard: item.itemType === ITEM_ERC721 ? "erc721" : "erc1155",
      amount: item.itemType === ITEM_ERC721 ? "1" : item.amount.toString(),
      buyer,
      seller,
      priced,
      currency: priced ? currency : null,
      priceRaw: priced ? (base + (fillIndex === 0 ? remainder : 0n)).toString() : "0",
    });
  };

  // Listing shape: offerer sells, event recipient buys (recipient may be 0x0
  // on the matchOrders path — the normalizer patches it from the transfer join).
  for (const item of offerNfts) pushLeg(item, recipient, offerer);
  // Bid shape: the leg's own recipient (the bidder) buys; the event recipient
  // (payment destination) sells.
  for (const item of considerationNfts) pushLeg(item, item.recipient, recipient);

  return { kind: "fills", legs };
}
