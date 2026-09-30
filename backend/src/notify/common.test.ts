import { describe, expect, it } from "vitest";

import { readJsonBody, redactAll, redactUrlSecret, secondsToMs } from "./common";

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
