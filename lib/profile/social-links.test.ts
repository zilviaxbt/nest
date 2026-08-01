import { describe, expect, it } from "vitest";

import {
  normalizeTelegramHandle,
  normalizeXHandle,
  telegramUrl,
  xUrl,
} from "@/lib/profile/social-links";

type Case = {
  label: string;
  input: string;
  expected: { ok: true; handle: string } | { ok: false };
};

describe("normalizeXHandle", () => {
  const cases: Case[] = [
    // Accepted shapes → the bare handle, case preserved.
    { label: "bare handle", input: "moonwalker", expected: { ok: true, handle: "moonwalker" } },
    { label: "@handle keeps case", input: "@MoonWalker", expected: { ok: true, handle: "MoonWalker" } },
    { label: "trims whitespace", input: "  @moon_1  ", expected: { ok: true, handle: "moon_1" } },
    { label: "single char", input: "a", expected: { ok: true, handle: "a" } },
    {
      label: "15 chars (X max)",
      input: "a".repeat(15),
      expected: { ok: true, handle: "a".repeat(15) },
    },
    { label: "https x.com URL", input: "https://x.com/moonwalker", expected: { ok: true, handle: "moonwalker" } },
    { label: "http twitter.com URL", input: "http://twitter.com/moonwalker", expected: { ok: true, handle: "moonwalker" } },
    { label: "schemeless URL", input: "x.com/moonwalker", expected: { ok: true, handle: "moonwalker" } },
    { label: "www + query string", input: "www.x.com/moonwalker?s=20&t=abc", expected: { ok: true, handle: "moonwalker" } },
    { label: "mobile.twitter.com", input: "mobile.twitter.com/moonwalker", expected: { ok: true, handle: "moonwalker" } },
    { label: "host is case-insensitive", input: "HTTPS://X.COM/MoonWalker", expected: { ok: true, handle: "MoonWalker" } },
    { label: "@ inside URL path", input: "https://x.com/@moonwalker", expected: { ok: true, handle: "moonwalker" } },
    { label: "deep status URL yields the handle", input: "https://x.com/moonwalker/status/123", expected: { ok: true, handle: "moonwalker" } },
    { label: "trailing slash", input: "https://x.com/moonwalker/", expected: { ok: true, handle: "moonwalker" } },

    // Rejections.
    { label: "empty", input: "", expected: { ok: false } },
    { label: "whitespace only", input: "   ", expected: { ok: false } },
    { label: "bare @", input: "@", expected: { ok: false } },
    { label: "16 chars (over X max)", input: "a".repeat(16), expected: { ok: false } },
    { label: "embedded whitespace", input: "moon walker", expected: { ok: false } },
    { label: "hyphen not allowed", input: "moon-walker", expected: { ok: false } },
    { label: "non-ASCII rejected", input: "héndle", expected: { ok: false } },
    { label: "cyrillic homoglyph rejected", input: "mооnwalker", expected: { ok: false } },
    { label: "javascript: scheme", input: "javascript:alert(1)", expected: { ok: false } },
    { label: "data: scheme", input: "data:text/html,hi", expected: { ok: false } },
    { label: "unknown host", input: "https://evil.com/moonwalker", expected: { ok: false } },
    { label: "known host buried in path", input: "https://evil.com/x.com/moonwalker", expected: { ok: false } },
    { label: "lookalike host suffix", input: "https://x.com.evil.com/moonwalker", expected: { ok: false } },
    { label: "lookalike host prefix", input: "https://notx.com/moonwalker", expected: { ok: false } },
    { label: "telegram URL in the X field", input: "https://t.me/moonwalker", expected: { ok: false } },
    { label: "URL with empty path", input: "https://x.com/", expected: { ok: false } },
    { label: "URL whose handle is invalid", input: "https://x.com/way_too_long_for_x_handles", expected: { ok: false } },
    { label: "whitespace smuggled in URL path", input: "x.com/moon walker", expected: { ok: false } },
  ];

  it.each(cases)("$label", ({ input, expected }) => {
    const result = normalizeXHandle(input);
    if (expected.ok) {
      expect(result).toEqual({ ok: true, handle: expected.handle });
    } else {
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toBeTruthy();
    }
  });
});

describe("normalizeTelegramHandle", () => {
  const cases: Case[] = [
    // Accepted shapes.
    { label: "bare handle", input: "nestchat", expected: { ok: true, handle: "nestchat" } },
    { label: "@handle keeps case", input: "@NestChat", expected: { ok: true, handle: "NestChat" } },
    { label: "5 chars (min)", input: "abcde", expected: { ok: true, handle: "abcde" } },
    {
      label: "32 chars (max)",
      input: `a${"b".repeat(31)}`,
      expected: { ok: true, handle: `a${"b".repeat(31)}` },
    },
    { label: "underscores after first letter", input: "nest_chat_1", expected: { ok: true, handle: "nest_chat_1" } },
    { label: "https t.me URL", input: "https://t.me/nestchat", expected: { ok: true, handle: "nestchat" } },
    { label: "schemeless t.me URL", input: "t.me/nestchat", expected: { ok: true, handle: "nestchat" } },
    { label: "telegram.me URL", input: "telegram.me/nestchat", expected: { ok: true, handle: "nestchat" } },
    { label: "URL with query", input: "https://t.me/nestchat?start=ref", expected: { ok: true, handle: "nestchat" } },
    { label: "@ inside URL path", input: "t.me/@nestchat", expected: { ok: true, handle: "nestchat" } },

    // Rejections.
    { label: "empty", input: "", expected: { ok: false } },
    { label: "4 chars (under min)", input: "abcd", expected: { ok: false } },
    { label: "33 chars (over max)", input: `a${"b".repeat(32)}`, expected: { ok: false } },
    { label: "starts with a digit", input: "1nestchat", expected: { ok: false } },
    { label: "starts with underscore", input: "_nestchat", expected: { ok: false } },
    { label: "embedded whitespace", input: "nest chat", expected: { ok: false } },
    { label: "non-ASCII rejected", input: "nestchät", expected: { ok: false } },
    { label: "cyrillic homoglyph rejected", input: "nеstchat", expected: { ok: false } },
    { label: "javascript: scheme", input: "javascript:alert(1)", expected: { ok: false } },
    { label: "unknown host", input: "https://evil.com/nestchat", expected: { ok: false } },
    { label: "known host buried in path", input: "https://evil.com/t.me/nestchat", expected: { ok: false } },
    { label: "lookalike host suffix", input: "https://t.me.evil.com/nestchat", expected: { ok: false } },
    { label: "x.com URL in the Telegram field", input: "https://x.com/nestchat", expected: { ok: false } },
    { label: "URL with empty path", input: "https://t.me/", expected: { ok: false } },
    { label: "URL whose handle starts with a digit", input: "t.me/1nestchat", expected: { ok: false } },
  ];

  it.each(cases)("$label", ({ input, expected }) => {
    const result = normalizeTelegramHandle(input);
    if (expected.ok) {
      expect(result).toEqual({ ok: true, handle: expected.handle });
    } else {
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toBeTruthy();
    }
  });
});

describe("URL constructors", () => {
  it("builds X links from the handle alone", () => {
    expect(xUrl("MoonWalker")).toBe("https://x.com/MoonWalker");
  });

  it("builds Telegram links from the handle alone", () => {
    expect(telegramUrl("nest_chat")).toBe("https://t.me/nest_chat");
  });

  it("percent-encodes anything that is not a plain handle (defense in depth)", () => {
    expect(xUrl("a/b?c")).toBe("https://x.com/a%2Fb%3Fc");
    expect(telegramUrl("../up")).toBe("https://t.me/..%2Fup");
  });
});
