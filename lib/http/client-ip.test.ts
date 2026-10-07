import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const trusted = vi.hoisted(() => ({ TRUST_PROXY_HEADERS: "none", TRUSTED_PROXY_HOPS: undefined as number | undefined }));
vi.mock("@/lib/env", () => ({ env: trusted }));
import { getClientIp } from "./client-ip";

function request(headers: Record<string, string>) {
  return new NextRequest("http://localhost", { headers });
}

beforeEach(() => { trusted.TRUST_PROXY_HEADERS = "none"; trusted.TRUSTED_PROXY_HOPS = undefined; });

describe("trusted client IP", () => {
  it("ignores all caller-selected headers when trust is disabled", () => {
    expect(getClientIp(request({ "cf-connecting-ip": "1.1.1.1", "x-real-ip": "2.2.2.2", "x-forwarded-for": "3.3.3.3" }))).toBe("unknown");
  });

  it("does not trust the leftmost value without a complete configured hop chain", () => {
    trusted.TRUST_PROXY_HEADERS = "x-forwarded-for";
    expect(getClientIp(request({ "x-forwarded-for": "1.1.1.1" }))).toBe("unknown");
    trusted.TRUSTED_PROXY_HOPS = 2;
    expect(getClientIp(request({ "x-forwarded-for": "1.1.1.1" }))).toBe("unknown");
    expect(getClientIp(request({ "x-forwarded-for": "9.9.9.9, 2.2.2.2, 3.3.3.3" }))).toBe("2.2.2.2");
  });

  it("validates trusted header values and accepts IPv6", () => {
    trusted.TRUST_PROXY_HEADERS = "cloudflare";
    expect(getClientIp(request({ "cf-connecting-ip": "not-an-ip" }))).toBe("unknown");
    expect(getClientIp(request({ "cf-connecting-ip": "2001:4860:4860::8888" }))).toBe("2001:4860:4860::8888");
    trusted.TRUST_PROXY_HEADERS = "x-forwarded-for";
    trusted.TRUSTED_PROXY_HOPS = 1;
    expect(getClientIp(request({ "x-forwarded-for": "spoof, invalid" }))).toBe("unknown");
  });
});
