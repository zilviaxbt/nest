import { describe, expect, it } from "vitest";

import type { IRepositories } from "../interfaces";
import { makeEnv } from "../test/kit";
import type { DexConfig, Launch, LaunchConfig } from "../types";
import type { PriceService } from "../pricing";
import { AnalyticsService } from "./AnalyticsService";

/**
 * Launch attribution: /launches rows resolve their `factory` through the
 * launchpad registry (event factory OR pool factory), legacy configured
 * factories fall back to NOXA, anything else becomes the "unknown" pseudo-pad,
 * and /launchpad-status now lists per-pad counts while keeping the legacy
 * single-launchpad keys the current frontend badge reads.
 */

const WETH = "0x000000000000000000000000000000000000beef";
const PONS_FACTORY = "0x0d1ebb179cdbca88d74c923c4255cb2b17474afd";
const NOXA_EVENT_FACTORY = "0x52453b4289a6c3a70bb8b4682bcd3d8731267e28";
const LEGACY_FACTORY = "0x00000000000000000000000000000000000000f1";
const RANDOM_FACTORY = "0x00000000000000000000000000000000000000f2";

const NOW = Math.floor(Date.now() / 1000);

function makeService(repos: IRepositories): AnalyticsService {
  const price = { tokenPriceUsd: async () => null } as unknown as PriceService;
  const dex: DexConfig = {
    factories: [],
    v3Factories: [],
    v3RefreshIntervalMs: 0,
    v3RefreshMaxPools: 0,
    v4PoolManagers: [],
    v4Disabled: false,
    wrappedNative: WETH,
    stablecoins: [],
    minLiquidityNative: 0,
    minMarketCapLiquidityUsd: 0,
    maxMarketCapUsd: 1e15,
    listedQuotes: [],
    excludeStableBases: false,
    minListingLiquidityUsd: 0,
  };
  const launch: LaunchConfig = {
    factories: [LEGACY_FACTORY],
    launchpadUrl: "https://fun.noxa.fi/rh",
    graduationTargetNative: 7, // deliberately != the registry's 4.2
    lookbackBlocks: 0,
    synthDisabled: false,
  };
  return new AnalyticsService(repos, price, dex, launch);
}

let seq = 0;
function launch(token: string, factory: string, over: Partial<Launch> = {}): Launch {
  seq += 1;
  return {
    token,
    deployer: "0x00000000000000000000000000000000000000dd",
    pool: `0x${(0xa000 + seq).toString(16).padStart(40, "0")}`,
    pairToken: WETH,
    factory,
    block: 100 + seq,
    ts: NOW - seq, // newest first ordering stays deterministic
    txHash: `0x${seq.toString(16).padStart(64, "0")}`,
    initialBuyAmount: "0",
    ...over,
  };
}

const T1 = "0x00000000000000000000000000000000000000a1";
const T2 = "0x00000000000000000000000000000000000000a2";
const T3 = "0x00000000000000000000000000000000000000a3";
const T4 = "0x00000000000000000000000000000000000000a4";

describe("AnalyticsService.launches attribution", () => {
  async function seededService() {
    const { repos } = makeEnv();
    await repos.launches.upsert(launch(T1, PONS_FACTORY));
    await repos.launches.upsert(
      launch(T2, NOXA_EVENT_FACTORY, { initialBuyAmount: "500000000000000000" }),
    );
    await repos.launches.upsert(launch(T3, LEGACY_FACTORY));
    await repos.launches.upsert(launch(T4, RANDOM_FACTORY));
    return { repos, service: makeService(repos) };
  }

  it("attributes a pool-factory row to its pad (pons) with no URL until confirmed", async () => {
    const { service } = await seededService();
    const rows = await service.launches();
    const pons = rows.find((r) => r.token === T1);
    expect(pons?.source).toBe("pons");
    expect(pons?.launchpadName).toBe("Pons");
    expect(pons?.launchpadUrl).toBe(""); // registry url is null (TODO: confirm site)
    // No registry override for pons -> config default.
    expect(pons?.graduationTarget).toBe(7);
  });

  it("keeps NOXA's existing behavior: config URL base + config graduation target", async () => {
    const { service } = await seededService();
    const rows = await service.launches();
    const noxa = rows.find((r) => r.token === T2);
    expect(noxa?.source).toBe("noxa");
    expect(noxa?.launchpadName).toBe("NOXA Fun");
    expect(noxa?.launchpadUrl).toBe(`https://fun.noxa.fi/rh/${T2}`);
    // LAUNCH_GRADUATION_TARGET_ETH stays authoritative for NOXA (operator knob).
    expect(noxa?.graduationTarget).toBe(7);
    // Stored-but-previously-dropped column now reaches the DTO.
    expect(noxa?.initialBuyAmount).toBe("500000000000000000");
  });

  it("falls back to NOXA for a legacy configured LAUNCH_FACTORY_ADDRESS", async () => {
    const { service } = await seededService();
    const rows = await service.launches();
    expect(rows.find((r) => r.token === T3)?.source).toBe("noxa");
  });

  it("labels unmatched factories as the 'unknown' pseudo-pad without a link", async () => {
    const { service } = await seededService();
    const rows = await service.launches();
    const unknown = rows.find((r) => r.token === T4);
    expect(unknown?.source).toBe("unknown");
    expect(unknown?.launchpadName).toBe("Unknown");
    expect(unknown?.launchpadUrl).toBe("");
  });
});

describe("AnalyticsService.launchpadStatus", () => {
  it("keeps the legacy keys and adds per-pad counts (zero-count pads included)", async () => {
    const { repos } = makeEnv();
    // Two pons launches: one fresh, one 2 days old (outside the 24h window).
    await repos.launches.upsert(launch(T1, PONS_FACTORY, { ts: NOW - 60 }));
    await repos.launches.upsert(launch(T2, PONS_FACTORY, { ts: NOW - 2 * 86400 }));
    await repos.launches.upsert(launch(T3, NOXA_EVENT_FACTORY, { ts: NOW - 60 }));
    const service = makeService(repos);

    const status = await service.launchpadStatus();

    // Legacy shape untouched — the current frontend badge reads these keys.
    expect(status.launchpad).toBe("https://fun.noxa.fi/rh");
    expect(status.factory).toBe(LEGACY_FACTORY);
    expect(status.graduation_target_eth).toBe("7");

    const bySlug = new Map(status.pads.map((p) => [p.slug, p]));
    expect([...bySlug.keys()].sort()).toEqual(
      ["noxa", "openfair", "party", "pons", "poolstrade"].sort(),
    );
    expect(bySlug.get("pons")).toMatchObject({ count24h: 1, countTotal: 2, kind: "instant-pool" });
    expect(bySlug.get("noxa")).toMatchObject({ count24h: 1, countTotal: 1, status: "dead" });
    // Known pad with zero counts until its V4 PoolManager ingestion lands.
    expect(bySlug.get("poolstrade")).toMatchObject({
      kind: "v4-hooks",
      status: "active",
      count24h: 0,
      countTotal: 0,
    });
  });
});
