import type { Address } from "viem";
import type { BlockchainProvider } from "../interfaces/blockchain-provider";
import type { IndexerPort } from "../interfaces/indexer-port";
import type { TokenInfo } from "../types/token";
import { tryNormalizeAddress } from "../utils/address";
import { env } from "@/lib/env";
import { fetchExplorerCoinPrice } from "@/lib/maps/explorer-maps";

export class TokensService {
  constructor(
    private readonly provider: BlockchainProvider,
    private readonly indexer: IndexerPort
  ) {}

  private resolveId(id: string): string {
    if (id === "native" || id.toLowerCase() === "eth") {
      return env.WRAPPED_NATIVE_ADDRESS ?? id;
    }
    return id;
  }

  async getToken(addressOrId: string): Promise<TokenInfo | null> {
    if (addressOrId === "native" || addressOrId.toLowerCase() === "eth") {
      const batch = await this.getTokenMetadataBatch([addressOrId]);
      return batch[addressOrId] ?? null;
    }
    const addr = tryNormalizeAddress(addressOrId);
    if (addr && this.provider.isConfigured()) {
      const onChain = await this.provider.getToken(addr);
      if (onChain) return onChain;
    }
    const meta = await this.indexer.fetchTokenMetadata([addressOrId]);
    return meta[addressOrId] ?? null;
  }

  async getTokenMetadataBatch(ids: string[]): Promise<Record<string, TokenInfo>> {
    const lookupIds = ids.map((id) => this.resolveId(id));
    const uniqueLookup = [...new Set(lookupIds.filter((id) => /^0x[a-fA-F0-9]{40}$/i.test(id)))];

    const fromIndexer =
      uniqueLookup.length > 0
        ? await this.indexer.fetchTokenMetadata(uniqueLookup)
        : {};
    const result: Record<string, TokenInfo> = {};

    const coinPricePromise =
      ids.some((id) => id === "native" || id.toLowerCase() === "eth")
        ? fetchExplorerCoinPrice()
        : Promise.resolve(null);

    if (this.provider.isConfigured()) {
      await Promise.all(
        uniqueLookup.map(async (id) => {
          if (fromIndexer[id] || fromIndexer[id.toLowerCase()]) return;
          const addr = tryNormalizeAddress(id);
          if (!addr) return;
          const token = await this.provider.getToken(addr as Address);
          if (token) fromIndexer[id] = token;
        })
      );
    }

    const coinPrice = await coinPricePromise;
    const wrapped = env.WRAPPED_NATIVE_ADDRESS?.toLowerCase();

    for (let i = 0; i < ids.length; i++) {
      const original = ids[i];
      const lookup = lookupIds[i];
      const info =
        fromIndexer[lookup] ??
        fromIndexer[lookup.toLowerCase()] ??
        fromIndexer[original] ??
        null;

      if (original === "native" || original.toLowerCase() === "eth") {
        // Prefer Nest screener nativeUsd — fall back to a sane Nest/WETH pool price.
        const nestPrice =
          info?.priceUsd ??
          (wrapped
            ? fromIndexer[wrapped]?.priceUsd ??
              fromIndexer[env.WRAPPED_NATIVE_ADDRESS!]?.priceUsd ??
              null
            : null);
        const saneNest =
          nestPrice != null && nestPrice > 10 && nestPrice < 50_000
            ? nestPrice
            : null;
        result[original] = {
          address: "native",
          symbol: env.NATIVE_CURRENCY_SYMBOL || info?.symbol || "ETH",
          name: env.NATIVE_CURRENCY_NAME || info?.name || "Ether",
          decimals: env.NATIVE_CURRENCY_DECIMALS || 18,
          image: info?.image ?? null,
          priceUsd: coinPrice ?? saneNest,
        };
        continue;
      }

      if (info) result[original] = info;
    }

    return result;
  }

  async getPriceChanges(ids: string[]): Promise<Record<string, number>> {
    return this.indexer.fetchPriceChanges(ids);
  }
}
