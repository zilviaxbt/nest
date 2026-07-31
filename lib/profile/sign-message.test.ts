import { describe, expect, it } from "vitest";
import { getAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import { buildProfileClaimMessage } from "@/lib/profile/sign-message";

const NONCE = "ab".repeat(16);

describe("buildProfileClaimMessage", () => {
  it("is deterministic for the same address + nonce", () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const a = buildProfileClaimMessage({ address: account.address, nonce: NONCE });
    const b = buildProfileClaimMessage({ address: account.address, nonce: NONCE });
    expect(a).toBe(b);
  });

  it("normalizes address casing so client and server sign the same bytes", () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const lower = buildProfileClaimMessage({
      address: account.address.toLowerCase(),
      nonce: NONCE,
    });
    const checksummed = buildProfileClaimMessage({ address: account.address, nonce: NONCE });
    expect(lower).toBe(checksummed);
    expect(lower).toContain(`Address: ${getAddress(account.address)}`);
  });

  it("embeds the nonce and is domain-bound to Nest profile claims", () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const message = buildProfileClaimMessage({ address: account.address, nonce: NONCE });
    expect(message).toContain("Nest profile claim");
    expect(message).toContain(`Nonce: ${NONCE}`);
    expect(message).toContain("not a blockchain transaction");
  });

  it("different nonces produce different messages (no replay)", () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const a = buildProfileClaimMessage({ address: account.address, nonce: "11".repeat(16) });
    const b = buildProfileClaimMessage({ address: account.address, nonce: "22".repeat(16) });
    expect(a).not.toBe(b);
  });

  it("rejects invalid addresses", () => {
    expect(() => buildProfileClaimMessage({ address: "not-an-address", nonce: NONCE })).toThrow(
      /invalid address/i,
    );
  });
});
