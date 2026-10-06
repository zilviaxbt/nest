import { describe, expect, it, vi } from "vitest";

import { makeEnv } from "../test/kit";
import { PairCacheReporter } from "./PairCacheReporter";

describe("PairCacheReporter", () => {
  it("logs the counters with a hit rate and resets them", () => {
    const env = makeEnv();
    let calls = 0;
    const pairs = {
      listByTokenCacheStats: (reset?: boolean) => {
        calls++;
        expect(reset).toBe(true);
        return { hits: 30, misses: 10, expired: 4, evictions: 2, size: 1234, joined: 6 };
      },
    };
    const info = vi.spyOn(env.logger, "child").mockReturnValue(env.logger);
    const logged = vi.spyOn(env.logger, "info");
    const reporter = new PairCacheReporter(pairs, env.logger);
    expect(reporter.report()).toEqual({
      hits: 30, misses: 10, expired: 4, evictions: 2, size: 1234, joined: 6, lookups: 40,
      queries: 4, hitRate: 0.75, served: 0.9,
    });
    expect(calls).toBe(1);
    expect(logged).toHaveBeenCalledWith("pairs-by-token cache", expect.objectContaining({ hitRate: 0.75 }));
    info.mockRestore();
  });

  it("stays silent on a store without the cache", async () => {
    const env = makeEnv();
    const reporter = new PairCacheReporter({}, env.logger);
    await reporter.start();
    expect(reporter.report()).toBeNull();
    await reporter.stop();
  });

  it("reports a hit rate of 1 when there were no lookups", () => {
    const env = makeEnv();
    const reporter = new PairCacheReporter(
      { listByTokenCacheStats: () => ({ hits: 0, misses: 0, expired: 0, evictions: 0, size: 0 }) },
      env.logger,
    );
    expect(reporter.report()?.hitRate).toBe(1);
  });
});
