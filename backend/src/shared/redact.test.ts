import { describe, expect, it } from "vitest";

import { REDACTED, redactUrlSecret, urlRedactor } from "./redact";

const KEY = "test-key-0000-not-real";
const URL_WITH_KEY = `https://rpc.example.test/${KEY}`;

describe("urlRedactor", () => {
  const scrub = urlRedactor(URL_WITH_KEY);

  it("replaces the whole URL with host/[redacted], keeping the host", () => {
    expect(scrub(`request to ${URL_WITH_KEY} failed`)).toBe(`request to rpc.example.test/${REDACTED} failed`);
  });

  it("replaces the URL without its scheme the same way", () => {
    expect(scrub(`POST rpc.example.test/${KEY} -> 403`)).toBe(`POST rpc.example.test/${REDACTED} -> 403`);
  });

  it("redacts the bare path and the key segment on their own", () => {
    expect(scrub(`path /${KEY} rejected; key ${KEY} unknown`)).toBe(
      `path ${REDACTED} rejected; key ${REDACTED} unknown`,
    );
  });

  it("catches slash-escaped JSON at one and two levels of escaping", () => {
    const once = URL_WITH_KEY.replace(/\//g, "\\/");
    const twice = URL_WITH_KEY.replace(/\//g, "\\\\/");
    for (const spelled of [once, twice]) {
      const out = scrub(`{"error":"bad key ${spelled}"}`);
      expect(out).toContain("rpc.example.test");
      expect(out).not.toContain(KEY);
    }
  });

  it("catches the percent-encoded URL in upper- or lower-case hex", () => {
    const upper = encodeURIComponent(URL_WITH_KEY);
    const lower = upper.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
    for (const spelled of [upper, lower]) {
      const out = scrub(`redirect=${spelled}`);
      expect(out).toBe(`redirect=rpc.example.test/${REDACTED}`);
    }
  });

  it("catches a key whose characters change under percent-encoding, in both spellings", () => {
    const key = "test+key~0000 not real";
    const url = `https://rpc.example.test/v2/${encodeURIComponent(key)}`;
    const s = urlRedactor(url);
    const encoded = encodeURIComponent(key);
    const lowerHex = encoded.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
    expect(encoded).not.toBe(key);
    for (const spelled of [key, encoded, lowerHex]) {
      expect(s(`saw ${spelled}`)).toBe(`saw ${REDACTED}`);
    }
  });

  it("redacts query values and userinfo, never short words", () => {
    const s = urlRedactor("https://ops:p4ssw0rd-not-real@rpc.example.test/rpc?apikey=test-key-0000-not-real&v=1");
    const out = s("apikey test-key-0000-not-real for ops p4ssw0rd-not-real on rpc v 1");
    expect(out).toBe(`apikey ${REDACTED} for ops ${REDACTED} on rpc v 1`);
  });

  it("redacts the Basic credential userinfo travels as, decoded or raw, in every escaping", () => {
    const password = "p4ss/w0rd+not real";
    const s = urlRedactor(`https://ops:${encodeURIComponent(password)}@rpc.example.test/`);
    const decoded = Buffer.from(`ops:${password}`, "utf8").toString("base64");
    const raw = Buffer.from(`ops:${encodeURIComponent(password)}`, "utf8").toString("base64");
    expect(decoded).not.toBe(raw);
    for (const b64 of [decoded, raw]) {
      for (const spelled of [b64, b64.replace(/\//g, "\\/"), encodeURIComponent(b64)]) {
        expect(s(`Authorization: Basic ${spelled}\r\n`)).toBe(`Authorization: Basic ${REDACTED}\r\n`);
      }
    }
  });

  it("redacts the Basic credential of a username-only key", () => {
    const s = urlRedactor(`https://${KEY}@rpc.example.test/`);
    const b64 = Buffer.from(`${KEY}:`, "utf8").toString("base64");
    expect(s(`"_header": "Authorization: Basic ${b64}"`)).toBe(`"_header": "Authorization: Basic ${REDACTED}"`);
  });

  it("leaves a URL with nothing secret-bearing verbatim", () => {
    const s = urlRedactor("http://10.0.0.1:8547");
    expect(s("connect ECONNREFUSED http://10.0.0.1:8547")).toBe("connect ECONNREFUSED http://10.0.0.1:8547");
  });

  it("treats an unparseable endpoint, and each long fragment of it, as secret", () => {
    const s = urlRedactor(`rpc.example.test/${KEY}`);
    expect(s(`bad endpoint rpc.example.test/${KEY}`)).toBe(`bad endpoint ${REDACTED}`);
    expect(s(`key ${KEY}`)).toBe(`key ${REDACTED}`);
  });

  it("is what redactUrlSecret applies", () => {
    expect(redactUrlSecret(`GET ${URL_WITH_KEY}`, URL_WITH_KEY)).toBe(scrub(`GET ${URL_WITH_KEY}`));
  });
});
