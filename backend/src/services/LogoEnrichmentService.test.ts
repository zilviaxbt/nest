import { describe, expect, it, vi } from "vitest";

import { LogoEnrichmentService } from "./LogoEnrichmentService";
import { DexscreenerLogoService } from "./DexscreenerLogoService";
import type { ITokenRepository } from "../interfaces";
import { settlesWithin } from "../test/kit";
import type { Token } from "../types";

class NoopLogger {
  public debug(): void {}
  public info(): void {}
  public warn(): void {}
  public error(): void {}
  public child(): NoopLogger {
    return this;
  }
}

function token(address: string): Token {
  return {
    address,
    symbol: "T",
    name: "T",
    decimals: 18,
    totalSupply: "0",
    firstSeenBlock: 1,
    logoUrl: "",
  };
}

/** In-memory ITokenRepository covering exactly what the service touches.
 * `volumes` marks addresses as having 24h pair volume — those are what the
 * priority lane (listEmptyLogosByVolume) serves, best volume first. */
function fakeTokens(empty: string[], volumes: Record<string, number> = {}) {
  const logos = new Map<string, string>();
  const checkedAt = new Map<string, number>();
  const eligible = (a: string, cutoff: number) => {
    if (logos.has(a)) return false;
    const at = checkedAt.get(a);
    return at === undefined || at < cutoff;
  };
  const repo = {
    async get(addr: string) {
      const t = token(addr.toLowerCase());
      const url = logos.get(t.address);
      return { ...t, logoUrl: url ?? "" };
    },
    async getMany() {
      return new Map<string, Token>();
    },
    async listEmptyLogos(limit: number, checkedBefore?: number) {
      const cutoff = checkedBefore ?? Number.MAX_SAFE_INTEGER;
      return empty
        .filter((a) => eligible(a, cutoff))
        .slice(0, limit)
        .map(token);
    },
    async listEmptyLogosByVolume(limit: number, checkedBefore?: number) {
      const cutoff = checkedBefore ?? Number.MAX_SAFE_INTEGER;
      return empty
        .filter((a) => volumes[a] !== undefined)
        .filter((a) => eligible(a, cutoff))
        .sort((a, b) => (volumes[b] ?? 0) - (volumes[a] ?? 0))
        .slice(0, limit)
        .map(token);
    },
    async filterLogoEligible(addrs: string[], checkedBefore?: number) {
      const cutoff = checkedBefore ?? Number.MAX_SAFE_INTEGER;
      return addrs.map((a) => a.toLowerCase()).filter((a) => eligible(a, cutoff));
    },
    async updateLogo(addr: string, url: string) {
      logos.set(addr.toLowerCase(), url);
    },
    async markLogoChecked(addrs: string[], at: number) {
      for (const a of addrs) checkedAt.set(a.toLowerCase(), at);
    },
  } as unknown as ITokenRepository;
  return { repo, logos, checkedAt };
}

function fakeDexscreener(
  answers: Record<string, string>, // a URL, or the sentinels "miss" / "transient"
): DexscreenerLogoService & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    enabled: true,
    calls,
    async fetchLogosDetailed(addresses: string[]) {
      calls.push([...addresses]);
      const found = new Map<string, string>();
      const definitiveMisses = new Set<string>();
      for (const addr of addresses) {
        const a = answers[addr.toLowerCase()];
        if (a === "miss") definitiveMisses.add(addr.toLowerCase());
        else if (a === "transient") continue;
        else if (a) found.set(addr.toLowerCase(), a);
        else definitiveMisses.add(addr.toLowerCase());
      }
      return { found, definitiveMisses };
    },
  } as unknown as DexscreenerLogoService & { calls: string[][] };
}

function makeService(
  repo: ITokenRepository,
  ds: DexscreenerLogoService,
): LogoEnrichmentService {
  const svc = new LogoEnrichmentService(repo, ds, new NoopLogger() as never);
  // backfillPass loops `while (this.running || scanned === 0)` — flip running
  // on so a pass drains fully, the way runBackgroundBackfill does.
  (svc as unknown as { running: boolean }).running = true;
  return svc;
}

describe("LogoEnrichmentService persistent negative cache", () => {
  it("stamps hits AND definitive misses; a second pass refetches neither", async () => {
    const { repo, logos, checkedAt } = fakeTokens(["0xaa", "0xbb"]);
    const ds = fakeDexscreener({ "0xaa": "https://img/a.png", "0xbb": "miss" });
    const svc = makeService(repo, ds);

    expect(await svc.backfillPass()).toBe("worked");
    expect(logos.get("0xaa")).toBe("https://img/a.png");
    expect(checkedAt.has("0xaa")).toBe(true);
    expect(checkedAt.has("0xbb")).toBe(true);

    // Second pass: 0xaa has a logo, 0xbb is negative-cached — nothing to do.
    expect(await svc.backfillPass()).toBe("drained");
    expect(ds.calls).toHaveLength(1);
  });

  it("does NOT stamp transient failures — they stay eligible next pass", async () => {
    const { repo, checkedAt } = fakeTokens(["0xcc"]);
    const ds = fakeDexscreener({ "0xcc": "transient" });
    const svc = makeService(repo, ds);

    expect(await svc.backfillPass()).toBe("worked");
    expect(checkedAt.has("0xcc")).toBe(false);

    // The transient skip was per-pass only: a fresh pass tries again.
    expect(await svc.backfillPass()).toBe("worked");
    expect(ds.calls).toHaveLength(2);
  });

  it("on-demand enrich stamps definitive outcomes too", async () => {
    const { repo, logos, checkedAt } = fakeTokens(["0xdd", "0xee"]);
    const ds = fakeDexscreener({ "0xdd": "https://img/d.png", "0xee": "miss" });
    const svc = new LogoEnrichmentService(repo, ds, new NoopLogger() as never);

    await svc.enrich(["0xDD", "0xEE"]);
    expect(logos.get("0xdd")).toBe("https://img/d.png");
    expect(checkedAt.has("0xdd")).toBe(true);
    expect(checkedAt.has("0xee")).toBe(true);
  });

  it("on-demand enrich skips fresh negative-cache entries — API traffic can't re-grind misses", async () => {
    const { repo, checkedAt } = fakeTokens(["0xff"]);
    const ds = fakeDexscreener({ "0xff": "miss" });
    const svc = new LogoEnrichmentService(repo, ds, new NoopLogger() as never);

    await svc.enrich(["0xff"]);
    expect(checkedAt.has("0xff")).toBe(true);
    expect(ds.calls).toHaveLength(1);

    // Same address again while the stamp is fresh: no DexScreener call.
    await svc.enrich(["0xff"]);
    expect(ds.calls).toHaveLength(1);
  });
});

describe("LogoEnrichmentService priority lane", () => {
  it("drains volume-bearing tokens (best first) before the newest-first backlog", async () => {
    // Backlog order (newest-first) would serve junk1/junk2 first; the
    // priority lane must pull weth/spcx ahead, higher volume first.
    const { repo } = fakeTokens(["0xjunk1", "0xjunk2", "0xweth", "0xspcx"], {
      "0xweth": 500_000,
      "0xspcx": 90_000,
    });
    const ds = fakeDexscreener({
      "0xjunk1": "miss",
      "0xjunk2": "miss",
      "0xweth": "https://img/weth.png",
      "0xspcx": "https://img/spcx.png",
    });
    const svc = makeService(repo, ds);

    expect(await svc.backfillPass()).toBe("worked");
    // First fetch batch = the priority lane, volume-descending.
    expect(ds.calls[0]).toEqual(["0xweth", "0xspcx"]);
    // The junk backlog still drains afterwards in the same pass.
    expect(ds.calls.flat()).toEqual(
      expect.arrayContaining(["0xjunk1", "0xjunk2"]),
    );
  });
});

describe("LogoEnrichmentService lifecycle", () => {
  it("a drained pass reports drained without calling DexScreener", async () => {
    const { repo } = fakeTokens([]);
    const ds = fakeDexscreener({});
    const svc = makeService(repo, ds);
    expect(await svc.backfillPass()).toBe("drained");
    expect(ds.calls).toHaveLength(0);
  });

  it("stop() ends an in-flight pass at the next batch boundary", async () => {
    const empty = Array.from({ length: 500 }, (_, i) => `0x${i.toString(16).padStart(4, "0")}`);
    const { repo } = fakeTokens(empty);
    const answers: Record<string, string> = {};
    for (const a of empty) answers[a] = "https://img/x.png";
    const ds = fakeDexscreener(answers);
    const svc = makeService(repo, ds);
    const fetchSpy = vi.spyOn(ds, "fetchLogosDetailed");
    // Stop after the first fetch resolves.
    fetchSpy.mockImplementationOnce(async (addresses: string[]) => {
      svc.stop();
      const found = new Map(addresses.map((a) => [a.toLowerCase(), "https://img/x.png"]));
      return { found, definitiveMisses: new Set<string>() };
    });
    await svc.backfillPass();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

describe("LogoEnrichmentService shutdown", () => {
  it("stopBackgroundBackfill() ends a 200-token batch at the sub-batch in flight and stamps what was answered", async () => {
    // A batch is 25 sub-batches of 8, paced at 2 s each: about 48 s even when
    // DexScreener answers at once. The sweep honoured stop only after the
    // whole batch, so a restart during the sweep spent the 12 s drain budget
    // waiting for it and then closed the pools under the batch's writes.
    const addresses = Array.from({ length: 200 }, (_, i) => `0x${(i + 1).toString(16).padStart(40, "0")}`);
    const { repo, checkedAt } = fakeTokens(addresses);
    let requests = 0;
    let firstSubBatchSent!: () => void;
    const firstSubBatch = new Promise<void>((resolve) => (firstSubBatchSent = resolve));
    // Left stubbed if the stop fails, so a sweep still running never reaches the network.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        requests += 1;
        if (requests === 8) firstSubBatchSent();
        // DexScreener's definitive "no logo": a 200 answer with no pairs.
        return { ok: true, status: 200, json: async () => [] };
      }),
    );
    const svc = new LogoEnrichmentService(
      repo,
      new DexscreenerLogoService("robinhood", true, new NoopLogger() as never),
      new NoopLogger() as never,
    );

    // Past the sweep's 30 s boot delay, then real time for its pacing.
    vi.useFakeTimers();
    try {
      svc.startBackgroundBackfill();
      vi.advanceTimersByTime(30_000);
    } finally {
      vi.useRealTimers();
    }
    await firstSubBatch; // the first 8 are answered, and the sweep paces before the next 8

    const stopping = svc.stopBackgroundBackfill();
    expect(await settlesWithin(stopping, 1_000)).toBe("settled");
    expect(requests).toBe(8);
    // The 8 definitive misses are still stamped; the other 192 stay eligible for the next boot.
    expect(checkedAt.size).toBe(8);
    vi.unstubAllGlobals();
  });
});
