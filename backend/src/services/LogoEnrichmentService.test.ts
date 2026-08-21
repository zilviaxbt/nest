import { describe, expect, it, vi } from "vitest";

import { LogoEnrichmentService } from "./LogoEnrichmentService";
import type { DexscreenerLogoService } from "./DexscreenerLogoService";
import type { ITokenRepository } from "../interfaces";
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

/** In-memory ITokenRepository covering exactly what the service touches. */
function fakeTokens(empty: string[]) {
  const logos = new Map<string, string>();
  const checkedAt = new Map<string, number>();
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
        .filter((a) => !logos.has(a))
        .filter((a) => {
          const at = checkedAt.get(a);
          return at === undefined || at < cutoff;
        })
        .slice(0, limit)
        .map(token);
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
  answers: Record<string, string | "miss" | "transient">,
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
