/**
 * Shared characterization inputs for the lib/format tests.
 *
 * These are the values that actually distinguished the hand-rolled formatter
 * variants from each other: the null/zero/negative sentinels, every tier
 * boundary (0.0001, 0.01, 1, 1000, 1e6, 1e9), the values that sit just under a
 * boundary and round across it (999.99), the non-finite inputs the variants fed
 * straight into `toFixed`, and the numeric strings that arrive from the API.
 *
 * Every formatter test declares a `Record<NumericCaseLabel, string>`, so adding a
 * case here makes each test fail to compile until its expected output is stated.
 * That is the point: no rendering can change silently.
 */

const NUMERIC = [
  { label: "null", value: null },
  { label: "undefined", value: undefined },
  { label: "zero", value: 0 },
  { label: "negThousands", value: -1234.5678 },
  { label: "negSubCent", value: -0.005 },
  { label: "subTenThousandth", value: 0.00005 },
  { label: "tenThousandth", value: 0.0001 },
  { label: "halfCent", value: 0.005 },
  { label: "cent", value: 0.01 },
  { label: "half", value: 0.5 },
  { label: "one", value: 1 },
  { label: "oneAndAHalf", value: 1.5 },
  { label: "justUnderThousand", value: 999.99 },
  { label: "thousand", value: 1000 },
  { label: "thousands", value: 1234.5678 },
  { label: "million", value: 1e6 },
  { label: "millionAndAHalf", value: 1.5e6 },
  { label: "billion", value: 1e9 },
  { label: "billions", value: 1.23e9 },
  { label: "infinity", value: Infinity },
  { label: "negInfinity", value: -Infinity },
  { label: "nan", value: NaN },
  { label: "numericString", value: "1234.5678" },
  { label: "emptyString", value: "" },
  { label: "garbageString", value: "abc" },
] as const;

export const NUMERIC_CASES: readonly {
  readonly label: NumericCaseLabel;
  readonly value: string | number | null | undefined;
}[] = NUMERIC;

export type NumericCaseLabel = (typeof NUMERIC)[number]["label"];

/** Fixed clock for the relative-time tests. 2026-07-29T12:00:00Z. */
export const NOW_MS = Date.UTC(2026, 6, 29, 12, 0, 0);

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * Relative-time inputs, expressed as an age in ms before `NOW_MS` (or a literal
 * for the unparseable ones). Boundaries are the ones the variants disagreed on:
 * the future guard, the 60s/60m/24h roll-overs, and the 30-day month tier.
 */
const TIMES = [
  { label: "null", age: null },
  { label: "undefined", age: undefined },
  { label: "emptyString", age: "" },
  { label: "garbage", age: "not a date" },
  { label: "future", age: -5_000 },
  { label: "instant", age: 0 },
  { label: "thirtySeconds", age: 30_000 },
  { label: "fiftyNineSeconds", age: 59_000 },
  { label: "oneMinute", age: MINUTE },
  { label: "ninetySeconds", age: 90_000 },
  { label: "fiftyNineMinutes", age: 59 * MINUTE },
  { label: "oneHour", age: HOUR },
  { label: "justUnderADay", age: 23 * HOUR + 59 * MINUTE },
  { label: "oneDay", age: DAY },
  { label: "twentyNineDays", age: 29 * DAY },
  { label: "thirtyDays", age: 30 * DAY },
  { label: "fortyFiveDays", age: 45 * DAY },
  { label: "fourHundredDays", age: 400 * DAY },
] as const;

export type TimeCaseLabel = (typeof TIMES)[number]["label"];

/** Each case as the ISO string a component would actually receive. */
export const TIME_CASES: readonly {
  readonly label: TimeCaseLabel;
  readonly value: string | null | undefined;
}[] = TIMES.map((c) => ({
  label: c.label,
  value: typeof c.age === "number" ? new Date(NOW_MS - c.age).toISOString() : c.age,
}));
