import { describe, expect, it } from "vitest";
import { readBoundedBody } from "./read-bounded-body";

describe("bounded response bodies", () => {
  it("stops a chunked response at the byte budget and cancels its producer", async () => {
    let cancelled = false;
    let reads = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        reads += 1;
        controller.enqueue(new Uint8Array(4));
      },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 });
    await expect(readBoundedBody(new Response(body), 5)).rejects.toThrow(/download limit/);
    expect(reads).toBe(2);
    expect(cancelled).toBe(true);
  });

  it("checks Content-Length before reading and accepts the exact limit", async () => {
    let cancelled = false;
    const response = new Response(new ReadableStream({ cancel() { cancelled = true; } }), {
      headers: { "content-length": "6" },
    });
    await expect(readBoundedBody(response, 5)).rejects.toThrow(/download limit/);
    expect(cancelled).toBe(true);
    expect(new Uint8Array(await readBoundedBody(new Response("hello"), 5))).toEqual(new TextEncoder().encode("hello"));
  });
});
