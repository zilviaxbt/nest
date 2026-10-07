import { describe, expect, it } from "vitest";

import { findBlockedContent, sanitizeChatBody } from "./content-filter";

const blocked = (s: string) => findBlockedContent(sanitizeChatBody(s)) !== null;

describe("sanitizeChatBody", () => {
  it("strips zero-width characters so they cannot split a URL", () => {
    const zw = "goo​gle​.com";
    expect(sanitizeChatBody(zw)).toBe("google.com");
  });

  it("strips bidi override characters", () => {
    expect(sanitizeChatBody("abc‮def")).toBe("abcdef");
  });

  it("strips C0 controls but keeps newline and tab", () => {
    expect(sanitizeChatBody("a\u0000b\nc\td")).toBe("a b\nc\td".replace(" ", ""));
  });

  it("returns empty for an all-invisible message", () => {
    expect(sanitizeChatBody("​‌﻿")).toBe("");
  });
});

describe("findBlockedContent — links are blocked", () => {
  it.each([
    "check https://evil.io/x",
    "http://scam.com",
    "www.scam.net",
    "WWW.SCAM.NET",
    "ipfs://Qm123",
    "hxxps bit ly",
    "bit(dot)ly",
    "visit pump dot fun",
    "nestapp.trade",
    "t.me/scamgroup",
    "discord.gg/abc",
    "xn--pple-43d.com",
    "SCAM.COM",
    "login.evil.com",
    "deep.login.evil.com/path",
    "app.uniswap.org",
    "a.b.c.io",
    "login .evil .com",
    "evil。com",
    "evil．com",
    "evil｡com",
    "spaced . com",
    "goo​gle.com",
    "https : / / evil.io",
  ])("blocks %j", (msg) => {
    expect(blocked(msg)).toBe(true);
  });

  it("reports subdomain hosts under their own reason", () => {
    expect(findBlockedContent("login.evil.com")).toEqual({ reason: "multi-label" });
    expect(findBlockedContent("evil.com")).toEqual({ reason: "bare-domain" });
  });
});

describe("findBlockedContent — ordinary chat passes", () => {
  it.each([
    "gm everyone",
    "e.g. this token",
    "node.js is fine",
    "up 1.5x today",
    "wen moon",
    "price is 0.005",
    "u.s. inflation data",
    "a.b.c",
    "web3 stuff",
    "this pumps... hard",
    "ok.",
    "v2.1.1 released",
    // Abbreviations followed by a word that happens to be a TLD: each block
    // costs a spam strike, so these must never read as subdomains.
    "e.g. so cool",
    "i.e. it works",
    "e.g. in the morning",
    "u.s. to moon",
    "a.m. to p.m.",
    "node.js rocks",
    "version 1.2.3 is out",
  ])("allows %j", (msg) => {
    expect(blocked(msg)).toBe(false);
  });
});
