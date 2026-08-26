import { describe, expect, it } from "vitest";

import { extractIpfsCandidates, ipfsGatewayUrl, pickImageFromMetadata } from "./launchImage";

/** ABI-string-encode `s` at an offset the way calldata carries it. */
function abiPad(s: string): string {
  const hex = Buffer.from(s, "utf8").toString("hex");
  const len = s.length.toString(16).padStart(64, "0");
  const padded = hex.padEnd(Math.ceil(hex.length / 64) * 64, "0");
  return len + padded;
}

const PONS_CID = "bafkreiflb2hsr3m3zzwxjsqk7ptibdyzwxsvr3ztmix3emtdb34c3rzecm";
const PT_URI_CID = "bafkreidnb5swojctbg2dsf3dudcf6aey22izioa3kzhzjgxpjznkv6uhbm";

describe("extractIpfsCandidates", () => {
  it("finds a bare CIDv1 embedded as an ABI string (the Pons shape)", () => {
    const input = "0x" + "f752ef6c" + abiPad("All In Crypto") + abiPad("DOLLO") + abiPad(PONS_CID);
    expect(extractIpfsCandidates(input)).toEqual([PONS_CID]);
  });

  it("prefers an ipfs:// URI and dedupes its bare re-match (pools.trade shape)", () => {
    const input = "0x" + "ac9650d8" + abiPad(`ipfs://${PT_URI_CID}`) + abiPad('{"telegram":"","v":1}');
    expect(extractIpfsCandidates(input)).toEqual([PT_URI_CID]);
  });

  it("keeps a path suffix on an ipfs:// URI", () => {
    const input = "0x" + abiPad(`ipfs://${PT_URI_CID}/logo.png`);
    expect(extractIpfsCandidates(input)).toEqual([`${PT_URI_CID}/logo.png`]);
  });

  it("extracts CIDv0 (Qm…) references", () => {
    const cid = "QmYwAPJzv5CZsnAztbCXJfBQkznJbHzYzT3oaanpCFJx1b";
    expect(extractIpfsCandidates("0x" + abiPad(cid))).toEqual([cid]);
  });

  it("yields nothing for the garbled part-binary Pons blob", () => {
    // Real shape from tx 0x31bbcf12…: "bafkreid" + 20 binary bytes +
    // "blhnind2ozyq" + 19 binary bytes. No contiguous base32 run survives.
    const blob =
      "6261666b7265696408a69ccbd0bd2463f7328711e3ff9a3a6c0c110e626c686e696e64326f7a79710afb958cc1f1373ee4259b17b4f6cb312f0f52";
    expect(extractIpfsCandidates("0x" + "f752ef6c" + "00".repeat(64) + blob)).toEqual([]);
  });

  it("yields nothing for plain transfer calldata and invalid hex", () => {
    expect(extractIpfsCandidates("0xa9059cbb" + "00".repeat(64))).toEqual([]);
    expect(extractIpfsCandidates("not-hex")).toEqual([]);
    expect(extractIpfsCandidates("0x")).toEqual([]);
  });
});

describe("pickImageFromMetadata", () => {
  it("resolves a bare-CID image field through the gateway (Pons metadata)", () => {
    const meta = { name: "", image: "bafkreibouu4afgcgtmnrmqvig5yoiez2rn4oxmaowiwf26ftccvllytu4y" };
    expect(pickImageFromMetadata(meta)).toBe(
      ipfsGatewayUrl("bafkreibouu4afgcgtmnrmqvig5yoiez2rn4oxmaowiwf26ftccvllytu4y"),
    );
  });

  it("resolves ipfs:// and passes https through", () => {
    expect(pickImageFromMetadata({ image: `ipfs://${PT_URI_CID}` })).toBe(ipfsGatewayUrl(PT_URI_CID));
    expect(pickImageFromMetadata({ image_url: "https://cdn.example/x.png" })).toBe(
      "https://cdn.example/x.png",
    );
  });

  it("rejects http, javascript, data and junk values", () => {
    expect(pickImageFromMetadata({ image: "http://x.com/a.png" })).toBeNull();
    expect(pickImageFromMetadata({ image: "javascript:alert(1)" })).toBeNull();
    expect(pickImageFromMetadata({ image: "data:image/png;base64,AAAA" })).toBeNull();
    expect(pickImageFromMetadata({ image: "" })).toBeNull();
    expect(pickImageFromMetadata(null)).toBeNull();
    expect(pickImageFromMetadata("string")).toBeNull();
  });
});
