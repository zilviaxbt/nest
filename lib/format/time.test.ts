import { describe, expect, it } from "vitest";
import { NOW_MS, TIME_CASES, type TimeCaseLabel } from "./cases";
import { formatTimeAgo, type TimeAgoOptions } from "./time";

/**
 * One table per option preset, keyed by the local variant it has to reproduce.
 * Expectations are literal strings; the clock is injected so they stay literal.
 */
function characterize(
  name: string,
  options: TimeAgoOptions,
  expected: Record<TimeCaseLabel, string>
): void {
  describe(name, () => {
    for (const c of TIME_CASES) {
      it(`${c.label} → ${JSON.stringify(expected[c.label])}`, () => {
        expect(formatTimeAgo(c.value, { ...options, nowMs: NOW_MS })).toBe(
          expected[c.label]
        );
      });
    }
  });
}

characterize(
  "defaults — BridgeMonitorClient:33, LiveFeedClient:25, PairDetailClient:169",
  {},
  {
    null: "—",
    undefined: "—",
    emptyString: "—",
    garbage: "—",
    future: "just now",
    instant: "0s ago",
    thirtySeconds: "30s ago",
    fiftyNineSeconds: "59s ago",
    oneMinute: "1m ago",
    ninetySeconds: "1m ago",
    fiftyNineMinutes: "59m ago",
    oneHour: "1h ago",
    justUnderADay: "23h ago",
    oneDay: "1d ago",
    twentyNineDays: "29d ago",
    thirtyDays: "30d ago",
    fortyFiveDays: "45d ago",
    fourHundredDays: "400d ago",
  }
);

characterize("maxUnit hours — LatestTradeWidget:25", { maxUnit: "h" }, {
  null: "—",
  undefined: "—",
  emptyString: "—",
  garbage: "—",
  future: "just now",
  instant: "0s ago",
  thirtySeconds: "30s ago",
  fiftyNineSeconds: "59s ago",
  oneMinute: "1m ago",
  ninetySeconds: "1m ago",
  fiftyNineMinutes: "59m ago",
  oneHour: "1h ago",
  justUnderADay: "23h ago",
  oneDay: "24h ago",
  twentyNineDays: "696h ago",
  thirtyDays: "720h ago",
  fortyFiveDays: "1080h ago",
  fourHundredDays: "9600h ago",
});

characterize("maxUnit months — WalletClient:95", { maxUnit: "mo" }, {
  null: "—",
  undefined: "—",
  emptyString: "—",
  garbage: "—",
  future: "just now",
  instant: "0s ago",
  thirtySeconds: "30s ago",
  fiftyNineSeconds: "59s ago",
  oneMinute: "1m ago",
  ninetySeconds: "1m ago",
  fiftyNineMinutes: "59m ago",
  oneHour: "1h ago",
  justUnderADay: "23h ago",
  oneDay: "1d ago",
  twentyNineDays: "29d ago",
  thirtyDays: "1mo ago",
  fortyFiveDays: "1mo ago",
  fourHundredDays: "13mo ago",
});

characterize("no suffix — ChartInsightsPanel:32", { suffix: false }, {
  null: "—",
  undefined: "—",
  emptyString: "—",
  garbage: "—",
  future: "just now",
  instant: "0s",
  thirtySeconds: "30s",
  fiftyNineSeconds: "59s",
  oneMinute: "1m",
  ninetySeconds: "1m",
  fiftyNineMinutes: "59m",
  oneHour: "1h",
  justUnderADay: "23h",
  oneDay: "1d",
  twentyNineDays: "29d",
  thirtyDays: "30d",
  fortyFiveDays: "45d",
  fourHundredDays: "400d",
});

characterize(
  "minute floor, blank when missing — NewsWidget:38",
  { minUnit: "m", nowLabel: "now", invalid: "" },
  {
    null: "",
    undefined: "",
    emptyString: "",
    garbage: "",
    future: "now",
    instant: "now",
    thirtySeconds: "now",
    fiftyNineSeconds: "now",
    oneMinute: "1m ago",
    ninetySeconds: "1m ago",
    fiftyNineMinutes: "59m ago",
    oneHour: "1h ago",
    justUnderADay: "23h ago",
    oneDay: "1d ago",
    twentyNineDays: "29d ago",
    thirtyDays: "30d ago",
    fortyFiveDays: "45d ago",
    fourHundredDays: "400d ago",
  }
);

characterize(
  "minute floor with months — LaunchesClient:101",
  { minUnit: "m", maxUnit: "mo", invalid: "" },
  {
    null: "",
    undefined: "",
    emptyString: "",
    garbage: "",
    future: "just now",
    instant: "just now",
    thirtySeconds: "just now",
    fiftyNineSeconds: "just now",
    oneMinute: "1m ago",
    ninetySeconds: "1m ago",
    fiftyNineMinutes: "59m ago",
    oneHour: "1h ago",
    justUnderADay: "23h ago",
    oneDay: "1d ago",
    twentyNineDays: "29d ago",
    thirtyDays: "1mo ago",
    fortyFiveDays: "1mo ago",
    fourHundredDays: "13mo ago",
  }
);

characterize(
  "bare age column — PairTable:499",
  { suffix: false, minUnit: "m", maxUnit: "mo", nowLabel: "now" },
  {
    null: "—",
    undefined: "—",
    emptyString: "—",
    garbage: "—",
    future: "now",
    instant: "now",
    thirtySeconds: "now",
    fiftyNineSeconds: "now",
    oneMinute: "1m",
    ninetySeconds: "1m",
    fiftyNineMinutes: "59m",
    oneHour: "1h",
    justUnderADay: "23h",
    oneDay: "1d",
    twentyNineDays: "29d",
    thirtyDays: "1mo",
    fortyFiveDays: "1mo",
    fourHundredDays: "13mo",
  }
);

describe("accepted input forms", () => {
  it("takes a Date", () => {
    expect(formatTimeAgo(new Date(NOW_MS - 90_000), { nowMs: NOW_MS })).toBe("1m ago");
  });

  it("takes epoch milliseconds, not seconds", () => {
    expect(formatTimeAgo(NOW_MS - 90_000, { nowMs: NOW_MS })).toBe("1m ago");
  });

  it("falls back to the real clock when none is injected", () => {
    expect(formatTimeAgo(new Date())).toBe("0s ago");
  });
});
