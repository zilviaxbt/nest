import { describe, expect, it, vi } from "vitest";

import type { ProvenanceReport } from "../services/PairService";
import { NoopLogger } from "../test/kit";
import { PoolProvenanceReporter } from "./PoolProvenanceReporter";

const REPORT: ProvenanceReport = {
  mode: "observe",
  verified: 3,
  fromCreationLogs: 2,
  factoriesFilled: 1,
  reasons: {
    "untrusted-factory": {
      total: 4,
      outcome: "stored",
      factories: { "0xe0c4ceb92d08ca985bb70fe0a22feb121a9854a8": 4 },
    },
  },
};

describe("PoolProvenanceReporter", () => {
  it("logs the trusted set and mode once at start, then a window's counts on each report", async () => {
    const logger = new NoopLogger();
    const info = vi.spyOn(logger, "info");
    const pairs = {
      provenancePolicy: () => ({ mode: "observe" as const, trustedFactories: ["0xaaaa000000000000000000000000000000000001"] }),
      takeProvenanceReport: vi.fn(() => REPORT),
    };
    const reporter = new PoolProvenanceReporter(pairs, logger, 60_000);
    await reporter.start();
    await reporter.start(); // a second start neither re-logs nor orphans a timer
    expect(info).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenCalledWith("pool provenance policy", {
      mode: "observe",
      trustedFactories: ["0xaaaa000000000000000000000000000000000001"],
    });

    expect(reporter.report()).toBe(REPORT);
    expect(info).toHaveBeenLastCalledWith("pool provenance", { ...REPORT, windowMinutes: 1 });
    await reporter.stop();
  });

  it("logs nothing for a window in which nothing was counted", () => {
    const logger = new NoopLogger();
    const info = vi.spyOn(logger, "info");
    const reporter = new PoolProvenanceReporter(
      { provenancePolicy: () => ({ mode: "enforce", trustedFactories: [] }), takeProvenanceReport: () => null },
      logger,
    );
    expect(reporter.report()).toBeNull();
    expect(info).not.toHaveBeenCalled();
  });
});
