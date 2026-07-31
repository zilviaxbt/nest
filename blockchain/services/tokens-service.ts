import { erc20Abi, type Address } from "viem";
import type { BlockchainProvider } from "../interfaces/blockchain-provider";
import type { IndexerPort } from "../interfaces/indexer-port";
import type { TokenInfo } from "../types/token";
import { isStubTokenInfo } from "../adapters/nest-indexer";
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

  /** One eth_call instead of provider.getToken's four when only supply is missing. */
  private async fetchTotalSupply(addr: Address): Promise<string | null> {
    try {
      const supply = await this.provider.callContract<bigint>({
        address: addr,
        abi: erc20Abi,
        functionName: "totalSupply",
      });
      return supply.toString();
    } catch {
      return null;
    }
  }

  async getToken(addressOrId: string): Promise<TokenInfo | null> {
    if (addressOrId === "native" || addressOrId.toLowerCase() === "eth") {
      const batch = await this.getTokenMetadataBatch([addressOrId]);
      return batch[addressOrId] ?? null;
    }
    const addr = tryNormalizeAddress(addressOrId);
    const canReadChain = addr != null && this.provider.isConfigured();

    // Indexer first: one Nest read carries symbol/name/decimals plus image and
    // priceUsd, which raw eth_calls can never provide. totalSupply is the one
    // field only the chain knows, so start that single read alongside it.
    const supplyPromise = canReadChain
      ? this.fetchTotalSupply(addr as Address)
      : Promise.resolve(null);
    const meta = await this.indexer.fetchTokenMetadata([addressOrId]);
    const indexed =
      meta[addressOrId] ?? meta[addressOrId.toLowerCase()] ?? null;

    if (indexed && !isStubTokenInfo(indexed)) {
      const totalSupply = await supplyPromise;
      return totalSupply != null ? { ...indexed, totalSupply } : indexed;
    }

    // Unindexed token: the indexer fabricated a stub (address-derived
    // symbol/name, assumed decimals), so real metadata must come from the
    // chain; keep the stub's fallback image if the chain read succeeds.
    if (canReadChain) {
      const [onChain, totalSupply] = await Promise.all([
        this.provider.getToken(addr as Address),
        supplyPromise,
      ]);
      if (onChain) {
        return {
          ...onChain,
          totalSupply: onChain.totalSupply ?? totalSupply ?? undefined,
          image: onChain.image ?? indexed?.image ?? null,
          priceUsd: onChain.priceUsd ?? indexed?.priceUsd ?? null,
        };
      }
    }

    // Last resort — a stub still lets the UI render something for the address.
    return indexed;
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
          const existing = fromIndexer[id] ?? fromIndexer[id.toLowerCase()];
          // NestIndexer never returns a true miss — unindexed addresses come
          // back as fabricated stubs (see isStubTokenInfo), which the old
          // truthiness check mistook for real metadata. Only stubs/misses
          // warrant the 4-eth_call chain read.
          if (existing && !isStubTokenInfo(existing)) return;
          const addr = tryNormalizeAddress(id);
          if (!addr) return;
          const token = await this.provider.getToken(addr as Address);
          if (token) {
            fromIndexer[id] = {
              ...token,
              // Chain reads carry no image/price; keep the stub's fallbacks.
              image: token.image ?? existing?.image ?? null,
              priceUsd: token.priceUsd ?? existing?.priceUsd ?? null,
            };
          }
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
