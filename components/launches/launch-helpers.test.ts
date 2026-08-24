import { describe, expect, it } from "vitest";

import type { Launch } from "@/lib/types";
import {
  deployerChip,
  launchDeployerHistory,
  type DeployerHistory,
} from "./launch-helpers";

const hist = (over: Partial<DeployerHistory> = {}): DeployerHistory => ({
  tier: "mixed",
  launches: 3,
  active: 1,
  inactive: 1,
  collapsed: 1,
  firstLaunchTs: 1_700_000_000,
  ...over,
});

const launchWith = (h: unknown): Launch => ({ deployer_history: h }) as unknown as Launch;

describe("launchDeployerHistory", () => {
  it("returns the history when the DTO carries a well-formed one", () => {
    expect(launchDeployerHistory(launchWith(hist()))).toEqual(hist());
  });

  it("returns null for absent, null, or non-object values", () => {
    expect(launchDeployerHistory({} as Launch)).toBeNull();
    expect(launchDeployerHistory(launchWith(null))).toBeNull();
    expect(launchDeployerHistory(launchWith("established"))).toBeNull();
  });

  it("rejects unknown tiers and malformed counts instead of guessing", () => {
    expect(launchDeployerHistory(launchWith(hist({ tier: "scammer" as DeployerHistory["tier"] })))).toBeNull();
    expect(launchDeployerHistory(launchWith(hist({ launches: Number.NaN })))).toBeNull();
    expect(launchDeployerHistory(launchWith(hist({ collapsed: -1 })))).toBeNull();
  });
});

describe("deployerChip", () => {
  it("renders nothing without history — no chip beats a guessed chip", () => {
    expect(deployerChip(null)).toBeNull();
  });

  it("first-launch: muted, no counts to speak of", () => {
    const chip = deployerChip(hist({ tier: "first-launch", launches: 0, active: 0, inactive: 0, collapsed: 0 }));
    expect(chip).toMatchObject({ label: "1st launch", tone: "muted" });
    expect(chip!.title).toContain("no prior record");
  });

  it("zero launches wins over a stale tier — never claims priors that aren't there", () => {
    expect(deployerChip(hist({ tier: "established", launches: 0, active: 0, inactive: 0, collapsed: 0 }))!.label).toBe(
      "1st launch",
    );
  });

  it("established with no collapses speaks positive; counts are on the face", () => {
    const chip = deployerChip(hist({ tier: "established", launches: 4, active: 3, inactive: 1, collapsed: 0 }));
    expect(chip).toMatchObject({ label: "4 prior · 0 collapsed", tone: "positive" });
    expect(chip!.title).toContain("3 active, 1 inactive, none collapsed");
  });

  it("mixed with collapses stays muted — counts carry the judgement, not the color", () => {
    const chip = deployerChip(hist({ tier: "mixed", launches: 3, active: 1, inactive: 1, collapsed: 1 }));
    expect(chip).toMatchObject({ label: "3 prior · 1 collapsed", tone: "muted" });
  });

  it("high-risk speaks heat", () => {
    const chip = deployerChip(hist({ tier: "high-risk", launches: 5, active: 1, inactive: 0, collapsed: 4 }));
    expect(chip).toMatchObject({ label: "5 prior · 4 collapsed", tone: "heat" });
    expect(chip!.title).toContain("1 active, 0 inactive, 4 collapsed");
  });

  it("every title publishes the criteria — the tiers are never a black box", () => {
    for (const h of [
      hist({ tier: "first-launch", launches: 0 }),
      hist({ tier: "established", collapsed: 0 }),
      hist({ tier: "high-risk", collapsed: 4 }),
    ]) {
      expect(deployerChip(h)!.title).toContain("price fell ≥95%");
      expect(deployerChip(h)!.title).toContain("not an identity or intent claim");
    }
  });
});
