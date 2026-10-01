import { describe, expect, it } from "vitest";

import { clampUtf16, readJsonBody, redactAll, redactUrlSecret, secondsToMs } from "./common";

/**
 * `String.prototype.isWellFormed` (ES2024) by hand: no lone surrogate anywhere.
 * The package's ES2022 lib does not type the built-in, so the check is spelled
 * out with charCodeAt rather than widening the lib for a test.
 */
function isWellFormedUtf16(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    if (unit >= 0xdc00 && unit <= 0xdfff) return false; // low half with no high half before it
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(i + 1); // NaN past the end
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i += 1;
    }
  }
  return true;
}

describe("clampUtf16", () => {
  it("returns text within the cap untouched and cuts over-long text to the cap with the ellipsis", () => {
    expect(clampUtf16("abc", 10)).toBe("abc");
    expect(clampUtf16("abcdef", 6)).toBe("abcdef");
    expect(clampUtf16("abcdefg", 6)).toBe("abcde…");
    expect(clampUtf16("abcdefg", 6, "...")).toBe("abc...");
    expect(clampUtf16("abcdefg", 6, "")).toBe("abcdef");
    expect(clampUtf16("short 😀", 20)).toBe("short 😀");
  });

  it("never splits a surrogate pair: a cut inside an emoji backs off one unit", () => {
    // "😀" is 😀, two UTF-16 units. slice() used to cut between them,
    // leaving a lone high surrogate before the ellipsis that JSON.stringify
    // emits as "\ud83d" and Discord/Telegram answer with a 400.
    const straddling = clampUtf16(`${"a".repeat(5)}😀zzz`, 7);
    expect(straddling).toBe(`${"a".repeat(5)}…`);
    expect(straddling.length).toBeLessThanOrEqual(7);
    expect(isWellFormedUtf16(straddling)).toBe(true);
    expect(JSON.stringify(straddling)).not.toContain("\\ud83d");
    // A pair that fits whole in front of the ellipsis is kept whole.
    expect(clampUtf16(`${"a".repeat(4)}😀zzz`, 7)).toBe(`${"a".repeat(4)}😀…`);
    expect(clampUtf16("😀😀😀", 3)).toBe("😀…");
    expect(clampUtf16("😀😀😀", 4)).toBe("😀…");
  });

  it("stays well-formed at every cut point of mixed text and never exceeds the cap", () => {
    const text = "ab😀c🔔😀d";
    expect(isWellFormedUtf16(text)).toBe(true);
    for (let cap = 0; cap <= text.length + 1; cap += 1) {
      const out = clampUtf16(text, cap);
      expect(out.length).toBeLessThanOrEqual(cap);
      expect(isWellFormedUtf16(out)).toBe(true);
      if (cap >= text.length) expect(out).toBe(text);
      else if (cap > 0) expect(out.endsWith("…")).toBe(true);
    }
    // The hand-rolled check itself sees what the platforms see.
    expect(isWellFormedUtf16("a\ud83d…")).toBe(false);
    expect(isWellFormedUtf16("\ude00a")).toBe(false);
  });

  it("cuts bare when the cap cannot hold the ellipsis, so the cap is never exceeded", () => {
    expect(clampUtf16("abc", 0)).toBe("");
    expect(clampUtf16("abcdef", 2, "...")).toBe("ab");
    expect(clampUtf16("😀x", 1)).toBe("…");
  });
});

describe("secondsToMs", () => {
  it("converts platform seconds (float or string) to whole ms, rounding up", () => {
    expect(secondsToMs(1.234)).toBe(1234);
    expect(secondsToMs(0.0001)).toBe(1);
    expect(secondsToMs("2.5")).toBe(2500);
    expect(secondsToMs(0)).toBe(0);
  });

  it("refuses anything that is not a finite non-negative number", () => {
    expect(secondsToMs(-1)).toBeUndefined();
    expect(secondsToMs(NaN)).toBeUndefined();
    expect(secondsToMs("soon")).toBeUndefined();
    expect(secondsToMs(undefined)).toBeUndefined();
    expect(secondsToMs(null)).toBeUndefined();
    expect(secondsToMs({})).toBeUndefined();
  });
});

describe("redactAll", () => {
  it("replaces every occurrence of every secret, ignoring short or missing ones", () => {
    expect(redactAll("a secret-one b secret-one c", ["secret-one"])).toBe("a [redacted] b [redacted] c");
    expect(redactAll("abc def", ["abc", undefined, ""])).toBe("abc def");
  });
});

describe("redactUrlSecret", () => {
  it("replaces the whole URL with host/[redacted] and scrubs the bare path", () => {
    const url = "https://hooks.slack.com/services/T0AAAAAAA/B0BBBBBBB/xyz-secret-token";
    const out = redactUrlSecret(`request to ${url} failed; path /services/T0AAAAAAA/B0BBBBBBB/xyz-secret-token seen`, url);
    expect(out).toBe("request to hooks.slack.com/[redacted] failed; path [redacted] seen");
  });

  it("scrubs individual path and query segments of 8+ chars, longest first", () => {
    const url = "https://ntfy.example.test/topic/long-secret-topic-name?token=tk_0123456789";
    const out = redactUrlSecret("saw long-secret-topic-name and tk_0123456789 and topic alone", url);
    expect(out).toBe("saw [redacted] and [redacted] and topic alone");
  });

  it("falls back to treating a non-URL string as the secret itself", () => {
    expect(redactUrlSecret("got not-a-url-at-all here", "not-a-url-at-all")).toBe("got [redacted] here");
  });
});

describe("readJsonBody", () => {
  it("parses JSON objects and arrays, and yields undefined for anything else", async () => {
    expect(await readJsonBody(new Response('{"a":1}'))).toEqual({ a: 1 });
    expect(await readJsonBody(new Response("[1]"))).toEqual([1]);
    expect(await readJsonBody(new Response("<html>nope</html>", { status: 502 }))).toBeUndefined();
    expect(await readJsonBody(new Response("{broken", { status: 500 }))).toBeUndefined();
    expect(await readJsonBody(new Response(null, { status: 204 }))).toBeUndefined();
  });
});
