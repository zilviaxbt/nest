import { describe, expect, it } from "vitest";
import { NUMERIC_CASES, type NumericCaseLabel } from "./cases";
import {
  COMPACT_CEILING,
  formatAprPercent,
  formatDeltaAmount,
  formatPercentCompact,
  formatPercentPrecise,
  formatSignedAmount,
  formatTokenBalance,
  toFiniteNumber,
} from "./number";

function characterize(
  name: string,
  fn: (v: string | number | null | undefined) => string,
  expected: Record<NumericCaseLabel, string>
): void {
  describe(name, () => {
    for (const c of NUMERIC_CASES) {
      it(`${c.label} → ${JSON.stringify(expected[c.label])}`, () => {
        expect(fn(c.value)).toBe(expected[c.label]);
      });
    }
  });
}

describe("toFiniteNumber", () => {
  const expected: Record<NumericCaseLabel, number | null> = {
    null: null,
    undefined: null,
    zero: 0,
    negThousands: -1234.5678,
    negSubCent: -0.005,
    subTenThousandth: 0.00005,
    tenThousandth: 0.0001,
    halfCent: 0.005,
    cent: 0.01,
    half: 0.5,
    one: 1,
    oneAndAHalf: 1.5,
    justUnderThousand: 999.99,
    thousand: 1000,
    thousands: 1234.5678,
    million: 1e6,
    millionAndAHalf: 1.5e6,
    billion: 1e9,
    billions: 1.23e9,
    infinity: null,
    negInfinity: null,
    nan: null,
    numericString: 1234.5678,
    emptyString: null,
    garbageString: null,
  };

  for (const c of NUMERIC_CASES) {
    it(`${c.label} → ${expected[c.label]}`, () => {
      expect(toFiniteNumber(c.value)).toBe(expected[c.label]);
    });
  }
});

characterize("formatPercentCompact", formatPercentCompact, {
  null: "—",
  undefined: "—",
  zero: "0.00%",
  negThousands: "-1235%",
  negSubCent: "-0.01%",
  subTenThousandth: "+0.00%",
  tenThousandth: "+0.00%",
  halfCent: "+0.01%",
  cent: "+0.01%",
  half: "+0.50%",
  one: "+1.00%",
  oneAndAHalf: "+1.50%",
  justUnderThousand: "+999.99%",
  thousand: "+1000%",
  thousands: "+1235%",
  million: "+1000000%",
  millionAndAHalf: "+1500000%",
  billion: "+1000000000%",
  billions: "+1230000000%",
  infinity: "—",
  negInfinity: "—",
  nan: "—",
  numericString: "+1235%",
  emptyString: "—",
  garbageString: "—",
});

// HotPairsSection shows one decimal.
characterize(
  "formatPercentCompact with one decimal",
  (v) => formatPercentCompact(v, { decimals: 1 }),
  {
    null: "—",
    undefined: "—",
    zero: "0.0%",
    negThousands: "-1235%",
    negSubCent: "-0.0%",
    subTenThousandth: "+0.0%",
    tenThousandth: "+0.0%",
    halfCent: "+0.0%",
    cent: "+0.0%",
    half: "+0.5%",
    one: "+1.0%",
    oneAndAHalf: "+1.5%",
    justUnderThousand: "+1000.0%",
    thousand: "+1000%",
    thousands: "+1235%",
    million: "+1000000%",
    millionAndAHalf: "+1500000%",
    billion: "+1000000000%",
    billions: "+1230000000%",
    infinity: "—",
    negInfinity: "—",
    nan: "—",
    numericString: "+1235%",
    emptyString: "—",
    garbageString: "—",
  }
);

characterize("formatPercentPrecise", formatPercentPrecise, {
  null: "—",
  undefined: "—",
  zero: "0.00%",
  negThousands: "-1234.57%",
  negSubCent: "-0.01%",
  subTenThousandth: "+0.00%",
  tenThousandth: "+0.00%",
  halfCent: "+0.01%",
  cent: "+0.01%",
  half: "+0.50%",
  one: "+1.00%",
  oneAndAHalf: "+1.50%",
  justUnderThousand: "+999.99%",
  thousand: "+1000.00%",
  thousands: "+1234.57%",
  million: "+1000000.00%",
  millionAndAHalf: "+1500000.00%",
  billion: "+1000000000.00%",
  billions: "+1230000000.00%",
  infinity: "—",
  negInfinity: "—",
  nan: "—",
  numericString: "+1234.57%",
  emptyString: "—",
  garbageString: "—",
});

characterize("formatAprPercent", formatAprPercent, {
  null: "—",
  undefined: "—",
  zero: "—",
  negThousands: "—",
  negSubCent: "—",
  subTenThousandth: "0.00%",
  tenThousandth: "0.00%",
  halfCent: "0.01%",
  cent: "0.01%",
  half: "0.50%",
  one: "1.00%",
  oneAndAHalf: "1.50%",
  justUnderThousand: "1000.0%",
  thousand: "1000%",
  thousands: "1235%",
  million: "1000000%",
  millionAndAHalf: "1500000%",
  billion: "1000000000%",
  billions: "1230000000%",
  infinity: "—",
  negInfinity: "—",
  nan: "—",
  numericString: "1235%",
  emptyString: "—",
  garbageString: "—",
});

characterize("formatSignedAmount", formatSignedAmount, {
  null: "—",
  undefined: "—",
  zero: "0",
  negThousands: "-1.2K",
  negSubCent: "-0.0050",
  subTenThousandth: "0.000050",
  tenThousandth: "0.0001",
  halfCent: "0.0050",
  cent: "0.0100",
  half: "0.5000",
  one: "1.00",
  oneAndAHalf: "1.50",
  justUnderThousand: "999.99",
  thousand: "1.0K",
  thousands: "1.2K",
  million: "1.00M",
  millionAndAHalf: "1.50M",
  billion: "1.00B",
  billions: "1.23B",
  infinity: "—",
  negInfinity: "—",
  nan: "—",
  numericString: "1.2K",
  emptyString: "—",
  garbageString: "—",
});

characterize("formatDeltaAmount", formatDeltaAmount, {
  null: "—",
  undefined: "—",
  zero: "—",
  negThousands: "-1.2K",
  negSubCent: "-0.005000",
  subTenThousandth: "+0.000050",
  tenThousandth: "+0.000100",
  halfCent: "+0.005000",
  cent: "+0.010000",
  half: "+0.500000",
  one: "+1.00",
  oneAndAHalf: "+1.50",
  justUnderThousand: "+999.99",
  thousand: "+1.0K",
  thousands: "+1.2K",
  million: "+1.00M",
  millionAndAHalf: "+1.50M",
  billion: "+1.00B",
  billions: "+1.23B",
  infinity: "—",
  negInfinity: "—",
  nan: "—",
  numericString: "+1.2K",
  emptyString: "—",
  garbageString: "—",
});

characterize("formatTokenBalance", formatTokenBalance, {
  null: "0",
  undefined: "0",
  zero: "0",
  negThousands: "0",
  negSubCent: "0",
  subTenThousandth: "0.00005000",
  tenThousandth: "0.0001000",
  halfCent: "0.005000",
  cent: "0.01000",
  half: "0.5000",
  one: "1.0000",
  oneAndAHalf: "1.5000",
  justUnderThousand: "999.9900",
  thousand: "1.00K",
  thousands: "1.23K",
  million: "1.00M",
  millionAndAHalf: "1.50M",
  // Was "1000.00M" / "1230.00M" before this formatter gained a B tier.
  billion: "1.00B",
  billions: "1.23B",
  infinity: "0",
  negInfinity: "0",
  nan: "0",
  numericString: "1.23K",
  emptyString: "0",
  garbageString: "0",
});

/**
 * Magnitude guard. `toFixed` switches to exponential notation at 1e21, so a
 * token whose `totalSupply` sits near uint256 max (6.9e76, decimals 0) drove
 * real screener output of "$3.79e+41B". No compact formatter may emit an
 * exponent or an unbounded-width number, at any magnitude.
 */
describe("amount formatters at extreme magnitude", () => {
  const compact = [
    ["formatSignedAmount", formatSignedAmount],
    ["formatDeltaAmount", formatDeltaAmount],
    ["formatTokenBalance", formatTokenBalance],
  ] as const;

  it("compacts trillions", () => {
    expect(formatSignedAmount(1.5e12)).toBe("1.50T");
    expect(formatDeltaAmount(1.5e12)).toBe("+1.50T");
    expect(formatTokenBalance(1.5e12)).toBe("1.50T");
    expect(formatSignedAmount(9.9999e14)).toBe("999.99T");
  });

  it("clamps at the ceiling rather than compacting", () => {
    expect(formatSignedAmount(COMPACT_CEILING)).toBe(">999T");
    expect(formatSignedAmount(3.79e50)).toBe(">999T");
    expect(formatSignedAmount(-3.79e50)).toBe("<-999T");
    expect(formatDeltaAmount(3.79e50)).toBe(">999T");
    // The ZILLA/WETH pool's base reserve — the value that exposed this.
    expect(formatTokenBalance(6.19e29)).toBe(">999T");
  });

  it("never emits an exponent", () => {
    for (const [name, fn] of compact) {
      for (const v of [1e15, 1e21, 6.19e29, 3.79e50, -3.79e50, Number.MAX_VALUE]) {
        expect(fn(v), `${name}(${v})`).not.toMatch(/e[+-]/i);
      }
    }
  });
});
