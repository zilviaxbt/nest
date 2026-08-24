import { describe, expect, it } from "vitest";
import { hashTypedData, recoverTypedDataAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import { buildSignTypedDataV4Payload, primaryTypeOf } from "./typed-data";
import type { TypedDataPayload } from "./actions";

/** The provider's Permit2 payload exactly as served (no EIP712Domain entry). */
const PERMIT_TD: TypedDataPayload = {
  domain: {
    name: "Permit2",
    chainId: 4663,
    verifyingContract: "0x000000000022D473030F116dDEE9F6B43aC78BA3",
  },
  types: {
    PermitSingle: [
      { name: "details", type: "PermitDetails" },
      { name: "spender", type: "address" },
      { name: "sigDeadline", type: "uint256" },
    ],
    PermitDetails: [
      { name: "token", type: "address" },
      { name: "amount", type: "uint160" },
      { name: "expiration", type: "uint48" },
      { name: "nonce", type: "uint48" },
    ],
  },
  values: {
    details: {
      token: "0x45242320dbb855eea8fd36804c6487e10e97fcf9",
      amount: "19610000000000000000000",
      expiration: "1790204738",
      nonce: "0",
    },
    spender: "0x8876789976decbfcbbbe364623c63652db8c0904",
    sigDeadline: "1787614538",
  },
} as unknown as TypedDataPayload;

const CANONICAL = {
  domain: PERMIT_TD.domain as never,
  types: PERMIT_TD.types as never,
  primaryType: "PermitSingle" as const,
  message: PERMIT_TD.values as never,
};

describe("buildSignTypedDataV4Payload — the InvalidSigner incident, pinned", () => {
  it("injects types.EIP712Domain with exactly the domain's fields, in canonical order", () => {
    const p = buildSignTypedDataV4Payload(PERMIT_TD);
    expect(p.types.EIP712Domain).toEqual([
      { name: "name", type: "string" },
      { name: "chainId", type: "uint256" },
      { name: "verifyingContract", type: "address" },
    ]);
    expect(p.primaryType).toBe("PermitSingle");
    expect(p.message).toBe(PERMIT_TD.values);
  });

  it("a v4 wallet signing OUR payload produces the signature Permit2 verifies", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const p = buildSignTypedDataV4Payload(PERMIT_TD);
    // A v4 wallet hashes the payload exactly as given (EIP712Domain included);
    // Permit2 on-chain verifies the canonical typed-data digest. These must be
    // the same signature or every token-input swap reverts InvalidSigner.
    const signature = await account.signTypedData({
      domain: p.domain,
      types: p.types,
      primaryType: p.primaryType,
      message: p.message,
    } as never);
    const recovered = await recoverTypedDataAddress({ ...CANONICAL, signature } as never);
    expect(recovered.toLowerCase()).toBe(account.address.toLowerCase());
  });

  it("REGRESSION: without types.EIP712Domain the wallet signs an EMPTY domain — the production failure", () => {
    // MetaMask hashes the domain per types.EIP712Domain. The pre-fix payload
    // omitted it, so the signed domain separator committed to nothing — no
    // chainId, no verifyingContract — and Permit2 recovered a stranger. This
    // documents the failure shape so the injection can never be 'simplified'
    // away: an explicitly-empty domain type produces a DIFFERENT digest.
    const emptyDomainDigest = hashTypedData({
      domain: {},
      types: { ...(PERMIT_TD.types as object), EIP712Domain: [] },
      primaryType: "PermitSingle",
      message: PERMIT_TD.values,
    } as never);
    const canonicalDigest = hashTypedData(CANONICAL as never);
    expect(emptyDomainDigest).not.toBe(canonicalDigest);
  });

  it("preserves an EIP712Domain the provider already supplied", () => {
    const withDomain = {
      ...PERMIT_TD,
      types: { ...(PERMIT_TD.types as object), EIP712Domain: [{ name: "name", type: "string" }] },
    } as unknown as TypedDataPayload;
    const p = buildSignTypedDataV4Payload(withDomain);
    expect(p.types.EIP712Domain).toEqual([{ name: "name", type: "string" }]);
  });

  it("primaryTypeOf finds the root type regardless of key order", () => {
    const reversed = {
      ...PERMIT_TD,
      types: {
        PermitDetails: (PERMIT_TD.types as Record<string, unknown>).PermitDetails,
        PermitSingle: (PERMIT_TD.types as Record<string, unknown>).PermitSingle,
      },
    } as unknown as TypedDataPayload;
    expect(primaryTypeOf(reversed)).toBe("PermitSingle");
    expect(primaryTypeOf({ ...PERMIT_TD, primaryType: "Explicit" } as never)).toBe("Explicit");
  });
});
