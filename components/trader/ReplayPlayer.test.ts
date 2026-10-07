import { describe, expect, it } from "vitest";

import { runningPnl, type ReplayData } from "./ReplayPlayer";

/**
 * The replay's running counter re-implements the clamp rule client-side, and
 * the page prints it beside the verified total, so the two must agree. The
 * cases below mirror backend/src/services/SeedTraderPnlAccounting.test.ts
 * (the reseed's rule) trade for trade.
 */

type Trade = ReplayData["trades"][number];

function trade(ts: number, side: "buy" | "sell", amountUsd: number | null, priceUsd: number | null): Trade {
  return { ts, side, amountUsd, priceUsd, txHash: `0xtx${ts}` };
}

describe("runningPnl (the replay counter's clamp rule)", () => {
  it("retires inventory on an unpriced sell, matching the verified total", () => {
    // Buy 10 @ $10, an unpriced sell, then sell 10 @ $100. The old counter
    // showed +$900 here while the verified total (2026-10-07 rule) is $0.
    const trades = [trade(1, "buy", 100, 10), trade(2, "sell", null, null), trade(3, "sell", 1000, 100)];
    expect(runningPnl(trades, 3)).toEqual({ realized: 0, scored: 2 });
  });

  it("keeps realized history and rebuilds from later priced buys", () => {
    const trades = [
      trade(1, "buy", 100, 10), // 10 @ $10
      trade(2, "sell", 100, 20), // 5 @ $20 → +$50
      trade(3, "sell", null, null), // retires the other 5
      trade(4, "buy", 100, 10), // 10 @ $10 rebuilds
      trade(5, "sell", 300, 20), // 15 @ $20: only the rebuilt 10 are covered → +$100
    ];
    // Without the retirement the leftover 5 would be covered too: +$200.
    expect(runningPnl(trades, 5)).toEqual({ realized: 150, scored: 4 });
  });

  it("does not retire on an unpriced buy, which adds no basis", () => {
    const trades = [trade(1, "buy", 10, 1), trade(2, "buy", null, 1), trade(3, "sell", 30, 3)];
    // Only the priced buy's 10 are covered: $30 proceeds − $10 basis.
    expect(runningPnl(trades, 3)).toEqual({ realized: 20, scored: 2 });
  });

  it("treats an overflowing derived quantity as unpriced, like the server", () => {
    const trades = [trade(1, "buy", 100, 10), trade(2, "sell", 100, Number.MIN_VALUE), trade(3, "sell", 200, 20)];
    expect(runningPnl(trades, 3)).toEqual({ realized: 0, scored: 2 });
  });

  it("stops at the cursor, so a retirement ahead of it has not happened yet", () => {
    const trades = [trade(1, "buy", 100, 10), trade(2, "sell", null, null), trade(3, "sell", 200, 20)];
    expect(runningPnl(trades, 1)).toEqual({ realized: 0, scored: 1 });
    expect(runningPnl(trades, 2)).toEqual({ realized: 0, scored: 1 });
    // Without the unpriced sell the same priced sell realizes +$100.
    expect(runningPnl([trades[0]!, trades[2]!], 3)).toEqual({ realized: 100, scored: 2 });
  });

  it("still pins the canonical oversell: buy 10 for $10, sell 100 for $200 realizes $10", () => {
    expect(runningPnl([trade(1, "buy", 10, 1), trade(2, "sell", 200, 2)], 2)).toEqual({ realized: 10, scored: 2 });
  });

  it("realizes a loss out of retired inventory but never a gain, like the server", () => {
    // Buy 100 @ $1, one unpriced sell, the other 99 sold at $0.10: −$89.10.
    const losing = runningPnl([trade(1, "buy", 100, 1), trade(2, "sell", null, null), trade(3, "sell", 9.9, 0.1)], 3);
    expect(losing.realized).toBeCloseTo(-89.1, 9);
    expect(losing.scored).toBe(2);
    // The profitable twin realizes nothing.
    const winning = runningPnl([trade(1, "buy", 100, 1), trade(2, "sell", null, null), trade(3, "sell", 990, 10)], 3);
    expect(winning).toEqual({ realized: 0, scored: 2 });
  });

  it("retires nothing on an unpriced sell whose known USD value is dust, like the server", () => {
    const dust = [trade(1, "buy", 100, 10), trade(2, "sell", 0.5, null), trade(3, "sell", 1000, 100)];
    expect(runningPnl(dust, 3)).toEqual({ realized: 900, scored: 2 });
    // At the $1 floor it retires.
    const floor = [trade(1, "buy", 100, 10), trade(2, "sell", 1, null), trade(3, "sell", 1000, 100)];
    expect(runningPnl(floor, 3)).toEqual({ realized: 0, scored: 2 });
  });
});
