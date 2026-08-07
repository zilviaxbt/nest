import { describe, expect, it } from "vitest";
import {
  EM_DASH,
  MINUS,
  deltaCell,
  deltaTier,
  formatDelta,
} from "./market-format";

describe("formatDelta", () => {
  it.each([
    // missing / non-finite → em dash, never "NaN%"
    [null, EM_DASH],
    [undefined, EM_DASH],
    [NaN, EM_DASH],
    [Infinity, EM_DASH],
    [-Infinity, EM_DASH],
    ["not-a-number", EM_DASH],
    // zero: no direction, no sign, fixed one decimal
    [0, "0.0%"],
    // <10%: one decimal, signed
    [0.04, "+0.0%"],
    [-0.04, `${MINUS}0.0%`],
    [4.24, "+4.2%"],
    [-4.24, `${MINUS}4.2%`],
    [9.99, "+10.0%"], // banding is by value, not by the rounded rendering
    // 10–1000%: no decimals
    [10, "+10%"],
    [-10, `${MINUS}10%`],
    [312.4, "+312%"],
    [-312.4, `${MINUS}312%`],
    [999.9, "+1000%"],
    // ≥1000%: ×-multiplier notation — true ratio 1 + Δ/100, one decimal
    [1000, "×11.0"],
    [1140, "×12.4"],
    [2400, "×25.0"],
    // the × band is gains-only; a (bogus) −1000% stays a signed percent
    [-1000, `${MINUS}1000%`],
    // API values arrive as strings
    ["5.5", "+5.5%"],
    ["-25", `${MINUS}25%`],
  ])("formatDelta(%s) → %s", (input, expected) => {
    expect(formatDelta(input as never)).toBe(expected);
  });

  it("uses the true minus (U+2212), never the hyphen-minus", () => {
    const out = formatDelta(-4.2);
    expect(out).toContain("−");
    expect(out).not.toContain("-");
  });
});

describe("deltaTier boundaries", () => {
  it.each([
    [0, "flat"],
    [0.49, "flat"],
    [-0.49, "flat"],
    [0.5, "moving"], // flat/moving edge: 0.5 is moving
    [-0.5, "moving"],
    [9.99, "moving"],
    [10, "surging"], // moving/surging edge: 10 is surging
    [-10, "surging"],
    [25, "surging"], // surging/ripping edge: 25 still surging
    [25.01, "ripping"],
    [-25.01, "ripping"],
    [1140, "ripping"],
  ] as const)("deltaTier(%d) → %s", (input, expected) => {
    expect(deltaTier(input)).toBe(expected);
  });
});

describe("deltaCell — ladder classes (comfortable)", () => {
  it("missing value renders a muted em dash with no tier", () => {
    const cell = deltaCell(null);
    expect(cell.text).toBe(EM_DASH);
    expect(cell.tier).toBeNull();
    expect(cell.className).toBe("text-muted-foreground/50");
    expect(cell.rowEdgeClass).toBe("");
  });

  it("flat keeps the sign but speaks muted", () => {
    const cell = deltaCell(0.2);
    expect(cell.text).toBe("+0.2%");
    expect(cell.tier).toBe("flat");
    expect(cell.className).toBe("text-muted-foreground");
    expect(cell.rowEdgeClass).toBe("");
  });

  it("moving uses the contrast-safe -text tokens, no chip", () => {
    const up = deltaCell(4.2);
    expect(up.className).toBe("text-positive-text");
    const down = deltaCell(-4.2);
    expect(down.className).toBe("text-negative-text");
    expect(down.text).toBe(`${MINUS}4.2%`);
    expect(down.rowEdgeClass).toBe("");
  });

  it("surging adds the raw-hue chip on top of the -text color", () => {
    const up = deltaCell(15);
    expect(up.tier).toBe("surging");
    expect(up.className).toContain("bg-positive/[0.12]");
    expect(up.className).toContain("border-positive/[0.25]");
    expect(up.className).toContain("text-positive-text");
    expect(up.rowEdgeClass).toBe("");

    const down = deltaCell(-15);
    expect(down.className).toContain("bg-negative/[0.12]");
    expect(down.className).toContain("border-negative/[0.25]");
    expect(down.className).toContain("text-negative-text");
  });

  it("ripping keeps the chip and marks the row for the raw-hue heat edge", () => {
    const up = deltaCell(30);
    expect(up.tier).toBe("ripping");
    expect(up.className).toContain("bg-positive/[0.12]");
    expect(up.rowEdgeClass).toBe("row-edge-positive");

    const down = deltaCell(-30);
    expect(down.rowEdgeClass).toBe("row-edge-negative");
  });

  it("a moonshot goes gold (×-notation) but stays a positive-family chip", () => {
    const cell = deltaCell(1140);
    expect(cell.text).toBe("×12.4");
    expect(cell.multiplier).toBe(true);
    expect(cell.tier).toBe("ripping");
    expect(cell.className).toContain("text-gold");
    expect(cell.className).not.toContain("text-positive-text");
    expect(cell.className).toContain("bg-positive/[0.12]");
    expect(cell.rowEdgeClass).toBe("row-edge-positive");
  });
});

describe("deltaCell — dense/pit collapse to 3 steps (DECISION D5)", () => {
  it.each(["dense", "pit"] as const)(
    "%s density strips the chip from surging, keeping text color only",
    (density) => {
      const cell = deltaCell(15, { density });
      expect(cell.tier).toBe("surging");
      expect(cell.className).toBe("text-positive-text");
      expect(cell.className).not.toContain("bg-positive");
      expect(cell.rowEdgeClass).toBe("");
    }
  );

  it.each(["dense", "pit"] as const)(
    "%s density keeps the ripping row edge but not the chip",
    (density) => {
      const cell = deltaCell(-30, { density });
      expect(cell.className).toBe("text-negative-text");
      expect(cell.rowEdgeClass).toBe("row-edge-negative");
    }
  );

  it("comfortable is the default density", () => {
    expect(deltaCell(15).className).toContain("bg-positive/[0.12]");
    expect(deltaCell(15, { density: "comfortable" }).className).toContain(
      "bg-positive/[0.12]"
    );
  });

  it("flat and moving are identical across densities (no chip to strip)", () => {
    for (const density of ["comfortable", "dense", "pit"] as const) {
      expect(deltaCell(0.2, { density }).className).toBe("text-muted-foreground");
      expect(deltaCell(-4.2, { density }).className).toBe("text-negative-text");
    }
  });
});
