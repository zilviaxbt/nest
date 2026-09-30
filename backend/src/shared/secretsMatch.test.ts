import { describe, expect, it } from "vitest";

import { secretsMatch } from "./secretsMatch";

describe("secretsMatch", () => {
  it("accepts an identical secret", () => {
    expect(secretsMatch("correct-horse-battery", "correct-horse-battery")).toBe(true);
  });

  it("rejects a secret that differs in one byte at the same length", () => {
    expect(secretsMatch("correct-horse-batterx", "correct-horse-battery")).toBe(false);
  });

  it("rejects a prefix, a suffix and an empty guess without throwing", () => {
    // timingSafeEqual throws on unequal buffer lengths; the length check in
    // front of it must turn every such case into a plain false.
    expect(secretsMatch("correct", "correct-horse-battery")).toBe(false);
    expect(secretsMatch("correct-horse-battery-and-more", "correct-horse-battery")).toBe(false);
    expect(secretsMatch("", "correct-horse-battery")).toBe(false);
  });

  it("compares bytes, not code points, so multi-byte characters cannot alias", () => {
    // "é" is two UTF-8 bytes; a two-ASCII-char guess of the same code-point
    // length has the same buffer length and must still be rejected.
    expect(secretsMatch("ab", "é")).toBe(false);
    expect(secretsMatch("é", "é")).toBe(true);
  });
});
