import { Interface } from "ethers";

import type { IExplorerRepositories } from "../database/repositories/explorer";
import type { IChainClient, ILifecycle, ILogger } from "../interfaces";
import { resolveNftUris } from "../services/ExplorerService";
import {
  decodeDataJsonUri,
  extractImageUrl,
  NFT_IMAGE_FETCH_TIMEOUT_MS,
  NFT_IMAGE_RETRY_SEC,
  NFT_METADATA_JSON_MAX_BYTES,
} from "./nftImage";

const ERC721 = new Interface(["function tokenURI(uint256) view returns (string)"]);

/**
 * Tier 1 of the NFT images plan (memory: gateway hotlinks now, self-served
 * thumbnails after the frontend moves off this box): walk tokens that have a
 * tokenURI but no image, fetch the metadata JSON (or decode an on-chain
 * data-JSON URI locally), extract a sanitized image URL (nftImage.ts owns
 * every safety rule), and store it. The first sane image a collection yields
 * also becomes its cover.
 *
 * Deliberately gentle: the box is CPU-saturated and disk-bound, so this job
 * is a trickle — a small network-bound batch per tick, every fetch bounded by
 * timeout and size, every failure stamped so dead URIs retry weekly instead
 * of hot-looping. No RPC, no candle scans, no lag-gate needed: its cost is a
 * handful of HTTP GETs and single-row UPDATEs.
 */
const TICK_MS = 45_000;
const KICK_MS = 20_000;
const BATCH = 8;

export class NftImageJob implements ILifecycle {
  private readonly logger: ILogger;
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(
    private readonly explorer: IExplorerRepositories,
    private readonly client: IChainClient,
    logger: ILogger,
  ) {
    this.logger = logger.child("nft-images");
  }

  public async start(): Promise<void> {
    const kick = setTimeout(() => void this.tick(), KICK_MS);
    kick.unref?.();
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref?.();
    this.logger.info("started", { batch: BATCH, tickMs: TICK_MS });
  }

  public async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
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
        const image = await this.resolveImage(token.tokenUri);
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
      if (uriBudget > 0) {
        const unresolved = await this.explorer.nft.listUriPending(nowSec, NFT_IMAGE_RETRY_SEC, uriBudget);
        for (const token of unresolved) {
          let tokenUri: string | null = null;
          let directImage: string | null = null;
          try {
            const res = await this.client.call(
              token.contract,
              ERC721.encodeFunctionData("tokenURI", [BigInt(token.tokenId)]),
            );
            const raw = ERC721.decodeFunctionResult("tokenURI", res)[0] as string;
            ({ tokenUri, imageUrl: directImage } = resolveNftUris(String(raw)));
          } catch {
            // fail-soft: the setMetadata below stamps the attempt either way.
          }
          await this.explorer.nft.setMetadata(token.contract, token.tokenId, tokenUri, directImage, nowSec);
          const image = directImage ?? (tokenUri ? await this.resolveImage(tokenUri) : null);
          await this.explorer.nft.setImage(token.contract, token.tokenId, image, nowSec);
          if (image) {
            stored += 1;
            await this.explorer.nftMarket.setCollectionCoverIfEmpty(token.contract, image);
          }
        }
      }

      if (stored > 0) this.logger.debug("NFT images stored", { stored });
    } catch (err) {
      this.logger.warn("NFT image tick failed; next tick retries", {
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.running = false;
    }
  }

  /** Metadata JSON → sanitized image URL, or null. Never throws. */
  private async resolveImage(tokenUri: string | null): Promise<string | null> {
    if (!tokenUri) return null;
    // On-chain data-JSON decodes locally — no network hop at all.
    const onChain = decodeDataJsonUri(tokenUri);
    if (onChain !== null) return extractImageUrl(onChain);
    if (!/^https?:\/\//i.test(tokenUri)) return null;
    try {
      const res = await fetch(tokenUri, {
        signal: AbortSignal.timeout(NFT_IMAGE_FETCH_TIMEOUT_MS),
        headers: { Accept: "application/json" },
        redirect: "follow",
      });
      if (!res.ok) return null;
      const length = Number(res.headers.get("content-length") ?? 0);
      if (length > NFT_METADATA_JSON_MAX_BYTES) return null;
      const body = await res.arrayBuffer();
      if (body.byteLength > NFT_METADATA_JSON_MAX_BYTES) return null;
      return extractImageUrl(JSON.parse(Buffer.from(body).toString("utf8")) as unknown);
    } catch {
      return null;
    }
  }
}
