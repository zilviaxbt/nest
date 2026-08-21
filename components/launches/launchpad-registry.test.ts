import { describe, expect, it } from "vitest";
import type { Launch } from "@/lib/types";
import {
  padChipForLaunch,
  parseLaunchpadStatus,
  prettyPadName,
  type LaunchpadInfo,
} from "./launchpad-registry";
import {
  graduationTarget,
  launchHref,
  launchSource,
  statusLabel,
  statusTone,
} from "./launch-helpers";

const PAD: LaunchpadInfo = {
  slug: "noxa",
  name: "NOXA Fun",
  kind: "bonding-curve",
  status: "active",
  count24h: 12,
  countTotal: 340,
  url: "https://example.org/pad",
};

describe("parseLaunchpadStatus", () => {
  it("parses the new per-pad list shape", () => {
    const pads = parseLaunchpadStatus([
      { slug: "noxa", name: "NOXA Fun", kind: "bonding-curve", status: "active", count24h: 12, countTotal: 340 },
      { slug: "moon-pad", status: "dead" },
    ]);
    expect(pads).toHaveLength(2);
    expect(pads[0]).toMatchObject({ slug: "noxa", name: "NOXA Fun", count24h: 12, countTotal: 340, status: "active" });
    // Missing name is prettified from the slug; missing counts stay null.
    expect(pads[1]).toMatchObject({ slug: "moon-pad", name: "Moon Pad", status: "dead", count24h: null, countTotal: null });
  });

  it("parses wrapper and keyed-object shapes", () => {
    expect(parseLaunchpadStatus({ launchpads: [{ slug: "a" }] })).toHaveLength(1);
    expect(parseLaunchpadStatus({ pads: [{ id: "b" }] })[0].slug).toBe("b");
    const keyed = parseLaunchpadStatus({ noxa: { name: "NOXA Fun", count_24h: "7", status: "active" } });
    expect(keyed[0]).toMatchObject({ slug: "noxa", name: "NOXA Fun", count24h: 7 });
  });

  it("parses the legacy string status map", () => {
    const pads = parseLaunchpadStatus({ noxa: "ok", ghost: "dead" });
    expect(pads).toEqual([
      expect.objectContaining({ slug: "noxa", status: "active", count24h: null }),
      expect.objectContaining({ slug: "ghost", status: "dead" }),
    ]);
  });

  it("returns [] for garbage", () => {
    expect(parseLaunchpadStatus(null)).toEqual([]);
    expect(parseLaunchpadStatus("nope")).toEqual([]);
    expect(parseLaunchpadStatus(42)).toEqual([]);
    expect(parseLaunchpadStatus([{ noSlug: true }])).toEqual([]);
  });
});

describe("padChipForLaunch", () => {
  it("prefers the registry entry (name + dead flag) for the launch source", () => {
    const launch = { launch_source: "NOXA" } as Launch;
    expect(padChipForLaunch(launch, [{ ...PAD, status: "dead" }])).toEqual({ name: "NOXA Fun", dead: true });
  });

  it("falls back to the launch's own provenance fields, then null", () => {
    expect(padChipForLaunch({ launchpad_name: "Moon Pad" } as Launch)).toEqual({ name: "Moon Pad", dead: false });
    expect(padChipForLaunch({ source: "moon-pad" } as Launch)).toEqual({ name: "Moon Pad", dead: false });
    expect(padChipForLaunch({} as Launch)).toBeNull();
  });
});

describe("launch-helpers (defensive accessors)", () => {
  it("launchSource reads source then legacy launch_source", () => {
    expect(launchSource({ source: "a", launch_source: "b" } as Launch)).toBe("a");
    expect(launchSource({ launch_source: "b" } as Launch)).toBe("b");
    expect(launchSource({} as Launch)).toBeNull();
  });

  it("launchHref never hardcodes an external pad", () => {
    expect(launchHref({ pair_href: "/pair/0xp" } as Launch)).toBe("/pair/0xp");
    expect(launchHref({ vault_address: "0xv" } as Launch)).toBe("/pair/0xv");
    expect(launchHref({ launchpad_url: "https://pad.example" } as Launch)).toBe("https://pad.example");
    expect(launchHref({} as Launch, "https://registry.example")).toBe("https://registry.example");
    expect(launchHref({} as Launch)).toBe("/launchpads");
  });

  it("graduationTarget uses the per-launch field with the 4.2 fallback", () => {
    expect(graduationTarget({ graduation_target: 6 } as Launch)).toBe(6);
    expect(graduationTarget({ graduation_target: 0 } as Launch)).toBe(4.2);
    expect(graduationTarget({} as Launch)).toBe(4.2);
  });

  it("status vocabulary matches PairTable's LaunchpadBadge", () => {
    expect(statusLabel("ongoing")).toBe("Live");
    expect(statusLabel("finished")).toBe("Graduated");
    expect(statusTone("ongoing")).toContain("heat");
    expect(statusTone("finished")).toContain("positive");
  });

  it("prettyPadName title-cases slugs", () => {
    expect(prettyPadName("moon_pad")).toBe("Moon Pad");
    expect(prettyPadName("noxa")).toBe("Noxa");
  });
});
