import { beforeEach, describe, expect, it, vi } from "vitest";

import type { IChainClient, ILogger, IMetaRepository, IRepositories } from "../interfaces";

const http = vi.hoisted(() => ({ fetchPublicBytes: vi.fn(), reportPublicHttpFailures: vi.fn() }));
vi.mock("../utils/publicHttp", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/publicHttp")>()),
  fetchPublicBytes: http.fetchPublicBytes,
  reportPublicHttpFailures: http.reportPublicHttpFailures,
}));
vi.mock("../indexer/dexLivePriority", () => ({ waitWhileDexLiveLagHigh: async () => true }));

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
/** A fetcher refusal, raised at `target` after `redirects` hops. */
const refused = (reason: PublicHttpFailure, redirects = 0, target = "https://elsewhere.example/x") =>
  Object.assign(new PublicHttpError(reason, `refused: ${reason}`), { redirects, target });

beforeEach(() => {
  http.fetchPublicBytes.mockReset();
  http.reportPublicHttpFailures.mockReset();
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
    ["redirect", 3, `https://ipfs.io/ipfs/${CID}?hop=3`],
    ["redirect", 0, `https://ipfs.io/ipfs/${CID}`],
    ["destination", 1, "http://10.0.0.1/x"],
    ["url", 1, "ftp://elsewhere.example/x"],
    ["port", 2, "https://elsewhere.example:8443/x"],
  ] as const)(
    "makes a refused redirect chain (%s after %i redirects, at %s) definitive, still asking the other gateways",
    async (reason, redirects, target) => {
      http.fetchPublicBytes.mockRejectedValueOnce(refused(reason, redirects, target)).mockResolvedValue(answer(503));
      expect(await resolveOne(CID)).toEqual({ url: null, definitive: true });
      expect(http.fetchPublicBytes).toHaveBeenCalledTimes(3);
    },
  );

  it.each([
    ["destination", `https://${CID}.ipfs.dweb.link/`],
    ["destination", `https://dweb.link/ipfs/${CID}/`],
    ["port", `https://${CID}.ipfs.dweb.link:8443/`],
  ] as const)(
    "never turns a %s refusal at %s, a hop that stayed on dweb.link, into a verdict",
    async (reason, target) => {
      // dweb.link sends path requests on to <cid>.ipfs.dweb.link. Only its
      // operator answers for those names, so a private answer for one (a
      // filtering resolver, say) is about this box, never about the CID.
      http.fetchPublicBytes
        .mockResolvedValueOnce(answer(429))
        .mockResolvedValueOnce(answer(503))
        .mockRejectedValueOnce(refused(reason, 1, target));
      expect(await resolveOne(CID)).toEqual({ url: null, definitive: false });
      expect(http.fetchPublicBytes.mock.calls[2][0]).toBe(`https://dweb.link/ipfs/${CID}`);
    },
  );

  it("never turns a refusal after a redirect into a verdict when it names no URL", async () => {
    http.fetchPublicBytes
      .mockResolvedValueOnce(answer(429))
      .mockResolvedValueOnce(answer(503))
      .mockRejectedValueOnce(Object.assign(new PublicHttpError("destination", "refused"), { redirects: 1 }));
    expect(await resolveOne(CID)).toEqual({ url: null, definitive: false });
  });

  it.each(["https://x.ipfs.dweb.link.evil.example/", "https://notdweb.link/"])(
    "still counts a hop from dweb.link onto the lookalike %s as the CID's own redirect",
    async (target) => {
      http.fetchPublicBytes
        .mockResolvedValueOnce(answer(429))
        .mockResolvedValueOnce(answer(503))
        .mockRejectedValueOnce(refused("destination", 1, target));
      expect(await resolveOne(CID)).toEqual({ url: null, definitive: true });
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

describe("LaunchImageJob pass", () => {
  it("never asks the node for a launch whose creation tx hash is unknown", async () => {
    const jobLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const launch = { token: "0xAbC0000000000000000000000000000000000002", txHash: "", ts: 0 };
    const repos = {
      launches: { listImageScanQueue: async () => [launch], markImageScanned: vi.fn() },
      tokens: { updateLogo: vi.fn() },
    } as unknown as IRepositories;
    const getTransactionInput = vi.fn(async () => null);
    const client = { getTransactionInput } as unknown as IChainClient;
    const job = new LaunchImageJob(repos, client, { child: () => jobLogger } as unknown as ILogger, {} as IMetaRepository);
    await (job as unknown as { tick(): Promise<void> }).tick();
    // An empty hash earns only an invalid-argument error from every endpoint,
    // and the RPC breaker would count it against the node and retry it on the
    // fallback. Not stamped either: a replay can still fill the hash in.
    expect(getTransactionInput).not.toHaveBeenCalled();
    expect(repos.launches.markImageScanned).not.toHaveBeenCalled();
  });


  it("reports fetch failures on a pass that stored and stamped nothing", async () => {
    const jobLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const launch = { token: "0xAbC0000000000000000000000000000000000001", txHash: "0x01", ts: 0 };
    const repos = {
      launches: { listImageScanQueue: async () => [launch], markImageScanned: vi.fn() },
      tokens: { updateLogo: vi.fn() },
    } as unknown as IRepositories;
    // The launch tx is not found yet: transient, nothing stored or stamped.
    const client = { getTransactionInput: async () => null } as unknown as IChainClient;
    const job = new LaunchImageJob(repos, client, { child: () => jobLogger } as unknown as ILogger, {} as IMetaRepository);
    await (job as unknown as { tick(): Promise<void> }).tick();
    expect(repos.launches.markImageScanned).not.toHaveBeenCalled();
    expect(http.reportPublicHttpFailures).toHaveBeenCalledWith(jobLogger);
  });
});
