import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { bioPreview, claimedAgoLabel } from "@/lib/profile/directory-display";

const NOW = new Date("2026-08-01T12:00:00Z").getTime();

describe("claimedAgoLabel", () => {
  beforeEach(() => {
    // timeAgo reads Date.now() internally — pin it (app time idiom reused as-is).
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    { name: "seconds ago is 'just now'", offsetMs: 3_000, expected: "Claimed just now" },
    { name: "sub-minute", offsetMs: 42_000, expected: "Claimed 42s ago" },
    { name: "minutes", offsetMs: 5 * 60_000, expected: "Claimed 5m ago" },
    { name: "hours", offsetMs: 3 * 3_600_000, expected: "Claimed 3h ago" },
    { name: "days", offsetMs: 2 * 86_400_000, expected: "Claimed 2d ago" },
    // Client clock behind the server: clamp to "just now", never negative.
    { name: "future timestamp clamps", offsetMs: -60_000, expected: "Claimed just now" },
  ])("$name", ({ offsetMs, expected }) => {
    expect(claimedAgoLabel(NOW - offsetMs)).toBe(expected);
  });

  it.each([
    { name: "zero", input: 0 },
    { name: "null", input: null },
    { name: "undefined", input: undefined },
    { name: "NaN", input: Number.NaN },
    { name: "negative", input: -5 },
  ])("unusable timestamp ($name) → null so cards omit the line", ({ input }) => {
    expect(claimedAgoLabel(input)).toBeNull();
  });
});

describe("bioPreview", () => {
  it.each([
    { name: "single line passes through", input: "gm to the Nest", expected: "gm to the Nest" },
    { name: "first line of a multi-line bio", input: "Builder.\nDegen.\nDad.", expected: "Builder." },
    { name: "skips leading blank lines", input: "\n\n  \nActual bio line", expected: "Actual bio line" },
    { name: "trims surrounding whitespace", input: "   padded   \nrest", expected: "padded" },
    { name: "empty string", input: "", expected: "" },
    { name: "whitespace only", input: "  \n \n ", expected: "" },
    { name: "null", input: null, expected: "" },
    { name: "undefined", input: undefined, expected: "" },
  ])("$name", ({ input, expected }) => {
    expect(bioPreview(input)).toBe(expected);
  });
});
