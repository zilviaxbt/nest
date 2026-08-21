import { describe, expect, it } from "vitest";

import type { StoredLog } from "../../types";
import { topic } from "../../test/kit";
import { decodeSeaportOrderFulfilled, SEAPORT_ORDER_FULFILLED_TOPIC } from "./seaport";

/* ---------------------------------------------------------------------------
 * BYTE-EXACT FIXTURES, HAND-ENCODED
 *
 * The box DB is not reachable from this environment, so instead of pasted
 * production payloads these fixtures hand-encode the exact ABI byte layout the
 * Seaport contract emits for OrderFulfilled — the same words, in the same
 * order, that a real log's `data` field carries:
 *
 *   word 0: orderHash                       (bytes32)
 *   word 1: recipient                       (address, right-aligned)
 *   word 2: byte offset -> offer[]          (always 0x80 = 4 head words * 32)
 *   word 3: byte offset -> consideration[]  (0x80 + (1 + 4*len(offer)) * 32)
 *   offer:          [length] then per item 4 words:
 *                     itemType, token, identifier, amount        (SpentItem)
 *   consideration:  [length] then per item 5 words:
 *                     itemType, token, identifier, amount, recipient
 *                                                              (ReceivedItem)
 *
 * itemType: 0 native | 1 ERC-20 | 2 ERC-721 | 3 ERC-1155.
 * offerer/zone ride topics 1/2 (both indexed).
 * ------------------------------------------------------------------------- */

const SELLER = "0x1111111111111111111111111111111111111111";
const BUYER = "0x2222222222222222222222222222222222222222";
const FEES = "0x3333333333333333333333333333333333333333";
const NFT = "0x4444444444444444444444444444444444444444";
const WETH = "0x5555555555555555555555555555555555555555";
const USDC = "0x6666666666666666666666666666666666666666";
const ZONE = "0x7777777777777777777777777777777777777777";
const ZERO = "0x0000000000000000000000000000000000000000";
const ORDER_HASH = "ab".repeat(32);

/** One 32-byte ABI word from a bigint or a 20-byte address. */
function w(v: bigint | string): string {
  if (typeof v === "bigint") return v.toString(16).padStart(64, "0");
  return v.slice(2).toLowerCase().padStart(64, "0");
}

/** SpentItem: (itemType, token, identifier, amount) — 4 static words. */
function spent(itemType: bigint, token: string, id: bigint, amount: bigint): string {
  return w(itemType) + w(token) + w(id) + w(amount);
}

/** ReceivedItem: SpentItem + recipient — 5 static words. */
function received(
  itemType: bigint,
  token: string,
  id: bigint,
  amount: bigint,
  recipient: string,
): string {
  return spent(itemType, token, id, amount) + w(recipient);
}

/** Assemble the full data payload from item hex bodies (offsets computed). */
function orderData(opts: { recipient: string; offer: string[]; consideration: string[] }): string {
  const offerWords = 1 + 4 * opts.offer.length;
  const offerOffset = 4n * 32n; // after the 4 head words
  const considerationOffset = offerOffset + BigInt(offerWords) * 32n;
  return (
    "0x" +
    ORDER_HASH +
    w(opts.recipient) +
    w(offerOffset) +
    w(considerationOffset) +
    w(BigInt(opts.offer.length)) +
    opts.offer.join("") +
    w(BigInt(opts.consideration.length)) +
    opts.consideration.join("")
  );
}

function fillLog(data: string, over: Partial<StoredLog> = {}): StoredLog {
  return {
    txHash: "0xf1",
    logIndex: 3,
    blockNumber: 100,
    ts: 1_000,
    address: "0x00000000000000000000000000000000000000fe",
    topic0: SEAPORT_ORDER_FULFILLED_TOPIC,
    topic1: topic(SELLER), // offerer
    topic2: topic(ZONE), // zone
    topic3: null,
    data,
    eventName: null,
    decoded: null,
    decoder: null,
    ...over,
  };
}

const ETH = 10n ** 18n;

describe("decodeSeaportOrderFulfilled", () => {
  it("decodes a listing: offer-side ERC-721, native payment split across fee legs", () => {
    // Offerer SELLER sells NFT #1; BUYER (event recipient) pays 1 ETH total —
    // 0.95 to the seller and 0.05 to the fee recipient. The price is the SUM
    // of the payment legs (the buyer's full cost), not just seller proceeds.
    const data = orderData({
      recipient: BUYER,
      offer: [spent(2n, NFT, 1n, 1n)],
      consideration: [
        received(0n, ZERO, 0n, (95n * ETH) / 100n, SELLER),
        received(0n, ZERO, 0n, (5n * ETH) / 100n, FEES),
      ],
    });
    const out = decodeSeaportOrderFulfilled(fillLog(data));
    expect(out).not.toBeNull();
    if (out?.kind !== "fills") throw new Error("expected fills");
    expect(out.legs).toHaveLength(1);
    expect(out.legs[0]).toEqual({
      fillIndex: 0,
      contract: NFT,
      tokenId: "1",
      standard: "erc721",
      amount: "1",
      buyer: BUYER,
      seller: SELLER,
      priced: true,
      currency: null, // native
      priceRaw: ETH.toString(),
    });
  });

  it("decodes an accepted bid: consideration-side NFT, offer-side WETH is the price", () => {
    // Offerer (topic1) is the BIDDER: offers 2 WETH; consideration returns the
    // NFT to the bidder plus a 0.1 WETH fee leg out of the seller's proceeds.
    // The event `recipient` is where the offered WETH went — the seller.
    const data = orderData({
      recipient: SELLER,
      offer: [spent(1n, WETH, 0n, 2n * ETH)],
      consideration: [
        received(2n, NFT, 7n, 1n, BUYER),
        received(1n, WETH, 0n, ETH / 10n, FEES), // fee redistribution ≠ price
      ],
    });
    const out = decodeSeaportOrderFulfilled(fillLog(data, { topic1: topic(BUYER) }));
    if (out?.kind !== "fills") throw new Error("expected fills");
    expect(out.legs).toHaveLength(1);
    expect(out.legs[0].buyer).toBe(BUYER);
    expect(out.legs[0].seller).toBe(SELLER);
    expect(out.legs[0].tokenId).toBe("7");
    expect(out.legs[0].currency).toBe(WETH);
    // The full 2 WETH bid, NOT 2 - 0.1: consideration payment legs on a bid
    // shape are fee redistribution out of proceeds, never the buyer's cost.
    expect(out.legs[0].priceRaw).toBe((2n * ETH).toString());
  });

  it("allocates a bundle's payment pro-rata with the remainder on leg 0", () => {
    // Two NFT legs (a 721 and a 5x 1155) share a 3-wei-over-even payment:
    // 3*10^18 + 3 total → base 1.5e18+1 each, remainder 1 assigned to leg 0.
    const total = 3n * ETH + 3n;
    const data = orderData({
      recipient: BUYER,
      offer: [spent(2n, NFT, 10n, 1n), spent(3n, NFT, 11n, 5n)],
      consideration: [received(0n, ZERO, 0n, total, SELLER)],
    });
    const out = decodeSeaportOrderFulfilled(fillLog(data));
    if (out?.kind !== "fills") throw new Error("expected fills");
    expect(out.legs).toHaveLength(2);
    const base = total / 2n;
    const remainder = total % 2n;
    expect(out.legs[0]).toMatchObject({
      fillIndex: 0,
      tokenId: "10",
      standard: "erc721",
      amount: "1",
      priceRaw: (base + remainder).toString(),
    });
    expect(out.legs[1]).toMatchObject({
      fillIndex: 1,
      tokenId: "11",
      standard: "erc1155",
      amount: "5",
      priceRaw: base.toString(),
    });
    // The parts reconcile to the exact total.
    expect(BigInt(out.legs[0].priceRaw) + BigInt(out.legs[1].priceRaw)).toBe(total);
  });

  it("emits unpriced legs when payment spans mixed currencies", () => {
    const data = orderData({
      recipient: BUYER,
      offer: [spent(2n, NFT, 1n, 1n)],
      consideration: [
        received(0n, ZERO, 0n, ETH, SELLER),
        received(1n, USDC, 0n, 1000n, SELLER), // second currency → unpriceable
      ],
    });
    const out = decodeSeaportOrderFulfilled(fillLog(data));
    if (out?.kind !== "fills") throw new Error("expected fills");
    expect(out.legs).toHaveLength(1);
    expect(out.legs[0].priced).toBe(false);
    expect(out.legs[0].currency).toBeNull();
    expect(out.legs[0].priceRaw).toBe("0");
  });

  it("returns empty legs for a fill with no NFT side (not a malformed log)", () => {
    const data = orderData({
      recipient: BUYER,
      offer: [spent(1n, WETH, 0n, ETH)],
      consideration: [received(1n, USDC, 0n, 1000n, SELLER)],
    });
    const out = decodeSeaportOrderFulfilled(fillLog(data));
    if (out?.kind !== "fills") throw new Error("expected fills");
    expect(out.legs).toHaveLength(0);
  });

  it("skips malformed payloads — never guesses", () => {
    const good = orderData({
      recipient: BUYER,
      offer: [spent(2n, NFT, 1n, 1n)],
      consideration: [received(0n, ZERO, 0n, ETH, SELLER)],
    });

    // Not word-aligned.
    expect(decodeSeaportOrderFulfilled(fillLog(good + "ab"))).toBeNull();
    // Truncated: consideration elements out of range.
    expect(decodeSeaportOrderFulfilled(fillLog(good.slice(0, good.length - 64)))).toBeNull();
    // Offer offset not 32-aligned.
    const badOffset = "0x" + ORDER_HASH + w(BUYER) + w(129n) + w(288n) + w(0n) + w(0n);
    expect(decodeSeaportOrderFulfilled(fillLog(badOffset))).toBeNull();
    // Hostile length word (beyond MAX_ITEMS).
    const hostileLen =
      "0x" + ORDER_HASH + w(BUYER) + w(128n) + w(160n) + w(100000n) + w(0n);
    expect(decodeSeaportOrderFulfilled(fillLog(hostileLen))).toBeNull();
    // Missing topics.
    expect(decodeSeaportOrderFulfilled(fillLog(good, { topic1: null }))).toBeNull();
    // Empty data.
    expect(decodeSeaportOrderFulfilled(fillLog("0x"))).toBeNull();
  });
});
