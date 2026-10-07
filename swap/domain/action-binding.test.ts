import { describe, expect, it } from "vitest";
import { encodeFunctionData, erc20Abi } from "viem";
import { validateApprovalTransaction, validatePermitTypedData, PERMIT2 } from "./action-binding";
import { permitFixture } from "../test-fixtures";

const TOKEN = "0x1111111111111111111111111111111111111111";
const OTHER = "0x2222222222222222222222222222222222222222";
describe("independent approval and Permit2 binding", () => {
  it("accepts the canonical exact-amount permit", () => {
    expect(() => validatePermitTypedData(permitFixture(TOKEN, "100"), { chainId: 4663, token: TOKEN, amount: "100" })).not.toThrow();
  });
  it.each(["chain", "contract", "token", "amount", "spender", "domainType", "messageType"])("rejects a changed %s", (field) => {
    const td = permitFixture(TOKEN, "100");
    if (field === "chain") td.domain.chainId = 1;
    if (field === "contract") td.domain.verifyingContract = OTHER;
    if (field === "token") (td.values.details as Record<string, unknown>).token = OTHER;
    if (field === "amount") (td.values.details as Record<string, unknown>).amount = "101";
    if (field === "spender") td.values.spender = OTHER;
    if (field === "domainType") td.types.EIP712Domain = [];
    if (field === "messageType") td.types.PermitSingle = [{ name: "details", type: "PermitDetails" }];
    expect(() => validatePermitTypedData(td, { chainId: 4663, token: TOKEN, amount: "100" })).toThrow();
  });
  it("accepts only the requested token approval to Permit2", () => {
    const tx = { to: TOKEN, chainId: 4663, value: "0", data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [PERMIT2, 100n] }) } as const;
    expect(() => validateApprovalTransaction(tx, { token: TOKEN, amount: "100", permit2Disabled: false })).not.toThrow();
    expect(() => validateApprovalTransaction({ ...tx, to: OTHER }, { token: TOKEN, amount: "100", permit2Disabled: false })).toThrow();
    const data = encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [OTHER, 100n] });
    expect(() => validateApprovalTransaction({ ...tx, data }, { token: TOKEN, amount: "100", permit2Disabled: false })).toThrow();
  });
});
