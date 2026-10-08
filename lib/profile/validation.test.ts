import { describe, expect, it } from "vitest";

import {
  PROFILE_BIO_MAX_LENGTH,
  PROFILE_DISPLAY_NAME_MAX_LENGTH,
  profileValidationMessage,
  validateProfileBio,
  validateProfileDisplayName,
  type ProfileValidationError,
} from "@/lib/profile/validation";

type NameCase = {
  label: string;
  input: string;
  expected: { ok: true; value: string } | { ok: false; error: ProfileValidationError };
};

describe("validateProfileDisplayName", () => {
  it("rejects compatibility and common confusable staff names while allowing international names", () => {
    for (const name of ["аdmin", "ａｄｍｉｎ", "ádmin", "ѕupport", "οfficial", "𝒂𝒅𝒎𝒊𝒏"]) {
      expect(validateProfileDisplayName(name), name).toMatchObject({ ok: false, error: "reserved" });
    }
    expect(validateProfileDisplayName("日本語の名前").ok).toBe(true);
    expect(validateProfileDisplayName("🌙🦉").ok).toBe(true);
  });

  it.each([
    ["Greek alpha with tonos", "άdmin"],
    ["Greek alpha with tonos inside", "officiάl"],
    ["Cyrillic ie with grave", "dѐv"],
    ["dotless i", "admın"],
    ["Latin small capitals", "ᴀᴅᴍɪɴ"],
    ["Cherokee capitals", "ᎪᎠMIN"],
    ["Cherokee small letters", "ꭺꭰꮇꭵɴ"],
    ["Greek capital nu", "ADMIΝ"],
    ["Greek capital mu", "ΜOD"],
    ["Lisu letters", "ꓮꓓꓟꓲꓠ"],
    ["Coptic capital ni and Armenian oh", "Ⲛest Suppօrt"],
    ["Armenian capital oh", "Օfficial"],
    ["Armenian seh", "sսpport"],
    ["Armenian ra", "Owռer"],
    ["Latin iota", "Admɩn"],
    ["Cyrillic ghe", "Owneг"],
    ["Coptic capitals only", "ⲂⲞⲦ"],
    ["Cyrillic capitals only", "ВОТ"],
    ["Greek capitals only", "ΒΟΤ"],
    ["Cyrillic capitals and a Hangul filler", "ВОТ\u3164"],
  ])("rejects a staff name spelled with %s", (_label, name) => {
    expect(validateProfileDisplayName(name)).toMatchObject({ ok: false, error: "reserved" });
  });

  it.each([
    "Москва", "Нестор", "Команда", "Νέστωρ", "Αθηνά", "ΑΘΗΝΑ", "ΝΙΚΟΣ",
    "محمد", "हिन्दी", "한국어", "Müller", "José Martí",
    // Genuine words a few of whose letters happen to fold onto "bot".
    "Новотный", "Иван Новотный", "Вотинцев", "Животът е хубав", "Βότσης", "Βοτανικός", "ΒΟΤΑΝΙΚΟΣ",
  ])("allows the international name %s", (name) => {
    expect(validateProfileDisplayName(name)).toEqual({ ok: true, value: name });
  });

  const cases: NameCase[] = [
    { label: "simple name", input: "Moon Walker", expected: { ok: true, value: "Moon Walker" } },
    { label: "trims edges", input: "  Zed  ", expected: { ok: true, value: "Zed" } },
    {
      label: "collapses inner whitespace",
      input: "a \t  b",
      expected: { ok: true, value: "a b" },
    },
    {
      label: "newlines become spaces",
      input: "Line\nBreak",
      expected: { ok: true, value: "Line Break" },
    },
    { label: "emoji are fine", input: "🚀🌙", expected: { ok: true, value: "🚀🌙" } },
    {
      label: "ZWJ emoji sequences survive",
      input: "👨‍👩‍👧 Fam",
      expected: { ok: true, value: "👨‍👩‍👧 Fam" },
    },
    {
      label: "strips embedded NUL",
      input: "Bad\u0000Guy",
      expected: { ok: true, value: "BadGuy" },
    },
    {
      label: "strips zero-width space padding",
      input: "A​​​B",
      expected: { ok: true, value: "AB" },
    },
    {
      label: "strips RTL override",
      input: "abc‮def",
      expected: { ok: true, value: "abcdef" },
    },
    {
      label: "strips bidi isolates and BOM",
      input: "⁦ok⁩﻿ name",
      expected: { ok: true, value: "ok name" },
    },
    { label: "empty", input: "", expected: { ok: false, error: "empty" } },
    { label: "whitespace only", input: "   \n\t ", expected: { ok: false, error: "empty" } },
    {
      label: "zero-width only",
      input: "​​​",
      expected: { ok: false, error: "empty" },
    },
    {
      label: "joiner-only names are invisible, not valid",
      input: "‍‍‍",
      expected: { ok: false, error: "empty" },
    },
    { label: "one visible char", input: "X", expected: { ok: false, error: "too_short" } },
    {
      label: "one char padded with joiners still too short",
      input: "X‍‌",
      expected: { ok: false, error: "too_short" },
    },
    {
      label: "over max length",
      input: "y".repeat(PROFILE_DISPLAY_NAME_MAX_LENGTH + 1),
      expected: { ok: false, error: "too_long" },
    },
    {
      label: "at max length",
      input: "y".repeat(PROFILE_DISPLAY_NAME_MAX_LENGTH),
      expected: { ok: true, value: "y".repeat(PROFILE_DISPLAY_NAME_MAX_LENGTH) },
    },
    { label: "reserved: nest", input: "Nest Official", expected: { ok: false, error: "reserved" } },
    { label: "reserved: compact match", input: "N e s t", expected: { ok: false, error: "reserved" } },
    { label: "reserved: dev inside word", input: "TheDevGuy", expected: { ok: false, error: "reserved" } },
    { label: "reserved: support", input: "Suppor T", expected: { ok: false, error: "reserved" } },
  ];

  it.each(cases)("$label", ({ input, expected }) => {
    const result = validateProfileDisplayName(input);
    if (expected.ok) {
      expect(result).toEqual({ ok: true, value: expected.value });
    } else {
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toBe(expected.error);
    }
  });

  it("reserved failures name the word and produce a human message", () => {
    const result = validateProfileDisplayName("nest fan");
    expect(result).toMatchObject({ ok: false, error: "reserved", reservedWord: "nest" });
    if (!result.ok) {
      expect(profileValidationMessage("displayName", result)).toMatch(/nest/);
    }
  });
});

type BioCase = NameCase;

describe("validateProfileBio", () => {
  const cases: BioCase[] = [
    { label: "empty bio is fine", input: "", expected: { ok: true, value: "" } },
    { label: "plain text", input: "gm. I chart.", expected: { ok: true, value: "gm. I chart." } },
    {
      label: "newlines preserved",
      input: "line one\nline two",
      expected: { ok: true, value: "line one\nline two" },
    },
    {
      label: "CRLF normalized to LF",
      input: "a\r\nb\rc",
      expected: { ok: true, value: "a\nb\nc" },
    },
    {
      label: "exactly max newlines",
      input: "a\nb\nc\nd\ne",
      expected: { ok: true, value: "a\nb\nc\nd\ne" },
    },
    {
      label: "too many newlines",
      input: "a\nb\nc\nd\ne\nf",
      expected: { ok: false, error: "too_many_lines" },
    },
    {
      label: "at max length",
      input: "z".repeat(PROFILE_BIO_MAX_LENGTH),
      expected: { ok: true, value: "z".repeat(PROFILE_BIO_MAX_LENGTH) },
    },
    {
      label: "over max length",
      input: "z".repeat(PROFILE_BIO_MAX_LENGTH + 1),
      expected: { ok: false, error: "too_long" },
    },
    {
      label: "strips control chars",
      input: "ding\u0007dong\u001B[31m",
      expected: { ok: true, value: "dingdong[31m" },
    },
    {
      label: "strips bidi overrides",
      input: "see ‮moc.tsen‬",
      // ‬ (PDF) is inside the ‪-‮ strip range too.
      expected: { ok: true, value: "see moc.tsen" },
    },
    {
      label: "emoji and ZWJ sequences survive",
      input: "shipping 🚀 with the 👨‍👩‍👧 fam",
      expected: { ok: true, value: "shipping 🚀 with the 👨‍👩‍👧 fam" },
    },
    {
      label: "trims outer whitespace and newlines",
      input: "\n\n  hello  \n\n",
      expected: { ok: true, value: "hello" },
    },
  ];

  it.each(cases)("$label", ({ input, expected }) => {
    const result = validateProfileBio(input);
    if (expected.ok) {
      expect(result).toEqual({ ok: true, value: expected.value });
    } else {
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toBe(expected.error);
    }
  });

  it("reserved words are allowed in bios (only names impersonate)", () => {
    expect(validateProfileBio("I am a dev and I love the Nest team")).toEqual({
      ok: true,
      value: "I am a dev and I love the Nest team",
    });
  });
});
