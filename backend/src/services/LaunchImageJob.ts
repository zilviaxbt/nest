import type { IChainClient, ILifecycle, ILogger, IMetaRepository, IRepositories } from "../interfaces";
import { waitWhileDexLiveLagHigh } from "../indexer/dexLivePriority";
import { extractIpfsCandidates, ipfsGatewayUrl, pickImageFromMetadata } from "./launchImage";
import { stripBom } from "../nft/nftImage";
import { fetchPublicBytes, PublicHttpError, reportPublicHttpFailures } from "../utils/publicHttp";
import { BackgroundWork } from "../lifecycle/BackgroundWork";

/**
 * Launch images from the launch tx itself (see launchImage.ts for the
 * chain-verified per-pad shapes). Walks logoless launches newest-first,
 * pulls each launch tx's calldata over localhost RPC, extracts the IPFS
 * source, resolves it through public gateways, and stores the image URL via
 * tokens.updateLogo — the same field the UI already hotlinks.
 *
 * Verdict discipline:
 *  - calldata is immutable, so "no candidates" stamps launches.image_scan_ts
 *    PERMANENTLY (the row leaves the queue forever);
 *  - gateway 404s stamp only once the launch is a week old (fresh pins may
 *    still be propagating);
 *  - metadata over the size cap, and a gateway redirect chain the fetcher
 *    refuses, are definitive like a 404 (see refusalVerdict);
 *  - transient failures (timeouts, 5xx, RPC null) never stamp — an in-memory
 *    backoff map keeps them from hot-looping, and a restart merely re-asks.
 *
 * Runs on the indexer role (node VM): tx lookups are localhost, gateway
 * fetches are the only real cost. Gated by the DEX live-lag gate like every
 * background job that touches RPC + DB — the live tail always wins.
 */
const TICK_MS = 45_000;
const KICK_MS = 20_000;
const BATCH = 20;
/** Queue overshoot so the in-memory backoff can filter without starving a tick. */
const QUEUE_FETCH = 120;
// cloudflare-ipfs.com was SUNSET (probed dead from the node VM, 2026-08-27:
// connection refused) — every fallback attempt ate a 12s timeout and turned
// definitive verdicts transient. Pinata and dweb.link both answer from here.
const GATEWAYS = [
  "https://ipfs.io/ipfs/",
  "https://gateway.pinata.cloud/ipfs/",
  "https://dweb.link/ipfs/",
] as const;
const FETCH_TIMEOUT_MS = 12_000;
const METADATA_JSON_MAX_BYTES = 64 * 1024;
/** Candidates tried per launch — real pads embed one, garbled blobs zero. */
const MAX_CANDIDATES = 3;
const TRANSIENT_RETRY_SEC = 3_600;
const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const ATTEMPT_CAP = 20_000;
/** A 404 on a launch older than this is a permanent verdict. */
const NOT_FOUND_FINAL_AGE_SEC = 7 * 86_400;
const GATE_SLEEP_MS = 15_000;

/**
 * What a fetcher refusal says about a CID, in resolveOne's terms:
 *  - "final": the metadata is over the size cap. Content is addressed by
 *    hash, so every gateway would serve the same bytes; no other is asked.
 *  - "gateway": that gateway's redirect chain was refused (too long, or
 *    leading off the gateway's own domain to a non-public address, an odd
 *    port or a scheme we never fetch). Definitive like a 4xx from it, but
 *    the other gateways may still serve the CID directly, so they are asked.
 *  - "transient": timeouts, busy, network failures and compressed bodies,
 *    and also an address, port or scheme refusal on the gateway's own
 *    domain: its host itself, or a hop that stayed on it (dweb.link sends
 *    path requests on to <cid>.ipfs.dweb.link). The gateways are fixed
 *    public services and only their operators answer for those names, so a
 *    non-public answer there means this box's resolver is misbehaving, and
 *    our own environment must never become a permanent stamp.
 */
function refusalVerdict(error: unknown, gateway: string): "final" | "gateway" | "transient" {
  if (!(error instanceof PublicHttpError)) return "transient";
  switch (error.reason) {
    case "limit":
      return "final";
    case "redirect":
      return "gateway";
    case "destination":
    case "url":
    case "port":
      return error.redirects > 0 && leftGatewayDomain(error.target, gateway) ? "gateway" : "transient";
    default:
      return "transient";
  }
}

/** True only for a refused URL known to be off the gateway's host and its subdomains. */
function leftGatewayDomain(target: string | undefined, gateway: string): boolean {
  if (target === undefined) return false;
  const domain = new URL(gateway).hostname;
  try {
    const host = new URL(target).hostname;
    return host !== domain && !host.endsWith(`.${domain}`);
  } catch {
    return false;
  }
}

export class LaunchImageJob implements ILifecycle {
  private readonly logger: ILogger;
  private timer: ReturnType<typeof setInterval> | null = null;
  private kick: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private stopped = false;
  /** The tick in flight, for stop() to wait on. */
  private readonly background = new BackgroundWork();
  /** token(lower) → last transient attempt (sec). Session-local by design. */
  private readonly attempted = new Map<string, number>();

  constructor(
    private readonly repos: IRepositories,
    private readonly client: IChainClient,
    logger: ILogger,
    private readonly meta: IMetaRepository,
  ) {
    this.logger = logger.child("launch-images");
  }

  public async start(): Promise<void> {
    if (typeof this.client.getTransactionInput !== "function") {
      this.logger.warn("chain client lacks getTransactionInput — job disabled");
      return;
    }
    this.background.reset();
    this.kick = setTimeout(() => this.background.run(() => this.tick()), KICK_MS);
    this.kick.unref?.();
    this.timer = setInterval(() => this.background.run(() => this.tick()), TICK_MS);
    this.timer.unref?.();
    this.logger.info("started", { batch: BATCH, tickMs: TICK_MS });
  }

  /** Resolves once the tick in flight has finished the launch it is on. */
  public async stop(): Promise<void> {
    this.stopped = true;
    if (this.kick) clearTimeout(this.kick);
    this.kick = null;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.background.settle();
  }

  private async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const ok = await waitWhileDexLiveLagHigh(
        () => !this.stopped,
        this.client,
        this.meta,
        this.logger,
        GATE_SLEEP_MS,
        "Launch images",
        (ms) => this.background.sleep(ms),
      );
      if (!ok) return;

      const nowSec = Math.floor(Date.now() / 1000);
      const queue = await this.repos.launches.listImageScanQueue(QUEUE_FETCH);
      const batch = queue
        .filter((l) => {
          const last = this.attempted.get(l.token.toLowerCase());
          return last === undefined || nowSec - last > TRANSIENT_RETRY_SEC;
        })
        .slice(0, BATCH);
      if (batch.length === 0) return;

      let stored = 0;
      let stamped = 0;
      for (const launch of batch) {
        if (this.stopped) break;
        const key = launch.token.toLowerCase();
        // A launch synthesized before its creation log was seen has no tx
        // hash yet. The queue skips those rows; this guards any other source.
        if (!TX_HASH_RE.test(launch.txHash)) {
          this.noteTransient(key, nowSec);
          continue;
        }
        try {
          const input = await this.client.getTransactionInput!(launch.txHash);
          if (input === null) {
            this.noteTransient(key, nowSec);
            continue;
          }
          const candidates = extractIpfsCandidates(input).slice(0, MAX_CANDIDATES);
          if (candidates.length === 0) {
            // Calldata is immutable: nothing there today means nothing ever.
            await this.repos.launches.markImageScanned(launch.token, nowSec);
            stamped += 1;
            continue;
          }

          const resolved = await this.resolveCandidates(candidates);
          if (resolved.url) {
            await this.repos.tokens.updateLogo(key, resolved.url);
            await this.repos.launches.markImageScanned(launch.token, nowSec);
            stored += 1;
          } else if (resolved.definitive && nowSec - launch.ts > NOT_FOUND_FINAL_AGE_SEC) {
            await this.repos.launches.markImageScanned(launch.token, nowSec);
            stamped += 1;
          } else {
            // Fresh 404 (pin propagating) or transient trouble — retry later.
            this.noteTransient(key, nowSec);
          }
        } catch (err) {
          this.noteTransient(key, nowSec);
          this.logger.debug("Launch image resolve failed", {
            token: key,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      if (stored > 0 || stamped > 0) {
        this.logger.debug("Launch images pass", { stored, stamped, tried: batch.length });
      }
    } catch (err) {
      this.background.logFailure(this.logger, "warn", "Launch image tick failed; next tick retries", {
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.running = false;
      reportPublicHttpFailures(this.logger);
    }
  }

  private noteTransient(tokenLower: string, nowSec: number): void {
    this.attempted.set(tokenLower, nowSec);
    if (this.attempted.size > ATTEMPT_CAP) {
      for (const k of this.attempted.keys()) {
        if (this.attempted.size <= ATTEMPT_CAP) break;
        this.attempted.delete(k);
      }
    }
  }

  /**
   * Try candidates in order across gateways. `definitive: true` means every
   * candidate answered (image, JSON without image, or 4xx) — the verdict can
   * age into a permanent stamp; false means at least one attempt was
   * transient (timeout/5xx) and a retry might do better.
   */
  private async resolveCandidates(
    candidates: readonly string[],
  ): Promise<{ url: string | null; definitive: boolean }> {
    let definitive = true;
    for (const cand of candidates) {
      const res = await this.resolveOne(cand);
      if (res.url) return { url: res.url, definitive: true };
      if (!res.definitive) definitive = false;
    }
    return { url: null, definitive };
  }

  private async resolveOne(cidPath: string): Promise<{ url: string | null; definitive: boolean }> {
    let definitive = false;
    for (const gateway of GATEWAYS) {
      const url = ipfsGatewayUrl(cidPath, gateway);
      try {
        const res = await fetchPublicBytes(url, {
          timeoutMs: FETCH_TIMEOUT_MS,
          maxBytes: METADATA_JSON_MAX_BYTES,
          readBody: (_status, headers) => {
            const type = String(headers["content-type"] ?? "").toLowerCase();
            return type.includes("json") || type.startsWith("text/plain");
          },
        });
        if (res.status < 200 || res.status >= 300) {
          // 4xx = the CID genuinely doesn't resolve (garbled or unpinned):
          // that verdict can become final. 5xx/429 = try the next gateway.
          if (res.status >= 400 && res.status < 500 && res.status !== 429) definitive = true;
          continue;
        }
        const type = String(res.headers["content-type"] ?? "").toLowerCase();
        if (type.startsWith("image/") || type === "application/octet-stream") {
          return { url, definitive: true };
        }
        if (type.includes("json") || type.startsWith("text/plain")) {
          try {
            const image = pickImageFromMetadata(
              JSON.parse(stripBom(res.body.toString("utf8"))) as unknown,
              gateway,
            );
            return { url: image, definitive: true };
          } catch {
            return { url: null, definitive: true }; // unparseable — final
          }
        }
        return { url: null, definitive: true }; // resolves to non-image junk
      } catch (err) {
        const verdict = refusalVerdict(err, gateway);
        if (verdict === "final") return { url: null, definitive: true };
        if (verdict === "gateway") definitive = true;
        // otherwise network/timeout/busy — try the next gateway, verdict stays transient
      }
    }
    return { url: null, definitive };
  }
}
