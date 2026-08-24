import { describe, expect, it } from "vitest";

import {
  AUTOMATED_REASON_SQL,
  BOT_GRINDER_MIN_TRADES,
  BOT_MIN_TOKENS,
  BOT_MIN_TRADES,
  BOT_MIN_TRADES_PER_TOKEN,
  BOT_MAX_TRADES_PER_DAY,
  automatedReason,
  demoPinAddress,
} from "./automatedTrader";

describe("automatedReason — telling machines from people", () => {
  it("flags the two shapes actually seen on the board", () => {
    // Real rows, 2026-08-23. Breadth: the board leader traded 25,686 distinct
    // coins. Depth: 117,673 trades on exactly ONE coin.
    expect(automatedReason({ tradeCount: 1_659_858, tokenCount: 25_686 })).toBe("high-frequency");
    expect(automatedReason({ tradeCount: 117_673, tokenCount: 1 })).toBe("high-frequency");
    // A grinder under the outright trade ceiling still reads as market making:
    // 13,514 trades across 2 coins.
    expect(automatedReason({ tradeCount: 13_514, tokenCount: 2 })).toBe(
      "single-pair market maker",
    );
    // Breadth without the raw volume to trip the frequency rule.
    expect(automatedReason({ tradeCount: 20_000, tokenCount: 5_000 })).toBe("broad-sweeper");
  });

  it("leaves ordinary and even heavily active humans alone", () => {
    // Median board trader: 17 trades over 8 coins.
    expect(automatedReason({ tradeCount: 17, tokenCount: 8 })).toBeNull();
    // 99th percentile: 3,720 trades over 350 coins — active, not automated.
    expect(automatedReason({ tradeCount: 3_720, tokenCount: 350 })).toBeNull();
    // 99.9th percentile stays clear on both axes.
    expect(automatedReason({ tradeCount: 21_881, tokenCount: 2_104 })).toBe("broad-sweeper");
    expect(automatedReason({ tradeCount: 21_881, tokenCount: 900 })).toBeNull();
    // A concentrated but human-scale trader: 900 trades on one favourite coin.
    expect(automatedReason({ tradeCount: 900, tokenCount: 1 })).toBeNull();
  });

  it("flags a sustained sub-minute cadence whatever the lifetime totals", () => {
    // The wallets that slipped the lifetime filters: 3-8 trades/min but under
    // 50k total. 1,500/active-day is a trade every 58 seconds around the
    // clock. Measured on the live board: p50=3.3/day, p99=662, p99.9=2,760.
    const day = 86_400;
    expect(
      automatedReason({ tradeCount: 20_000, tokenCount: 115, firstTs: 1_000, lastTs: 1_000 + 10 * day }),
    ).toBe("sustained-rate"); // 2,000/day over ten days
    // A same-day burst floors the span at ONE day, not zero.
    expect(
      automatedReason({ tradeCount: 1_600, tokenCount: 4, firstTs: 1_000, lastTs: 1_000 + 3_600 }),
    ).toBe("sustained-rate");
  });

  it("leaves long-lived active humans and unknown spans unflagged", () => {
    const day = 86_400;
    // 21,881 trades over a year is ~60/day — heavy, human, unflagged.
    expect(
      automatedReason({ tradeCount: 21_881, tokenCount: 900, firstTs: 1_000, lastTs: 1_000 + 365 * day }),
    ).toBeNull();
    // Rows from before the first_ts column carry 0 — the rule must SKIP, not
    // divide against a 1970 epoch and flag everyone.
    expect(automatedReason({ tradeCount: 20_000, tokenCount: 115, firstTs: 0, lastTs: 1_700_000_000 })).toBeNull();
    expect(automatedReason({ tradeCount: 20_000, tokenCount: 115 })).toBeNull();
  });

  it("never divides by zero on a wallet with no tokens", () => {
    expect(automatedReason({ tradeCount: 100_000, tokenCount: 0 })).toBe("high-frequency");
    expect(automatedReason({ tradeCount: 12_000, tokenCount: 0 })).toBeNull();
  });

  it("reads the demo pin LAZILY, so dotenv order cannot silently disable it", () => {
    // First cut read process.env at module load. dotenv is configured inside
    // config/env.ts, which evaluated later, so the pin was an empty string and
    // the whole feature did nothing on a box where the env WAS set.
    const prev = process.env.TRADER_BOARD_DEMO_PIN;
    try {
      process.env.TRADER_BOARD_DEMO_PIN = "0xAAaAaA00000000000000000000000000000000aA";
      expect(demoPinAddress()).toBe("0xaaaaaa00000000000000000000000000000000aa");
      // Junk must not pin anything — an unparseable value is not an address.
      process.env.TRADER_BOARD_DEMO_PIN = "not-an-address";
      expect(demoPinAddress()).toBe("");
      delete process.env.TRADER_BOARD_DEMO_PIN;
      expect(demoPinAddress()).toBe("");
    } finally {
      if (prev === undefined) delete process.env.TRADER_BOARD_DEMO_PIN;
      else process.env.TRADER_BOARD_DEMO_PIN = prev;
    }
  });

  it("keeps the SQL fragment and the TypeScript rule in step", () => {
    // The board filters in SQL and labels in TS; if the two drift, a row can be
    // hidden as a bot yet render unlabelled, or vice versa.
    for (const threshold of [
      BOT_MIN_TRADES,
      BOT_MIN_TOKENS,
      BOT_MIN_TRADES_PER_TOKEN,
      BOT_GRINDER_MIN_TRADES,
      BOT_MAX_TRADES_PER_DAY,
    ]) {
      expect(AUTOMATED_REASON_SQL).toContain(String(threshold));
    }
    for (const reason of ["high-frequency", "broad-sweeper", "single-pair market maker", "sustained-rate"]) {
      expect(AUTOMATED_REASON_SQL).toContain(reason);
    }
  });
});
