import type { IChainClient, ILifecycle, ILogger, IMetaRepository, IRepositories } from "../interfaces";
import { waitWhileDexLiveLagHigh } from "../indexer/dexLivePriority";
import { extractIpfsCandidates, ipfsGatewayUrl, pickImageFromMetadata } from "./launchImage";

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
const ATTEMPT_CAP = 20_000;
/** A 404 on a launch older than this is a permanent verdict. */
const NOT_FOUND_FINAL_AGE_SEC = 7 * 86_400;
const GATE_SLEEP_MS = 15_000;

export class LaunchImageJob implements ILifecycle {
  private readonly logger: ILogger;
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private stopped = false;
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
    const kick = setTimeout(() => void this.tick(), KICK_MS);
    kick.unref?.();
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref?.();
    this.logger.info("started", { batch: BATCH, tickMs: TICK_MS });
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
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
      this.logger.warn("Launch image tick failed; next tick retries", {
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.running = false;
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
        const res = await fetch(url, {
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
          redirect: "follow",
        });
        if (!res.ok) {
          // 4xx = the CID genuinely doesn't resolve (garbled or unpinned):
          // that verdict can become final. 5xx/429 = try the next gateway.
          if (res.status >= 400 && res.status < 500 && res.status !== 429) definitive = true;
          await res.body?.cancel();
          continue;
        }
        const type = (res.headers.get("content-type") ?? "").toLowerCase();
        if (type.startsWith("image/") || type === "application/octet-stream") {
          await res.body?.cancel();
          return { url, definitive: true };
        }
        if (type.includes("json") || type.startsWith("text/plain")) {
          const length = Number(res.headers.get("content-length") ?? 0);
          if (length > METADATA_JSON_MAX_BYTES) return { url: null, definitive: true };
          const body = await res.arrayBuffer();
          if (body.byteLength > METADATA_JSON_MAX_BYTES) return { url: null, definitive: true };
          try {
            const image = pickImageFromMetadata(
              JSON.parse(Buffer.from(body).toString("utf8")) as unknown,
              gateway,
            );
            return { url: image, definitive: true };
          } catch {
            return { url: null, definitive: true }; // unparseable — final
          }
        }
        await res.body?.cancel();
        return { url: null, definitive: true }; // resolves to non-image junk
      } catch {
        // network/timeout — try the next gateway, verdict stays transient
      }
    }
    return { url: null, definitive };
  }
}
