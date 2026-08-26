import { afterEach, describe, expect, it, vi } from "vitest";

import type { ILogger } from "../interfaces";
import { OpenSeaImageService } from "./OpenSeaImageService";

const logger: ILogger = {
  level: "error",
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => logger,
};

function mockFetch(status: number, body: unknown): ReturnType<typeof vi.fn> {
  const fn = vi.fn(async () => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  }));
  vi.stubGlobal("fetch", fn);
  return fn;
}

afterEach(() => vi.unstubAllGlobals());

describe("OpenSeaImageService", () => {
  it("stays disabled without an API key and never fetches", async () => {
    const fetch = mockFetch(200, {});
    const svc = new OpenSeaImageService(null, "robinhood", logger);
    expect(svc.enabled).toBe(false);
    expect(await svc.fetchImage("0xc", "1")).toEqual({ url: null, definitive: false });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("returns the sanitized image_url on a 200, preferring image_url", async () => {
    mockFetch(200, { nft: { image_url: "https://i.seadn.io/x/1.png", display_image_url: "https://i.seadn.io/x/2.png" } });
    const svc = new OpenSeaImageService("key", "robinhood", logger);
    expect(await svc.fetchImage("0xc", "1")).toEqual({
      url: "https://i.seadn.io/x/1.png",
      definitive: true,
    });
  });

  it("a hostile image_url is rejected, falling to display_image_url", async () => {
    mockFetch(200, { nft: { image_url: "javascript:alert(1)", display_image_url: "https://i.seadn.io/x/2.png" } });
    const svc = new OpenSeaImageService("key", "robinhood", logger);
    expect((await svc.fetchImage("0xc", "1")).url).toBe("https://i.seadn.io/x/2.png");
  });

  it("404 is a definitive miss", async () => {
    mockFetch(404, { errors: ["not found"] });
    const svc = new OpenSeaImageService("key", "robinhood", logger);
    expect(await svc.fetchImage("0xc", "1")).toEqual({ url: null, definitive: true });
  });

  it("401 self-disables for the process lifetime instead of hot-looping", async () => {
    const fetch = mockFetch(401, { errors: ["bad key"] });
    const svc = new OpenSeaImageService("key", "robinhood", logger);
    expect(await svc.fetchImage("0xc", "1")).toEqual({ url: null, definitive: false });
    expect(svc.enabled).toBe(false);
    await svc.fetchImage("0xc", "2");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("5xx is transient — not definitive, not disabling", async () => {
    mockFetch(503, {});
    const svc = new OpenSeaImageService("key", "robinhood", logger);
    expect(await svc.fetchImage("0xc", "1")).toEqual({ url: null, definitive: false });
    expect(svc.enabled).toBe(true);
  });
});
