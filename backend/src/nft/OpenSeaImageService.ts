import type { ILogger } from "../interfaces";
import { safeImageUrl } from "./nftImage";

const OS_BASE = "https://api.opensea.io/api/v2";
const FETCH_TIMEOUT_MS = 8_000;

/** Shape of the slice of OpenSea's v2 single-NFT response we read. */
interface OpenSeaNftResponse {
  nft?: {
    image_url?: string | null;
    display_image_url?: string | null;
  };
}

/**
 * OpenSea fallback for NFT images (owner ruling 2026-08-26): when a token's
 * on-chain resolution yields nothing — tokenURI reverts, metadata is
 * unreachable, or the document carries no usable image — ask OpenSea's v2 API
 * for the token before stamping the miss. Off unless OPENSEA_API_KEY is set;
 * the chain slug comes from OPENSEA_CHAIN_SLUG (whether OpenSea indexes
 * Robinhood Chain at all, and under what slug, is discovered live: a 400/401
 * self-disables the service for the process lifetime with one warning rather
 * than hot-looping a wrong key or slug on every batch).
 *
 * Every returned URL passes safeImageUrl — OpenSea is treated exactly as
 * hostile as any metadata document. Call volume is bounded by NftImageJob's
 * batch (32 per 45s worst case), far inside any OpenSea rate tier.
 */
export class OpenSeaImageService {
  private readonly logger: ILogger;
  private disabled: boolean;

  constructor(
    private readonly apiKey: string | null,
    private readonly chainSlug: string,
    logger: ILogger,
  ) {
    this.logger = logger.child("opensea-images");
    this.disabled = !apiKey;
  }

  public get enabled(): boolean {
    return !this.disabled;
  }

  /**
   * Image URL for one token, or null. `definitive: true` means OpenSea
   * answered authoritatively (found, or a 404 no-such-token) — safe to stamp;
   * transient failures (429/5xx/timeout) come back non-definitive.
   */
  public async fetchImage(
    contract: string,
    tokenId: string,
  ): Promise<{ url: string | null; definitive: boolean }> {
    if (this.disabled) return { url: null, definitive: false };
    try {
      const res = await fetch(
        `${OS_BASE}/chain/${encodeURIComponent(this.chainSlug)}/contract/${encodeURIComponent(
          contract,
        )}/nfts/${encodeURIComponent(tokenId)}`,
        {
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
          headers: { Accept: "application/json", "x-api-key": this.apiKey ?? "" },
        },
      );
      if (res.status === 400 || res.status === 401 || res.status === 403) {
        // Wrong slug or bad key fails every call identically — say so once.
        this.disabled = true;
        this.logger.warn("OpenSea rejected the request; fallback disabled for this process", {
          status: res.status,
          chainSlug: this.chainSlug,
          body: (await res.text()).slice(0, 200),
        });
        return { url: null, definitive: false };
      }
      if (res.status === 404) return { url: null, definitive: true };
      if (!res.ok) return { url: null, definitive: false };
      const doc = (await res.json()) as OpenSeaNftResponse;
      const url = safeImageUrl(doc.nft?.image_url) ?? safeImageUrl(doc.nft?.display_image_url);
      return { url, definitive: true };
    } catch (err) {
      this.logger.debug("OpenSea image fetch failed", {
        contract,
        tokenId,
        error: err instanceof Error ? err.message : String(err),
      });
      return { url: null, definitive: false };
    }
  }
}
