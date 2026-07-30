import type { Address } from "viem";
import type { BlockchainProvider } from "../interfaces/blockchain-provider";
import type { NftInfo } from "../types/nft";
import { tryNormalizeAddress } from "../utils/address";

export class NftService {
  constructor(private readonly provider: BlockchainProvider) {}

  async getNft(contract: string, tokenId: string | number | bigint): Promise<NftInfo | null> {
    const addr = tryNormalizeAddress(contract);
    if (!addr || !this.provider.isConfigured()) return null;
    return this.provider.getNft(addr as Address, BigInt(tokenId));
  }
}
