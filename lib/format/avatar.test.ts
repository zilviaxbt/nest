import { describe, expect, it } from "vitest";
import { tokenAvatarHue, tokenAvatarLetter } from "./avatar";

const SYMBOLS: readonly (string | null | undefined)[] = [
  null,
  undefined,
  "",
  "$",
  "$$",
  "G",
  "GALA",
  "$NEST",
  "moon",
  "1INCH",
  "Token/Unit/MOON/eth:0",
];

describe("tokenAvatarLetter", () => {
  const expected: Record<string, string> = {
    null: "?",
    undefined: "?",
    "": "?",
    $: "?",
    $$: "?",
    G: "G",
    GALA: "G",
    $NEST: "N",
    moon: "M",
    "1INCH": "1",
    "Token/Unit/MOON/eth:0": "T",
  };

  for (const s of SYMBOLS) {
    it(`${String(s)} → ${expected[String(s)]}`, () => {
      expect(tokenAvatarLetter(s)).toBe(expected[String(s)]);
    });
  }
});

describe("tokenAvatarHue", () => {
  const expected: Record<string, number> = {
    null: 0,
    undefined: 0,
    "": 0,
    $: 0,
    $$: 0,
    G: 127,
    GALA: 127,
    $NEST: 246,
    moon: 53,
    "1INCH": 113,
    "Token/Unit/MOON/eth:0": 348,
  };

  for (const s of SYMBOLS) {
    it(`${String(s)} → ${expected[String(s)]}`, () => {
      expect(tokenAvatarHue(s)).toBe(expected[String(s)]);
    });
  }

  it("never returns NaN, which rendered an invalid hsl() and no background", () => {
    // TrendingBanner:23 keyed off charCodeAt(1): NaN for any 1-char symbol.
    for (const s of SYMBOLS) {
      expect(Number.isFinite(tokenAvatarHue(s))).toBe(true);
    }
  });

  it("agrees with the letter, so a symbol and its $-prefixed form match", () => {
    expect(tokenAvatarHue("$NEST")).toBe(tokenAvatarHue("NEST"));
    expect(tokenAvatarLetter("$NEST")).toBe(tokenAvatarLetter("NEST"));
  });
});
