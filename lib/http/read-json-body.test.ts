import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";

import { readJsonBody } from "@/lib/http/read-json-body";

function post(body: string): NextRequest {
  return new NextRequest("http://localhost/api/test", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
}

describe("readJsonBody", () => {
  it("parses a small body", async () => {
    const result = await readJsonBody<{ name: string }>(post(JSON.stringify({ name: "nest" })));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.data.name).toBe("nest");
  });

  it("caps on real bytes, not UTF-16 length", async () => {
    // 40 astral chars = 160 bytes, but a text.length check would see 80.
    const payload = JSON.stringify({ name: "𝟘".repeat(40) });
    expect(payload.length).toBeLessThan(120);
    const result = await readJsonBody(post(payload), 120);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.response.status).toBe(413);
  });

  it("rejects malformed JSON with 400", async () => {
    const result = await readJsonBody(post("{not json"));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.response.status).toBe(400);
  });
});
