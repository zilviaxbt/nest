import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

  it("reads the leftmost x-forwarded-for entry while no hop count is configured", () => {
    trusted.TRUST_PROXY_HEADERS = "x-forwarded-for";
    expect(getClientIp(request({ "x-forwarded-for": "1.1.1.1" }))).toBe("1.1.1.1");
    expect(getClientIp(request({ "x-forwarded-for": "1.1.1.1, 2.2.2.2" }))).toBe("1.1.1.1");
  });

  it("counts a configured hop chain strictly and ignores a shorter one", () => {
    trusted.TRUST_PROXY_HEADERS = "x-forwarded-for";
    trusted.TRUSTED_PROXY_HOPS = 2;
    expect(getClientIp(request({ "x-forwarded-for": "1.1.1.1" }))).toBe("unknown");
    expect(getClientIp(request({ "x-forwarded-for": "9.9.9.9, 2.2.2.2, 3.3.3.3" }))).toBe("2.2.2.2");
  });

  it("keeps the historical order of the all mode", () => {
    trusted.TRUST_PROXY_HEADERS = "all";
    expect(getClientIp(request({ "cf-connecting-ip": "1.1.1.1", "x-real-ip": "2.2.2.2", "x-forwarded-for": "3.3.3.3" }))).toBe("1.1.1.1");
    expect(getClientIp(request({ "x-real-ip": "2.2.2.2", "x-forwarded-for": "3.3.3.3" }))).toBe("2.2.2.2");
    expect(getClientIp(request({ "x-forwarded-for": "3.3.3.3, 4.4.4.4" }))).toBe("3.3.3.3");
    expect(getClientIp(request({}))).toBe("unknown");
    // A malformed header falls through to the next one instead of naming a bucket.
    expect(getClientIp(request({ "cf-connecting-ip": "spoofed", "x-real-ip": "2.2.2.2" }))).toBe("2.2.2.2");
  });

  it("validates trusted header values and accepts IPv6", () => {
    trusted.TRUST_PROXY_HEADERS = "cloudflare";
    expect(getClientIp(request({ "cf-connecting-ip": "not-an-ip" }))).toBe("unknown");
    expect(getClientIp(request({ "cf-connecting-ip": "2001:4860:4860::8888" }))).toBe("2001:4860:4860::8888");
    trusted.TRUST_PROXY_HEADERS = "x-forwarded-for";
    expect(getClientIp(request({ "x-forwarded-for": "not-an-ip, 2.2.2.2" }))).toBe("unknown");
    trusted.TRUSTED_PROXY_HOPS = 1;
    expect(getClientIp(request({ "x-forwarded-for": "spoof, invalid" }))).toBe("unknown");
  });
});

describe("unset TRUST_PROXY_HEADERS", () => {
  const WARNED = "__nestClientIpUnsetTrustWarned__";

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    Reflect.deleteProperty(globalThis, WARNED);
  });

  async function loadModule(nodeEnv: string, trust: string): Promise<void> {
    vi.stubEnv("NODE_ENV", nodeEnv);
    vi.stubEnv("TRUST_PROXY_HEADERS", trust);
    vi.resetModules();
    await import("./client-ip");
  }

  it("still defaults to all, so a deployment that never set it keeps per-visitor buckets", async () => {
    vi.stubEnv("TRUST_PROXY_HEADERS", "");
    vi.resetModules();
    const { env } = await vi.importActual<typeof import("@/lib/env")>("@/lib/env");
    expect(env.TRUST_PROXY_HEADERS).toBe("all");
  });

  it("logs one error per process in production while it is unset", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await loadModule("production", "");
    await loadModule("production", "  ");
    expect(logged).toHaveBeenCalledTimes(1);
    expect(logged.mock.calls[0]?.[0]).toMatch(/TRUST_PROXY_HEADERS is unset/);
  });

  it("stays quiet when it is set, and outside production", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await loadModule("production", "cloudflare");
    await loadModule("test", "");
    expect(logged).not.toHaveBeenCalled();
  });
});
