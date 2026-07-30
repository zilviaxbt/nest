import { getAddress, isAddress } from "viem";

import { getChatDevWallet } from "@/lib/chat/dev-wallet";
import { getSwapServices } from "@/swap/container";

import { GUILD_MIN_NEST_USD } from "./constants";

export function normalizeGuildAddress(address: string): string {
  const trimmed = address.trim();
  if (!isAddress(trimmed)) throw new Error("Invalid address");
  return getAddress(trimmed as `0x${string}`);
}

export async function checkGuildCreateEligibility(address: string): Promise<{
  eligible: boolean;
  holdingUsd: number | null;
  requiredUsd: number;
  devBypass?: boolean;
}> {
  const normalized = normalizeGuildAddress(address);
  if (normalized === getChatDevWallet()) {
    return {
      eligible: true,
      holdingUsd: null,
      requiredUsd: GUILD_MIN_NEST_USD,
      devBypass: true,
    };
  }

  const tier = await getSwapServices().feeTier.resolve(normalized);
  const holdingUsd = tier.holdingUsd;
  const eligible = holdingUsd != null && holdingUsd >= GUILD_MIN_NEST_USD;
  return {
    eligible,
    holdingUsd,
    requiredUsd: GUILD_MIN_NEST_USD,
  };
}
