import { decodeFunctionData, erc20Abi, isAddress } from "viem";
import type { TypedDataPayload, WalletTransactionRequest } from "@/lib/swap/actions";
import { buildSignTypedDataV4Payload } from "@/lib/swap/typed-data";
import { SwapError } from "./errors";

export const PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
const ROUTERS: Record<number, string> = {
  1: "0x66a9893cC07D91D95644AEDD05D03f95e1dBA8Af",
  4663: "0x8876789976dEcBfCbBbe364623C63652db8C0904",
};
const APPROVAL_PROXY = "0x02E5be68D46DAc0B524905bfF209cf47EE6dB2a9";
const UINT256_MAX = (1n << 256n) - 1n;

function sameAddress(a: unknown, b: string): boolean {
  return typeof a === "string" && isAddress(a) && a.toLowerCase() === b.toLowerCase();
}

function mismatch(message: string): never {
  throw new SwapError("QUOTE_MISMATCH", message);
}

/** Approvals can grant only the requested token to the known approval contract. */
export function validateApprovalTransaction(
  tx: WalletTransactionRequest,
  expected: { token: string; amount: string; permit2Disabled: boolean },
): { spender: `0x${string}`; unlimited: boolean } {
  if (!sameAddress(tx.to, expected.token) || BigInt(tx.value ?? "0") !== 0n || !tx.data) {
    mismatch("Approval does not match the quoted token.");
  }
  try {
    const decoded = decodeFunctionData({ abi: erc20Abi, data: tx.data });
    if (decoded.functionName !== "approve") mismatch("Unexpected approval operation.");
    const [spender, amount] = decoded.args as readonly [string, bigint];
    if (!sameAddress(spender, expected.permit2Disabled ? APPROVAL_PROXY : PERMIT2)) {
      mismatch("Approval targets an unexpected spender.");
    }
    if (amount !== BigInt(expected.amount) && amount !== UINT256_MAX) {
      mismatch("Approval amount does not match the quote.");
    }
    return { spender: spender as `0x${string}`, unlimited: amount === UINT256_MAX };
  } catch (e) {
    if (e instanceof SwapError) throw e;
    mismatch("Provider returned an invalid token approval.");
  }
}

const PERMIT_TYPES = {
  PermitDetails: [
    { name: "token", type: "address" },
    { name: "amount", type: "uint160" },
    { name: "expiration", type: "uint48" },
    { name: "nonce", type: "uint48" },
  ],
  PermitSingle: [
    { name: "details", type: "PermitDetails" },
    { name: "spender", type: "address" },
    { name: "sigDeadline", type: "uint256" },
  ],
};

/** Unknown signing protocols require their own reviewed validator before use. */
export function validatePermitTypedData(
  td: TypedDataPayload,
  expected: { chainId: number; token: string; amount: string },
): void {
  if (Number(td.domain.chainId) !== expected.chainId || !Number.isSafeInteger(expected.chainId)) {
    throw new SwapError("NETWORK_MISMATCH", "Token permit targets an unexpected chain.");
  }
  if (td.domain.name !== "Permit2" || !sameAddress(td.domain.verifyingContract, PERMIT2)) {
    mismatch("Token permit targets an unexpected verifying contract.");
  }
  const payload = buildSignTypedDataV4Payload(td);
  if (payload.primaryType !== "PermitSingle") {
    throw new SwapError("UNSUPPORTED_ROUTE", "This signing protocol is not supported.");
  }
  for (const [name, fields] of Object.entries(PERMIT_TYPES)) {
    const actual = td.types[name] as Array<{ name?: string; type?: string }>;
    if (!Array.isArray(actual) || actual.length !== fields.length ||
        actual.some((f, i) => f.name !== fields[i].name || f.type !== fields[i].type)) {
      mismatch("Token permit has unexpected signing fields.");
    }
  }
  const domainFields = payload.types.EIP712Domain as Array<{ name: string; type: string }>;
  const canonicalDomain = [{ name: "name", type: "string" }, { name: "chainId", type: "uint256" }, { name: "verifyingContract", type: "address" }];
  if (!Array.isArray(domainFields) || domainFields.length !== canonicalDomain.length ||
      domainFields.some((f, i) => f.name !== canonicalDomain[i].name || f.type !== canonicalDomain[i].type) ||
      Object.keys(td.domain).some((name) => !["name", "chainId", "verifyingContract"].includes(name))) {
    mismatch("Token permit does not bind its signing domain.");
  }
  const details = td.values.details as Record<string, unknown> | undefined;
  if (!details || !sameAddress(details.token, expected.token) ||
      !sameAddress(td.values.spender, ROUTERS[expected.chainId] ?? "")) {
    mismatch("Token permit does not match the quote.");
  }
  try {
    if (BigInt(String(details.amount)) !== BigInt(expected.amount) ||
        BigInt(String(details.expiration)) <= BigInt(Math.floor(Date.now() / 1000)) ||
        BigInt(String(td.values.sigDeadline)) <= BigInt(Math.floor(Date.now() / 1000)) ||
        BigInt(String(details.nonce)) < 0n) mismatch("Token permit amount or expiry does not match the quote.");
  } catch (e) {
    if (e instanceof SwapError) throw e;
    mismatch("Provider returned an invalid token permit.");
  }
}
