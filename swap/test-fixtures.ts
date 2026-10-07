import type { TypedDataPayload } from "@/lib/swap/actions";
import { PERMIT2 } from "./domain/action-binding";

export function permitFixture(token: string, amount: string, chainId = 4663): TypedDataPayload {
  const deadline = String(Math.floor(Date.now() / 1000) + 3600);
  return {
    domain: { name: "Permit2", chainId, verifyingContract: PERMIT2 },
    types: {
      PermitDetails: [{ name: "token", type: "address" }, { name: "amount", type: "uint160" },
        { name: "expiration", type: "uint48" }, { name: "nonce", type: "uint48" }],
      PermitSingle: [{ name: "details", type: "PermitDetails" }, { name: "spender", type: "address" },
        { name: "sigDeadline", type: "uint256" }],
    },
    values: { details: { token, amount, expiration: deadline, nonce: "0" },
      spender: chainId === 4663 ? "0x8876789976dEcBfCbBbe364623C63652db8C0904" : "0x66a9893cC07D91D95644AEDD05D03f95e1dBA8Af",
      sigDeadline: deadline },
    primaryType: "PermitSingle",
  };
}
