import { describe, expect, it } from "vitest";

import { MAX_SLIPPAGE_BPS, minBpsFor } from "./actions";

/**
 * The first tests on this module. It builds and broadcasts real fund-moving
 * transactions and had none.
 *
 * Coverage here is deliberately narrow: everything else in actions.ts reads
 * through a module-level `publicClient()` and takes an injected EIP-1193 provider,
 * so it cannot be exercised without a dependency seam that does not exist yet.
 * `minBpsFor` is the pure arithmetic that decides the minimum-out on every add and
 * remove, which makes it the piece most worth pinning: a caller-supplied slippage
 * of 10000 bps would otherwise drive every minimum to zero, which is exactly the
 * protection the minimums exist to provide.
 */
describe("minBpsFor", () => {
  it("converts a tolerance into the retained fraction", () => {
    expect(minBpsFor(0)).toBe(10_000n);
    expect(minBpsFor(1)).toBe(9_999n);
    expect(minBpsFor(100)).toBe(9_900n); // the 1% default
    expect(minBpsFor(250)).toBe(9_750n);
  });

  it("caps the tolerance so a minimum can never reach zero", () => {
    expect(minBpsFor(MAX_SLIPPAGE_BPS)).toBe(5_000n);
    // Without the cap these would retain nothing, i.e. accept any price at all.
    expect(minBpsFor(10_000)).toBe(BigInt(10_000 - MAX_SLIPPAGE_BPS));
    expect(minBpsFor(50_000)).toBe(BigInt(10_000 - MAX_SLIPPAGE_BPS));
    expect(minBpsFor(Number.POSITIVE_INFINITY)).toBe(BigInt(10_000 - MAX_SLIPPAGE_BPS));
  });

  it("treats a negative tolerance as zero rather than inflating the minimum", () => {
    // A minimum above the expected amount would revert every transaction.
    expect(minBpsFor(-1)).toBe(10_000n);
    expect(minBpsFor(-10_000)).toBe(10_000n);
  });

  it("floors fractional bps so the result stays an integer bigint", () => {
    expect(minBpsFor(100.9)).toBe(9_900n);
    expect(minBpsFor(0.5)).toBe(10_000n);
  });

  it("never returns a value that would zero out a minimum", () => {
    for (const bps of [0, 1, 50, 100, 999, 5_000, 9_999, 10_000, 1e9]) {
      const retained = minBpsFor(bps);
      expect(retained).toBeGreaterThan(0n);
      // A 1e18 expected amount must keep something.
      expect((10n ** 18n * retained) / 10_000n).toBeGreaterThan(0n);
    }
  });
});
