import { describe, expect, it } from "vitest";
import { mapHttpStatusToCode, upstreamError } from "./uniswap-errors";

describe("uniswap error mapping", () => {
  it("maps HTTP statuses to normalized codes", () => {
    expect(mapHttpStatusToCode(400)).toBe("VALIDATION_ERROR");
    expect(mapHttpStatusToCode(401)).toBe("PROVIDER_UNAVAILABLE");
    expect(mapHttpStatusToCode(403)).toBe("PROVIDER_UNAVAILABLE");
    expect(mapHttpStatusToCode(404)).toBe("NO_ROUTE");
    expect(mapHttpStatusToCode(429)).toBe("PROVIDER_RATE_LIMITED");
    expect(mapHttpStatusToCode(500)).toBe("PROVIDER_UNAVAILABLE");
    expect(mapHttpStatusToCode(503)).toBe("PROVIDER_UNAVAILABLE");
  });

  it("upgrades 'no quotes available' bodies to NO_ROUTE", () => {
    const err = upstreamError(400, { message: "No quotes available" }, "corr-1");
    expect(err.code).toBe("NO_ROUTE");
    expect(err.retryable).toBe(true);
    expect(err.message).toMatch(/No route available/i);
  });

  it("keeps rate-limit code and a safe message", () => {
    const err = upstreamError(429, { error: "slow down" });
    expect(err.code).toBe("PROVIDER_RATE_LIMITED");
    expect(err.message).toMatch(/rate limiting/i);
    // Never leaks upstream detail into the user message.
    expect(err.message).not.toMatch(/slow down/);
  });

  it("does not throw on a non-object body", () => {
    const err = upstreamError(500, "boom");
    expect(err.code).toBe("PROVIDER_UNAVAILABLE");
  });
});
