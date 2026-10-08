import { Interface } from "ethers";

import type { IExplorerRepositories } from "../database/repositories/explorer";
import type { StoredNftToken } from "../types";
import type { IChainClient, ILifecycle, ILogger } from "../interfaces";
import { BackgroundWork } from "../lifecycle/BackgroundWork";
import { resolveNftUris } from "../services/ExplorerService";
import {
  decodeDataJsonUri,
  extractImageUrl,
  imageFromRawTokenUri,
  NFT_IMAGE_FETCH_TIMEOUT_MS,
  NFT_IMAGE_RETRY_SEC,
  NFT_METADATA_JSON_MAX_BYTES,
  stripBom,
} from "./nftImage";
import type { OpenSeaImageService } from "./OpenSeaImageService";
import { fetchPublicBytes, reportPublicHttpFailures } from "../utils/publicHttp";

const ERC721 = new Interface(["function tokenURI(uint256) view returns (string)"]);

/**
 * Tier 1 of the NFT images plan (memory: gateway hotlinks now, self-served
 * thumbnails after the frontend moves off this box): walk tokens that have a
 * tokenURI but no image, fetch the metadata JSON (or decode an on-chain
 * data-JSON URI locally), extract a sanitized image URL (nftImage.ts owns
 * every safety rule), and store it. The first sane image a collection yields
 * also becomes its cover.
 *
 * Network-bound batches, every fetch bounded by timeout and size, every
 * failure stamped so dead URIs retry weekly instead of hot-looping. No RPC
 * scans, no candle work, no lag-gate needed: its cost is HTTP GETs and
 * single-row UPDATEs. (BATCH was 8 while the indexer shared this box; the
 * 2026-08-25 move freed that constraint and the owner asked for faster
 * fill, so 32 — still a trickle against 23M tokens, aimed by priority.)
 *
 * Priority (owner ruling 2026-08-25): collections people actually trade
 * fill first — Phase B budgets its URI resolution to the top collections by
 * 30-day volume before falling back to the global recently-active order. A
 * top collection with nothing pending is skipped for six hours rather than
 * re-scanned every tick.
 */
const TICK_MS = 45_000;
const KICK_MS = 20_000;
const BATCH = 32;
const VOLUME_WINDOW_SEC = 30 * 86_400;
// 24 → 48 (2026-08-27, owner image mandate): the /nft page renders ~50 rows
// per window plus a 24-card gallery, and Phase B's lane was narrower than the
// page — collections ranked 25-50 by volume never got proactive URI
// resolution and sat coverless behind a 24M-token global queue.
const TOP_COLLECTIONS = 48;
const EXHAUSTED_RECHECK_SEC = 6 * 3_600;

export class NftImageJob implements ILifecycle {
  private readonly logger: ILogger;
  private timer: ReturnType<typeof setInterval> | null = null;
  private kick: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  /** The ticks, for stop() to wait on. */
  private readonly background = new BackgroundWork();
  /** contract → recheck-not-before (sec): top collections with nothing pending. */
  private readonly exhausted = new Map<string, number>();

  constructor(
    private readonly explorer: IExplorerRepositories,
    private readonly client: IChainClient,
    logger: ILogger,
    private readonly opensea?: OpenSeaImageService,
  ) {
    this.logger = logger.child("nft-images");
  }

  public async start(): Promise<void> {
    this.background.reset();
    this.kick = setTimeout(() => this.background.run(() => this.tick()), KICK_MS);
    this.kick.unref?.();
    this.timer = setInterval(() => this.background.run(() => this.tick()), TICK_MS);
    this.timer.unref?.();
    this.logger.info("started", { batch: BATCH, tickMs: TICK_MS });
  }

  /** Resolves once the tick in flight has stored the token it is on; the batch ends there. */
  public async stop(): Promise<void> {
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
      const nowSec = Math.floor(Date.now() / 1000);
      let stored = 0;

      // Phase A: tokens that already have a URI but no image → JSON fetch.
      const pending = await this.explorer.nft.listImagePending(nowSec, NFT_IMAGE_RETRY_SEC, BATCH);
      for (const token of pending) {
        if (this.background.stopping) break;
        const image = await this.withFallback(
          await this.resolveImage(token.tokenUri),
          token.contract,
          token.tokenId,
        );
        // Stamp EVERY attempt — null image included — so a dead or imageless
        // URI waits out the retry window instead of re-fetching every tick.
        await this.explorer.nft.setImage(token.contract, token.tokenId, image, nowSec);
        if (image) {
          stored += 1;
          await this.explorer.nftMarket.setCollectionCoverIfEmpty(token.contract, image);
        }
      }

      // Phase B: page views resolve tokenURIs lazily, which leaves every
      // never-viewed token unresolved forever — so the spare batch budget
      // resolves URIs proactively (one bounded eth_call each, recently-active
      // tokens first) and chases the image in the same pass.
      const uriBudget = BATCH - pending.length;
      if (uriBudget > 0 && !this.background.stopping) {
        const unresolved = await this.pickUriPending(nowSec, uriBudget);
        for (const token of unresolved) {
          if (this.background.stopping) break;
          let tokenUri: string | null = null;
          let directImage: string | null = null;
          try {
            const res = await this.client.call(
              token.contract,
              ERC721.encodeFunctionData("tokenURI", [BigInt(token.tokenId)]),
            );
            const raw = ERC721.decodeFunctionResult("tokenURI", res)[0] as string;
            ({ tokenUri, imageUrl: directImage } = resolveNftUris(String(raw)));
            // Fully on-chain metadata blows the 2KB URI cap; the image inside
            // is still recoverable locally (and stays bounded by safeImageUrl).
            if (tokenUri === null && directImage === null) {
              directImage = imageFromRawTokenUri(String(raw));
            }
          } catch {
            // fail-soft: the setMetadata below stamps the attempt either way.
          }
          await this.explorer.nft.setMetadata(token.contract, token.tokenId, tokenUri, directImage, nowSec);
          const image = await this.withFallback(
            directImage ?? (tokenUri ? await this.resolveImage(tokenUri) : null),
            token.contract,
            token.tokenId,
          );
          await this.explorer.nft.setImage(token.contract, token.tokenId, image, nowSec);
          if (image) {
            stored += 1;
            await this.explorer.nftMarket.setCollectionCoverIfEmpty(token.contract, image);
          }
        }
      }

      if (stored > 0) this.logger.debug("NFT images stored", { stored });
    } catch (err) {
      this.background.logFailure(this.logger, "warn", "NFT image tick failed; next tick retries", {
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.running = false;
      reportPublicHttpFailures(this.logger);
    }
  }

  /**
   * Phase B's work list: top-volume collections' pending tokens first, the
   * global recently-active order for whatever budget remains. A leaderboard
   * hiccup degrades to the global order rather than skipping the tick.
   */
  private async pickUriPending(nowSec: number, budget: number) {
    const picked: StoredNftToken[] = [];
    try {
      // The boards the lane serves, in page order: the /nft front page sorts
      // the 24h window by UNIQUE BUYERS (wash-resistant, the product's
      // deliberate default) — so that board comes first. Volume boards
      // follow. This sort mismatch was found live on 2026-08-31: the page's
      // #1 collection by buyers ranked 64th by volume, so a volume-only lane
      // never reached it and the front page sat coverless.
      const [dayBuyers, dayVolume, monthVolume] = await Promise.all([
        this.explorer.nftMarket.leaderboard(86_400, "unique_buyers", TOP_COLLECTIONS, 0),
        this.explorer.nftMarket.leaderboard(86_400, "volume_native", TOP_COLLECTIONS, 0),
        this.explorer.nftMarket.leaderboard(VOLUME_WINDOW_SEC, "volume_native", TOP_COLLECTIONS, 0),
      ]);
      const seen = new Set<string>();
      const top = [...dayBuyers, ...dayVolume, ...monthVolume].filter((row) => {
        const c = row.stats.contract;
        if (seen.has(c)) return false;
        seen.add(c);
        return true;
      });
      // BREADTH first, depth second. Depth-first let one 8,888-token
      // collection monopolize every tick for hours while the rest of the
      // board sat coverless (2026-08-31) — a cover needs exactly ONE sane
      // image, so pass 1 gives every live board collection one attempt per
      // tick; pass 2 spends whatever budget remains going deep.
      const pickedKeys = new Set<string>();
      const take = (batch: StoredNftToken[]): void => {
        for (const t of batch) {
          const key = `${t.contract}:${t.tokenId}`;
          if (pickedKeys.has(key)) continue;
          pickedKeys.add(key);
          picked.push(t);
        }
      };
      const eligible = top
        .map((row) => row.stats.contract)
        .filter((contract) => {
          const until = this.exhausted.get(contract);
          return until === undefined || until <= nowSec;
        });
      for (const contract of eligible) {
        if (picked.length >= budget) break;
        const one = await this.explorer.nft.listUriPendingForContract(
          contract,
          nowSec,
          NFT_IMAGE_RETRY_SEC,
          1,
        );
        if (one.length === 0) this.exhausted.set(contract, nowSec + EXHAUSTED_RECHECK_SEC);
        take(one);
      }
      for (const contract of eligible) {
        if (picked.length >= budget) break;
        if (this.exhausted.has(contract) && this.exhausted.get(contract)! > nowSec) continue;
        // Over-fetch by one so the pass-1 token deduping cannot starve depth.
        const batch = await this.explorer.nft.listUriPendingForContract(
          contract,
          nowSec,
          NFT_IMAGE_RETRY_SEC,
          budget - picked.length + 1,
        );
        take(batch);
      }
      if (picked.length > budget) picked.length = budget;
    } catch (err) {
      this.logger.debug("volume-priority pick failed; using global order", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    if (picked.length < budget) {
      const seen = new Set(picked.map((t) => `${t.contract}:${t.tokenId}`));
      const global = await this.explorer.nft.listUriPending(
        nowSec,
        NFT_IMAGE_RETRY_SEC,
        budget - picked.length,
      );
      for (const t of global) if (!seen.has(`${t.contract}:${t.tokenId}`)) picked.push(t);
    }
    return picked;
  }

  /**
   * OpenSea as the last resort (owner ruling 2026-08-26) — only consulted
   * when every on-chain/metadata route came up empty, so the API budget goes
   * entirely to tokens we genuinely cannot resolve ourselves.
   */
  private async withFallback(
    image: string | null,
    contract: string,
    tokenId: string,
  ): Promise<string | null> {
    if (image !== null || !this.opensea?.enabled) return image;
    return (await this.opensea.fetchImage(contract, tokenId)).url;
  }

  /** Metadata JSON → sanitized image URL, or null. Never throws. */
  private async resolveImage(tokenUri: string | null): Promise<string | null> {
    if (!tokenUri) return null;
    // On-chain data-JSON decodes locally — no network hop at all.
    const onChain = decodeDataJsonUri(tokenUri);
    if (onChain !== null) return extractImageUrl(onChain);
    if (!/^https?:\/\//i.test(tokenUri)) return null;
    try {
      const res = await fetchPublicBytes(tokenUri, {
        timeoutMs: NFT_IMAGE_FETCH_TIMEOUT_MS,
        maxBytes: NFT_METADATA_JSON_MAX_BYTES,
        headers: { Accept: "application/json" },
      });
      if (res.status < 200 || res.status >= 300) return null;
      return extractImageUrl(JSON.parse(stripBom(res.body.toString("utf8"))) as unknown);
    } catch {
      return null;
    }
  }
}
