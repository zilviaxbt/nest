import { describe, expect, it } from "vitest";

import type { Launch } from "@/lib/types";
import {
  deployerChip,
  launchDeployerHistory,
  launchIndexLatencySec,
  launchReceiptChip,
  type DeployerHistory,
} from "./launch-helpers";

const hist = (over: Partial<DeployerHistory> = {}): DeployerHistory => ({
  tier: "mixed",
  launches: 3,
  active: 1,
  inactive: 1,
  collapsed: 1,
  totalPrior: 3,
  rawPrior: 3,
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
    expect(launchDeployerHistory(launchWith(hist({ launches: 2.5 })))).toBeNull();
    expect(launchDeployerHistory(launchWith(hist({ totalPrior: -2 })))).toBeNull();
    expect(launchDeployerHistory(launchWith(hist({ rawPrior: 1.5 })))).toBeNull();
  });

  it("rejects buckets that do not sum to launches — a corrupt row can never hide collapses", () => {
    // The masking shape: zero launches claimed while collapses exist.
    expect(launchDeployerHistory(launchWith(hist({ launches: 0, active: 0, inactive: 0, collapsed: 3 })))).toBeNull();
    expect(launchDeployerHistory(launchWith(hist({ launches: 5 })))).toBeNull();
  });
});

describe("deployerChip", () => {
  it("renders nothing without history — no chip beats a guessed chip", () => {
    expect(deployerChip(null)).toBeNull();
  });

  it("1st launch requires a TRULY empty prior record, not merely an unscored one", () => {
    const chip = deployerChip(
      hist({ tier: "first-launch", launches: 0, active: 0, inactive: 0, collapsed: 0, totalPrior: 0, rawPrior: 0 }),
    );
    expect(chip).toMatchObject({ label: "1st launch", tone: "muted" });
    expect(chip!.title).toContain("no prior record");
  });

  it("a deployer with one judged prior shows the count, never '1st launch'", () => {
    // Backend deliberately tiers one clean prior as "first-launch" (not
    // enough for established) — the FACE must still show the prior exists.
    const chip = deployerChip(
      hist({ tier: "first-launch", launches: 1, active: 1, inactive: 0, collapsed: 0, totalPrior: 1, rawPrior: 1 }),
    );
    expect(chip).toMatchObject({ label: "0/1 collapsed", tone: "muted" });
  });

  it("a diverged aggregation (totalPrior 0 WITH judged counts) shows the collapse, never '1st launch'", () => {
    // Reachable when the outcomes and launches tables disagree on a deployer:
    // the summary keys off outcomes, the population off launches.
    const chip = deployerChip(
      hist({ tier: "mixed", launches: 1, active: 0, inactive: 0, collapsed: 1, totalPrior: 0, rawPrior: 0 }),
    );
    expect(chip).toMatchObject({ label: "1/1 collapsed", tone: "muted" });
  });

  it("all-young siblings read 'too new', never '1st launch' and never established", () => {
    const chip = deployerChip(
      hist({ tier: "first-launch", launches: 0, active: 0, inactive: 0, collapsed: 0, totalPrior: 0, rawPrior: 9 }),
    );
    expect(chip).toMatchObject({ label: "9 prior · too new", tone: "muted" });
    expect(chip!.title).toContain("too new to have proven anything");
  });

  it("a complete clean record speaks positive with the collapsed count leading", () => {
    const chip = deployerChip(
      hist({ tier: "established", launches: 4, active: 3, inactive: 1, collapsed: 0, totalPrior: 4, rawPrior: 4 }),
    );
    expect(chip).toMatchObject({ label: "0/4 collapsed", tone: "positive" });
    expect(chip!.title).toContain("3 active, 1 inactive, 0 collapsed");
  });

  it("an INCOMPLETE clean record claims nothing — no chip until coverage", () => {
    expect(
      deployerChip(hist({ tier: "established", launches: 2, active: 2, inactive: 0, collapsed: 0, totalPrior: 40, rawPrior: 41 })),
    ).toBeNull();
    // Unknown coverage (old backend without totalPrior) is treated the same.
    expect(
      deployerChip(hist({ tier: "established", launches: 2, active: 2, inactive: 0, collapsed: 0, totalPrior: undefined, rawPrior: undefined })),
    ).toBeNull();
  });

  it("partial coverage still surfaces collapses as a floor — undercounts only", () => {
    const chip = deployerChip(
      hist({ tier: "high-risk", launches: 3, active: 1, inactive: 0, collapsed: 2, totalPrior: 40, rawPrior: 41 }),
    );
    expect(chip).toMatchObject({ label: "≥2 collapsed", tone: "heat" });
    expect(chip!.title).toContain("UNDERCOUNT");
  });

  it("complete records with collapses lead with the fraction; high-risk speaks heat", () => {
    const risky = deployerChip(
      hist({ tier: "high-risk", launches: 5, active: 1, inactive: 0, collapsed: 4, totalPrior: 5, rawPrior: 6 }),
    );
    expect(risky).toMatchObject({ label: "4/5 collapsed", tone: "heat" });
    const mixed = deployerChip(
      hist({ tier: "mixed", launches: 3, active: 1, inactive: 1, collapsed: 1, totalPrior: 3, rawPrior: 3 }),
    );
    expect(mixed).toMatchObject({ label: "1/3 collapsed", tone: "muted" });
  });

  it("every title publishes the criteria — the tiers are never a black box", () => {
    for (const h of [
      hist({ tier: "first-launch", launches: 0, active: 0, inactive: 0, collapsed: 0, totalPrior: 0, rawPrior: 0 }),
      hist({ tier: "first-launch", launches: 0, active: 0, inactive: 0, collapsed: 0, totalPrior: 0, rawPrior: 3 }),
      hist({ tier: "established", launches: 2, active: 2, inactive: 0, collapsed: 0, totalPrior: 2, rawPrior: 2 }),
      hist({ tier: "high-risk", launches: 5, active: 1, inactive: 0, collapsed: 4, totalPrior: 40, rawPrior: 41 }),
    ]) {
      const chip = deployerChip(h)!;
      expect(chip.title).toContain("price fell ≥95%");
      expect(chip.title).toContain("not an identity or intent claim");
    }
  });
});

describe("launch detection receipt", () => {
  const withLatency = (v: unknown): Launch => ({ index_latency_sec: v }) as unknown as Launch;

  it("reads a served latency and renders the measured chip", () => {
    expect(launchIndexLatencySec(withLatency(6))).toBe(6);
    const chip = launchReceiptChip(withLatency(6))!;
    expect(chip.label).toBe("indexed 6s");
    expect(chip.title).toContain("6 seconds after its block");
  });

  it("renders nothing when there is no receipt — never a guess", () => {
    for (const v of [null, undefined, "6", Number.NaN, -3]) {
      expect(launchIndexLatencySec(withLatency(v))).toBeNull();
      expect(launchReceiptChip(withLatency(v))).toBeNull();
    }
    expect(launchIndexLatencySec({} as Launch)).toBeNull();
  });

  it("says zero seconds honestly rather than suppressing it", () => {
    expect(launchReceiptChip(withLatency(0))!.label).toBe("indexed 0s");
  });

  it("uses the singular for one second", () => {
    expect(launchReceiptChip(withLatency(1))!.title).toContain("1 second after");
  });

  it("publishes the method: measured, includes the confirmation wait, never backfilled", () => {
    const title = launchReceiptChip(withLatency(9))!.title;
    expect(title).toContain("measured, not estimated");
    expect(title).toContain("confirmation wait");
    expect(title).toContain("never backfilled");
  });
});
