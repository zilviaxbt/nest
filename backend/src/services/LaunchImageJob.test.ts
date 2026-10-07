import { beforeEach, describe, expect, it, vi } from "vitest";

import type { IChainClient, ILogger, IMetaRepository, IRepositories } from "../interfaces";

const http = vi.hoisted(() => ({ fetchPublicBytes: vi.fn() }));
vi.mock("../utils/publicHttp", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/publicHttp")>()),
  fetchPublicBytes: http.fetchPublicBytes,
}));

import { PublicHttpError, type PublicHttpFailure, type PublicHttpOptions } from "../utils/publicHttp";
import { LaunchImageJob } from "./LaunchImageJob";

/**
 * resolveOne's verdicts decide whether a launch is ever looked at again: a
 * definitive miss on a week-old launch stamps it scanned for good, so only
 * answers about the CID itself may be definitive, never this box's moment.
 */

const noop = () => {};
const logger = {
  child: () => ({ info: noop, warn: noop, error: noop, debug: noop }),
} as unknown as ILogger;

const CID = "bafkreifyjim5p5ojyekkvrdhsab5uagx6epq4fxkui75m7srhucdrakxe4";
const IMAGE_CID = "bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy";

type Verdict = { url: string | null; definitive: boolean };
function resolveOne(cidPath: string): Promise<Verdict> {
  const job = new LaunchImageJob({} as IRepositories, {} as IChainClient, logger, {} as IMetaRepository);
  return (job as unknown as { resolveOne(cidPath: string): Promise<Verdict> }).resolveOne(cidPath);
}

const answer = (status: number, headers: Record<string, string> = {}, body = "") => ({
  status,
  headers,
  body: Buffer.from(body, "utf8"),
});
const refused = (reason: PublicHttpFailure, redirects = 0) =>
  Object.assign(new PublicHttpError(reason, `refused: ${reason}`), { redirects });

beforeEach(() => {
  http.fetchPublicBytes.mockReset();
});

describe("LaunchImageJob.resolveOne", () => {
  it("takes an image answer from its headers without downloading the body", async () => {
    http.fetchPublicBytes.mockResolvedValueOnce(answer(200, { "content-type": "image/png" }));
    expect(await resolveOne(CID)).toEqual({ url: `https://ipfs.io/ipfs/${CID}`, definitive: true });
    const options = http.fetchPublicBytes.mock.calls[0][1] as PublicHttpOptions;
    expect(options).toMatchObject({ maxBytes: 64 * 1024, timeoutMs: 12_000 });
    expect(options.readBody?.(200, { "content-type": "image/png" })).toBe(false);
    expect(options.readBody?.(200, { "content-type": "application/octet-stream" })).toBe(false);
    expect(options.readBody?.(200, { "content-type": "application/json; charset=utf-8" })).toBe(true);
    expect(options.readBody?.(200, { "content-type": "text/plain" })).toBe(true);
  });

  it("reads the image out of BOM-prefixed metadata", async () => {
    http.fetchPublicBytes.mockResolvedValueOnce(answer(
      200,
      { "content-type": "application/json" },
      `\uFEFF${JSON.stringify({ image: `ipfs://${IMAGE_CID}` })}`,
    ));
    expect(await resolveOne(CID)).toEqual({ url: `https://ipfs.io/ipfs/${IMAGE_CID}`, definitive: true });
  });

  it("makes oversized metadata a final verdict without asking the other gateways", async () => {
    http.fetchPublicBytes.mockRejectedValueOnce(refused("limit"));
    expect(await resolveOne(CID)).toEqual({ url: null, definitive: true });
    expect(http.fetchPublicBytes).toHaveBeenCalledTimes(1);
  });

  it("calls a 4xx from every gateway definitive", async () => {
    http.fetchPublicBytes.mockResolvedValue(answer(404));
    expect(await resolveOne(CID)).toEqual({ url: null, definitive: true });
    expect(http.fetchPublicBytes).toHaveBeenCalledTimes(3);
  });

  it.each([500, 503, 429])("keeps a %i from every gateway transient", async (status) => {
    http.fetchPublicBytes.mockResolvedValue(answer(status));
    expect(await resolveOne(CID)).toEqual({ url: null, definitive: false });
    expect(http.fetchPublicBytes).toHaveBeenCalledTimes(3);
  });

  it.each(["timeout", "busy", "network", "encoding"] as const)(
    "keeps a %s failure transient and tries every gateway",
    async (reason) => {
      http.fetchPublicBytes.mockRejectedValue(refused(reason));
      expect(await resolveOne(CID)).toEqual({ url: null, definitive: false });
      expect(http.fetchPublicBytes).toHaveBeenCalledTimes(3);
    },
  );

  it("keeps an error that is not the fetcher's own transient", async () => {
    http.fetchPublicBytes.mockRejectedValue(new Error("socket hang up"));
    expect(await resolveOne(CID)).toEqual({ url: null, definitive: false });
  });

  it.each([
    ["redirect", 3],
    ["redirect", 0],
    ["destination", 1],
    ["url", 1],
    ["port", 2],
  ] as const)(
    "makes a refused redirect chain (%s after %i redirects) definitive, still asking the other gateways",
    async (reason, redirects) => {
      http.fetchPublicBytes.mockRejectedValueOnce(refused(reason, redirects)).mockResolvedValue(answer(503));
      expect(await resolveOne(CID)).toEqual({ url: null, definitive: true });
      expect(http.fetchPublicBytes).toHaveBeenCalledTimes(3);
    },
  );

  it("still takes the image from the next gateway after one redirected somewhere refused", async () => {
    http.fetchPublicBytes
      .mockRejectedValueOnce(refused("destination", 1))
      .mockResolvedValueOnce(answer(200, { "content-type": "image/webp" }));
    expect(await resolveOne(CID)).toEqual({
      url: `https://gateway.pinata.cloud/ipfs/${CID}`,
      definitive: true,
    });
  });

  it("never turns a non-public DNS answer for a gateway host itself into a verdict", async () => {
    // e.g. a filtering resolver that sinkholes ipfs.io to 0.0.0.0
    http.fetchPublicBytes.mockRejectedValue(refused("destination", 0));
    expect(await resolveOne(CID)).toEqual({ url: null, definitive: false });
    expect(http.fetchPublicBytes).toHaveBeenCalledTimes(3);
  });
});
