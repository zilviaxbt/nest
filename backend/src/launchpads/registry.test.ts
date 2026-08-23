import { describe, expect, it } from "vitest";

import {
  LAUNCHPADS,
  allLaunchpads,
  byLaunchEventFactory,
  byPoolFactory,
  bySlug,
} from "./registry";

/**
 * The registry is the attribution source of truth for the launchpads feature:
 * pool factories map instant-pool pads, event factories map the NOXA path, and
 * everything is address-case-insensitive because callers hand in whatever
 * casing the chain/logs produced.
 */

const PONS_FACTORY = "0x0d1ebb179cdbca88d74c923c4255cb2b17474afd";
const PARTY_FACTORY = "0xe51960f1b45f1c9fb6d166e6a884f866fc70433b";
const OPENFAIR_FACTORY = "0x1ac9db4a2608ba45d6127b1737949b51bb54b7f3";
const NOXA_EVENT_FACTORY = "0x52453b4289a6c3a70bb8b4682bcd3d8731267e28";
/** Generic DEX factories that must NOT attribute to any pad. */
const GENERIC_V2_A = "0x8bceaa40b9acdfaedf85adf4ff01f5ad6517937f";
const GENERIC_V2_B = "0xfc2e4da3edb2e18100473339c763705d263d20a9";
const GENERIC_V3 = "0x1f7d7550b1b028f7571e69a784071f0205fd2efa";

describe("launchpad registry lookups", () => {
  it("maps each instant-pool pad's pool factory to its entry", () => {
    expect(byPoolFactory(PONS_FACTORY)?.slug).toBe("pons");
    expect(byPoolFactory(PARTY_FACTORY)?.slug).toBe("party");
    expect(byPoolFactory(OPENFAIR_FACTORY)?.slug).toBe("openfair");
  });

  it("is case-insensitive on addresses (logs arrive in mixed casing)", () => {
    expect(byPoolFactory(PONS_FACTORY.toUpperCase().replace("0X", "0x"))?.slug).toBe("pons");
    expect(byLaunchEventFactory(NOXA_EVENT_FACTORY.toUpperCase().replace("0X", "0x"))?.slug).toBe(
      "noxa",
    );
  });

  it("maps NOXA's dead event factory (historical rows must keep attributing)", () => {
    const noxa = byLaunchEventFactory(NOXA_EVENT_FACTORY);
    expect(noxa?.slug).toBe("noxa");
    expect(noxa?.status).toBe("dead");
    expect(noxa?.kind).toBe("event-factory");
    expect(noxa?.url).toBe("https://fun.noxa.fi/rh");
    expect(noxa?.graduationTargetNative).toBe(4.2);
    // The event factory is not a pool factory — the two axes stay disjoint.
    expect(byPoolFactory(NOXA_EVENT_FACTORY)).toBeUndefined();
  });

  it("does not attribute generic DEX factories to any pad", () => {
    for (const f of [GENERIC_V2_A, GENERIC_V2_B, GENERIC_V3]) {
      expect(byPoolFactory(f)).toBeUndefined();
      expect(byLaunchEventFactory(f)).toBeUndefined();
    }
  });

  it("pools.trade attributes via its four TokenLaunched emitters (hookless v4 — no pool factories)", () => {
    const pt = bySlug("poolstrade");
    expect(pt?.kind).toBe("v4-hooks");
    expect(pt?.status).toBe("active");
    // Its pools are hookless, so pool-factory (hook) attribution stays EMPTY
    // by design — the launchpad contracts' TokenLaunched event is the key.
    expect(pt?.poolFactories).toHaveLength(0);
    expect(pt?.launchEventFactories).toHaveLength(4);
    expect(pt?.launchEventFactories).toContain("0x23f8209572b4a1c2ad88a42749e830791fb027f1");
    expect(pt?.url).toBe("https://pools.trade");
    expect(allLaunchpads().map((p) => p.slug)).toContain("poolstrade");
  });

  it("stores every address lowercased and every slug uniquely", () => {
    const slugs = new Set<string>();
    for (const pad of LAUNCHPADS) {
      expect(slugs.has(pad.slug)).toBe(false);
      slugs.add(pad.slug);
      for (const a of [...pad.poolFactories, ...pad.entryContracts, ...pad.launchEventFactories]) {
        expect(a).toBe(a.toLowerCase());
      }
    }
  });
});
