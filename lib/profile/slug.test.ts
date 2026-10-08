import { describe, expect, it } from "vitest";

import { profileSlug } from "@/lib/profile/slug";

describe("profileSlug", () => {
  // Derivation table: input display name → uniqueness/vanity slug.
  const table: Array<{ name: string; input: string; expected: string }> = [
    { name: "simple name", input: "Moon Walker", expected: "moon-walker" },
    { name: "already a slug", input: "moon-walker", expected: "moon-walker" },
    { name: "uppercase", input: "MOON WALKER", expected: "moon-walker" },
    { name: "spacing runs collapse", input: "moon   walker", expected: "moon-walker" },
    { name: "spaced hyphen collapses", input: "Moon - Walker", expected: "moon-walker" },
    { name: "hyphen runs collapse", input: "moon--walker", expected: "moon-walker" },
    { name: "edge hyphens trimmed", input: "-Moon Walker-", expected: "moon-walker" },
    { name: "digits survive", input: "42 Wallets", expected: "42-wallets" },
    { name: "punctuation stripped", input: "a.b_c!d", expected: "abcd" },
    // Unicode letters are outside [a-z0-9-]: stripped, remainder keeps shape.
    { name: "accented latin", input: "Émile", expected: "mile" },
    { name: "mixed unicode", input: "Ünïcode Näme", expected: "ncode-nme" },
    // Emoji strip away; leftover separators get trimmed/collapsed.
    { name: "emoji prefix", input: "🌙 Moon", expected: "moon" },
    { name: "emoji infix", input: "Moon 🌙 Walker", expected: "moon-walker" },
    // Format characters (ZWJ) render as nothing → never differentiate slugs.
    { name: "zero-width joiner", input: "Moon‍Walker", expected: "moonwalker" },
    // Names that slug to "": valid display names, no vanity URL.
    { name: "all emoji", input: "🌙🦉", expected: "" },
    { name: "non-latin script", input: "日本語の名前", expected: "" },
    { name: "hyphens only", input: "---", expected: "" },
    { name: "whitespace only", input: "   ", expected: "" },
  ];

  it.each(table)("$name: $input → $expected", ({ input, expected }) => {
    expect(profileSlug(input)).toBe(expected);
  });

  it("collides names differing only by case, spacing, or invisible joiners", () => {
    const canonical = profileSlug("Moon Walker");
    for (const variant of ["moon walker", "MOON   WALKER", " Moon-Walker ", "Moon💫 Walker"]) {
      expect(profileSlug(variant)).toBe(canonical);
    }
    expect(profileSlug("Moon‍Walker")).toBe(profileSlug("MoonWalker"));
  });

  it("does not collide genuinely different names", () => {
    expect(profileSlug("Moon Walker")).not.toBe(profileSlug("Moon Walker 2"));
    expect(profileSlug("moonwalker")).not.toBe(profileSlug("moon walker"));
  });

  it("gives all-fullwidth ASCII names a key and preserves existing nonempty keys", () => {
    expect(profileSlug("Ｍｏｏｎ")).toBe("moon");
    expect(profileSlug("аdmin")).toBe("dmin");
    expect(profileSlug("Mｏon")).toBe("mon");
  });

  it.each([
    ["mathematical bold letters", "𝐌𝐨𝐨𝐧", "moon"],
    ["mathematical monospace letters", "𝙼𝚘𝚘𝚗", "moon"],
    ["double-struck letters", "𝕄𝕠𝕠𝕟", "moon"],
    ["circled letters", "Ⓜⓞⓞⓝ", "moon"],
    ["two words of mathematical bold", "𝐕𝐢𝐭𝐚𝐥𝐢𝐤 𝐁𝐮𝐭𝐞𝐫𝐢𝐧", "vitalik-buterin"],
  ])("keys a name written wholly in %s as the name it reads as", (_label, input, expected) => {
    expect(profileSlug(input)).toBe(expected);
  });
});
