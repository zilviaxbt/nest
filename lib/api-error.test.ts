import { describe, expect, it } from "vitest";
import { apiError } from "@/lib/api-error";

describe("apiError", () => {
  it("never leaks internal 5xx messages", async () => {
    const res = apiError(new Error("ECONNREFUSED 127.0.0.1:5432"), 500);
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: string; correlationId: string };
    expect(body.error).toBe("Server error");
    expect(body.correlationId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
  });

  it("returns controlled 4xx messages", async () => {
    const res = apiError(new Error("Invalid room id"), 400);
    const body = (await res.json()) as { error: string };
    expect(res.status).toBe(400);
    expect(body.error).toBe("Invalid room id");
  });

  it("sanitizes suspicious 4xx messages", async () => {
    const res = apiError(new Error("connect ECONNREFUSED postgres"), 400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("Bad request");
  });
});
