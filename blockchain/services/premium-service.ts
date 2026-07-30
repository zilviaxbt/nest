import { env } from "@/lib/env";
import type { IndexerPort } from "../interfaces/indexer-port";

export class PremiumService {
  constructor(private readonly indexer: IndexerPort) {}

  async checkPremium(address: string): Promise<{
    isPremium: boolean;
    totalSent: number;
    requiredAmount: number;
    windowDays: number;
  }> {
    const requiredAmount = env.PREMIUM_AMOUNT;
    const windowDays = env.PREMIUM_WINDOW_DAYS;

    if (!env.PREMIUM_TOKEN_ADDRESS || !env.PREMIUM_RECIPIENT || requiredAmount <= 0) {
      return {
        isPremium: false,
        totalSent: 0,
        requiredAmount,
        windowDays,
      };
    }

    const result = await this.indexer.checkPremiumTransfers({
      address,
      tokenAddress: env.PREMIUM_TOKEN_ADDRESS,
      recipient: env.PREMIUM_RECIPIENT,
      requiredAmount,
      windowDays,
    });

    return {
      ...result,
      requiredAmount,
      windowDays,
    };
  }
}
