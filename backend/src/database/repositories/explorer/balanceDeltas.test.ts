import { describe, expect, it } from "vitest";

import { BalanceDeltaAccumulator, mergeBalanceDeltas, parseDeltaFloor, parseTransferAmount } from "./balanceDeltas";

/**
 * The delta arithmetic moved out of PgTokenTransferRepository.upsertMany
 * unchanged (Explorer Plan A PR-0): BigInt per (token, address), integer part
 * of the amount, unparseable amounts skipped, zero amounts adding nothing.
 */

const T = "0xtoken";
const A = "0xa";
const B = "0xb";

describe("BalanceDeltaAccumulator", () => {
  it("credits the recipient and debits the sender, exactly past a double's precision", () => {
    const acc = new BalanceDeltaAccumulator();
    const big = "123456789012345678901234567890";
    acc.addTransfer({ token: T, from: A, to: B, amount: big });
    acc.addTransfer({ token: T, from: A, to: B, amount: "1" });
    expect(acc.toSortedArray()).toEqual([
      { token: T, address: A, delta: -(BigInt(big) + 1n) },
      { token: T, address: B, delta: BigInt(big) + 1n },
    ]);
  });

  it("keeps the inline path's edge rules: decimal tail dropped, garbage skipped, zero adds nothing", () => {
    const acc = new BalanceDeltaAccumulator();
    acc.addTransfer({ token: T, from: A, to: B, amount: "12.75" });
    acc.addTransfer({ token: T, from: A, to: B, amount: "0x1f" }); // hex: BigInt reads it, as it always did
    acc.addTransfer({ token: T, from: A, to: B, amount: "abc" });
    acc.addTransfer({ token: T, from: "0xc", to: "0xd", amount: "0" });
    expect(acc.size).toBe(2);
    expect(acc.toSortedArray().map((d) => d.delta)).toEqual([-12n - 31n, 12n + 31n]);
  });

  it("nets a self-transfer to a zero entry, as the inline path upserted it", () => {
    const acc = new BalanceDeltaAccumulator();
    acc.addTransfer({ token: T, from: A, to: A, amount: "9" });
    expect(acc.toSortedArray()).toEqual([{ token: T, address: A, delta: 0n }]);
  });
});

describe("mergeBalanceDeltas", () => {
  it("merges shared keys and sorts by `${token}|${address}` without mutating its input", () => {
    const input = [
      { token: "0x2", address: A, delta: 1n },
      { token: "0x1", address: B, delta: 2n },
      { token: "0x1", address: A, delta: 3n },
      { token: "0x1", address: B, delta: 4n },
    ];
    const copy = input.map((d) => ({ ...d }));
    expect(mergeBalanceDeltas(input)).toEqual([
      { token: "0x1", address: A, delta: 3n },
      { token: "0x1", address: B, delta: 6n },
      { token: "0x2", address: A, delta: 1n },
    ]);
    expect(input).toEqual(copy);
  });
});

describe("parseTransferAmount / parseDeltaFloor", () => {
  it("parses amounts like the inline path did", () => {
    expect(parseTransferAmount("42")).toBe(42n);
    expect(parseTransferAmount("42.9")).toBe(42n);
    expect(parseTransferAmount("")).toBe(0n);
    expect(parseTransferAmount(null)).toBe(0n);
    expect(parseTransferAmount("x")).toBeNull();
  });

  it("reads a stored floor strictly: absent is undefined, anything but a block number throws", () => {
    expect(parseDeltaFloor(undefined)).toBeUndefined();
    expect(parseDeltaFloor(null)).toBeUndefined();
    expect(parseDeltaFloor("0")).toBe(0);
    expect(parseDeltaFloor("76520462")).toBe(76_520_462);
    for (const bad of ["", " ", "-1", "1.5", "NaN", "1e400", "seventy"]) {
      expect(() => parseDeltaFloor(bad)).toThrow(/not a block number/);
    }
  });
});
