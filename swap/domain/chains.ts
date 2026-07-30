/**
 * Server-side chain allowlist for Nest Swap.
 *
 * The client may NOT choose arbitrary chain IDs. Every requested route is
 * validated against this allowlist before any provider call is made.
 */

export const SUPPORTED_CHAINS = {
  ethereum: {
    chainId: 1,
    name: "Ethereum",
  },
  robinhood: {
    chainId: 4663,
    name: "Robinhood Chain",
  },
} as const;

export type SupportedChainKey = keyof typeof SUPPORTED_CHAINS;

export const ETHEREUM_CHAIN_ID = SUPPORTED_CHAINS.ethereum.chainId;
export const ROBINHOOD_CHAIN_ID = SUPPORTED_CHAINS.robinhood.chainId;

const CHAIN_ID_SET: ReadonlySet<number> = new Set(
  Object.values(SUPPORTED_CHAINS).map((c) => c.chainId)
);

export function isSupportedChainId(chainId: number): boolean {
  return CHAIN_ID_SET.has(chainId);
}

export function chainName(chainId: number): string {
  const found = Object.values(SUPPORTED_CHAINS).find((c) => c.chainId === chainId);
  return found?.name ?? `Chain ${chainId}`;
}

export function publicSupportedChains(): { chainId: number; name: string }[] {
  return Object.values(SUPPORTED_CHAINS).map((c) => ({
    chainId: c.chainId,
    name: c.name,
  }));
}
