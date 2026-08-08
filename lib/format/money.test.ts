import { describe, expect, it } from "vitest";
import { NUMERIC_CASES, type NumericCaseLabel } from "./cases";
import { COMPACT_CEILING } from "./number";
import {
  formatUsdCents,
  formatUsdCentsFloor,
  formatUsdCompact,
  formatUsdCompactCents,
  formatUsdCompactMicro,
  formatUsdCompactPlain,
  formatUsdLoose,
  formatUsdPrice,
  formatUsdPriceShort,
  formatUsdWhole,
} from "./money";

/**
 * Characterization tests: every expectation is a literal string, so any edit
 * that changes what a screen renders fails here first.
 */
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

characterize("formatUsdCompact", formatUsdCompact, {
  null: "—",
  undefined: "—",
  zero: "—",
  negThousands: "-$1.2K",
  negSubCent: "-$0.0050",
  subTenThousandth: "$0.000050",
  tenThousandth: "$0.0001",
  halfCent: "$0.0050",
  cent: "$0.0100",
  half: "$0.5000",
  one: "$1.00",
  oneAndAHalf: "$1.50",
  justUnderThousand: "$999.99",
  thousand: "$1.0K",
  thousands: "$1.2K",
  million: "$1.00M",
  millionAndAHalf: "$1.50M",
  billion: "$1.00B",
  billions: "$1.23B",
  infinity: "—",
  negInfinity: "—",
  nan: "—",
  numericString: "$1.2K",
  emptyString: "—",
  garbageString: "—",
});

characterize("formatUsdCompactCents", formatUsdCompactCents, {
  null: "—",
  undefined: "—",
  zero: "—",
  negThousands: "-$1.2K",
  negSubCent: "-<$0.01",
  subTenThousandth: "<$0.01",
  tenThousandth: "<$0.01",
  halfCent: "<$0.01",
  cent: "$0.01",
  half: "$0.50",
  one: "$1.00",
  oneAndAHalf: "$1.50",
  justUnderThousand: "$999.99",
  thousand: "$1.0K",
  thousands: "$1.2K",
  million: "$1.00M",
  millionAndAHalf: "$1.50M",
  billion: "$1.00B",
  billions: "$1.23B",
  infinity: "—",
  negInfinity: "—",
  nan: "—",
  numericString: "$1.2K",
  emptyString: "—",
  garbageString: "—",
});

// LatestTradeWidget renders nothing rather than an em dash for a missing value.
characterize(
  "formatUsdCompactCents with empty override",
  (v) => formatUsdCompactCents(v, { empty: "" }),
  {
    null: "",
    undefined: "",
    zero: "",
    negThousands: "-$1.2K",
    negSubCent: "-<$0.01",
    subTenThousandth: "<$0.01",
    tenThousandth: "<$0.01",
    halfCent: "<$0.01",
    cent: "$0.01",
    half: "$0.50",
    one: "$1.00",
    oneAndAHalf: "$1.50",
    justUnderThousand: "$999.99",
    thousand: "$1.0K",
    thousands: "$1.2K",
    million: "$1.00M",
    millionAndAHalf: "$1.50M",
    billion: "$1.00B",
    billions: "$1.23B",
    infinity: "",
    negInfinity: "",
    nan: "",
    numericString: "$1.2K",
    emptyString: "",
    garbageString: "",
  }
);

characterize("formatUsdCompactMicro", formatUsdCompactMicro, {
  null: "—",
  undefined: "—",
  zero: "—",
  negThousands: "-$1.2K",
  negSubCent: "-$0.005000",
  subTenThousandth: "$0.000050",
  tenThousandth: "$0.000100",
  halfCent: "$0.005000",
  cent: "$0.01",
  half: "$0.50",
  one: "$1.00",
  oneAndAHalf: "$1.50",
  justUnderThousand: "$999.99",
  thousand: "$1.0K",
  thousands: "$1.2K",
  million: "$1.00M",
  millionAndAHalf: "$1.50M",
  billion: "$1.00B",
  billions: "$1.23B",
  infinity: "—",
  negInfinity: "—",
  nan: "—",
  numericString: "$1.2K",
  emptyString: "—",
  garbageString: "—",
});

characterize("formatUsdCompactPlain", formatUsdCompactPlain, {
  null: "—",
  undefined: "—",
  zero: "$0.00",
  negThousands: "-$1.2K",
  negSubCent: "-$0.01",
  subTenThousandth: "$0.00",
  tenThousandth: "$0.00",
  halfCent: "$0.01",
  cent: "$0.01",
  half: "$0.50",
  one: "$1.00",
  oneAndAHalf: "$1.50",
  justUnderThousand: "$999.99",
  thousand: "$1.0K",
  thousands: "$1.2K",
  million: "$1.00M",
  millionAndAHalf: "$1.50M",
  billion: "$1.00B",
  billions: "$1.23B",
  infinity: "—",
  negInfinity: "—",
  nan: "—",
  numericString: "$1.2K",
  emptyString: "—",
  garbageString: "—",
});

characterize("formatUsdPrice", formatUsdPrice, {
  null: "—",
  undefined: "—",
  zero: "—",
  negThousands: "—",
  negSubCent: "—",
  subTenThousandth: "$0.00005000",
  tenThousandth: "$0.000100",
  halfCent: "$0.005000",
  cent: "$0.0100",
  half: "$0.5000",
  one: "$1.00",
  oneAndAHalf: "$1.50",
  justUnderThousand: "$999.99",
  // >= $1000 pins two decimals — the masthead price is live and must not
  // change width between ticks (Aurora: "tnum + fixed decimals, zero reflow").
  thousand: "$1,000.00",
  thousands: "$1,234.57",
  million: "$1,000,000.00",
  millionAndAHalf: "$1,500,000.00",
  billion: "$1,000,000,000.00",
  billions: "$1,230,000,000.00",
  infinity: "—",
  negInfinity: "—",
  nan: "—",
  numericString: "$1,234.57",
  emptyString: "—",
  garbageString: "—",
});

characterize("formatUsdPriceShort", formatUsdPriceShort, {
  null: "—",
  undefined: "—",
  zero: "—",
  negThousands: "—",
  negSubCent: "—",
  subTenThousandth: "$0.00005000",
  tenThousandth: "$0.0001",
  halfCent: "$0.0050",
  cent: "$0.0100",
  half: "$0.5000",
  one: "$1.00",
  oneAndAHalf: "$1.50",
  justUnderThousand: "$999.99",
  thousand: "$1000",
  thousands: "$1235",
  million: "$1000000",
  millionAndAHalf: "$1500000",
  billion: "$1000000000",
  billions: "$1230000000",
  infinity: "—",
  negInfinity: "—",
  nan: "—",
  numericString: "$1235",
  emptyString: "—",
  garbageString: "—",
});

characterize("formatUsdWhole", formatUsdWhole, {
  null: "—",
  undefined: "—",
  zero: "$0",
  negThousands: "$-1,235",
  negSubCent: "$-0",
  subTenThousandth: "$0",
  tenThousandth: "$0",
  halfCent: "$0",
  cent: "$0",
  half: "$1",
  one: "$1",
  oneAndAHalf: "$2",
  justUnderThousand: "$1,000",
  thousand: "$1,000",
  thousands: "$1,235",
  million: "$1,000,000",
  millionAndAHalf: "$1,500,000",
  billion: "$1,000,000,000",
  billions: "$1,230,000,000",
  infinity: "—",
  negInfinity: "—",
  nan: "—",
  numericString: "$1,235",
  emptyString: "—",
  garbageString: "—",
});

characterize("formatUsdLoose", formatUsdLoose, {
  null: "—",
  undefined: "—",
  zero: "$0",
  negThousands: "$-1,234.57",
  negSubCent: "$-0.01",
  subTenThousandth: "$0",
  tenThousandth: "$0",
  halfCent: "$0.01",
  cent: "$0.01",
  half: "$0.5",
  one: "$1",
  oneAndAHalf: "$1.5",
  justUnderThousand: "$999.99",
  thousand: "$1,000",
  thousands: "$1,234.57",
  million: "$1,000,000",
  millionAndAHalf: "$1,500,000",
  billion: "$1,000,000,000",
  billions: "$1,230,000,000",
  infinity: "—",
  negInfinity: "—",
  nan: "—",
  numericString: "$1,234.57",
  emptyString: "—",
  garbageString: "—",
});

characterize("formatUsdCents", formatUsdCents, {
  null: "—",
  undefined: "—",
  zero: "$0.00",
  negThousands: "$-1,234.57",
  negSubCent: "$-0.01",
  subTenThousandth: "$0.00",
  tenThousandth: "$0.00",
  halfCent: "$0.01",
  cent: "$0.01",
  half: "$0.50",
  one: "$1.00",
  oneAndAHalf: "$1.50",
  justUnderThousand: "$999.99",
  thousand: "$1,000.00",
  thousands: "$1,234.57",
  million: "$1,000,000.00",
  millionAndAHalf: "$1,500,000.00",
  billion: "$1,000,000,000.00",
  billions: "$1,230,000,000.00",
  infinity: "—",
  negInfinity: "—",
  nan: "—",
  numericString: "$1,234.57",
  emptyString: "—",
  garbageString: "—",
});

characterize("formatUsdCentsFloor", formatUsdCentsFloor, {
  null: "—",
  undefined: "—",
  zero: "$0.00",
  negThousands: "—",
  negSubCent: "—",
  subTenThousandth: "<$0.01",
  tenThousandth: "<$0.01",
  halfCent: "<$0.01",
  cent: "$0.01",
  half: "$0.50",
  one: "$1.00",
  oneAndAHalf: "$1.50",
  justUnderThousand: "$999.99",
  thousand: "$1,000.00",
  thousands: "$1,234.57",
  million: "$1,000,000.00",
  millionAndAHalf: "$1,500,000.00",
  billion: "$1,000,000,000.00",
  billions: "$1,230,000,000.00",
  infinity: "—",
  negInfinity: "—",
  nan: "—",
  numericString: "$1,234.57",
  emptyString: "—",
  garbageString: "—",
});

/**
 * Magnitude guard. `toFixed` switches to exponential notation at 1e21, so a
 * value of ~1e50 rendered as the literal string "$3.79e+41B" — real screener
 * output for ETHZILLA, whose `totalSupply` is 6.9e76 at 0 decimals. No compact
 * formatter may emit an exponent, at any magnitude.
 */
describe("compact USD at extreme magnitude", () => {
  const compact = [
    ["formatUsdCompact", formatUsdCompact],
    ["formatUsdCompactCents", formatUsdCompactCents],
    ["formatUsdCompactMicro", formatUsdCompactMicro],
    ["formatUsdCompactPlain", formatUsdCompactPlain],
  ] as const;

  it("compacts trillions", () => {
    expect(formatUsdCompact(1.5e12)).toBe("$1.50T");
    expect(formatUsdCompact(9.9999e14)).toBe("$999.99T");
    expect(formatUsdCompact(-1.5e12)).toBe("-$1.50T");
  });

  it("clamps at the ceiling rather than compacting", () => {
    expect(formatUsdCompact(COMPACT_CEILING)).toBe(">$999T");
    // ETHZILLA's FDV as the backend actually reported it.
    expect(formatUsdCompact(3.7934247385377504e50)).toBe(">$999T");
    expect(formatUsdCompact(-3.79e50)).toBe("<-$999T");
  });

  it("never emits an exponent", () => {
    for (const [name, fn] of compact) {
      for (const v of [1e15, 1e21, 3.79e50, -3.79e50, Number.MAX_VALUE]) {
        expect(fn(v), `${name}(${v})`).not.toMatch(/e[+-]/i);
      }
    }
  });
});

describe("locale is pinned", () => {
  it("groups thousands the same way regardless of the host locale", () => {
    // The variants that passed `undefined` here rendered "1.234,57" for a
    // de-DE viewer. Grouping must not depend on the environment.
    expect(formatUsdCents(1234.5678)).toBe("$1,234.57");
    expect(formatUsdPrice(1e6)).toBe("$1,000,000.00");
  });
});
