/** Client-safe swap constants (mirror of the server allowlist for UI use). */

export const NATIVE_TOKEN_ADDRESS = "0x0000000000000000000000000000000000000000" as const;

export const ETHEREUM_CHAIN_ID = 1;
export const ROBINHOOD_CHAIN_ID = 4663;

export const SWAP_CHAINS: { chainId: number; name: string; short: string }[] = [
  { chainId: ROBINHOOD_CHAIN_ID, name: "Robinhood Chain", short: "Robinhood" },
  { chainId: ETHEREUM_CHAIN_ID, name: "Ethereum", short: "Ethereum" },
];

export function chainLabel(chainId: number): string {
  return SWAP_CHAINS.find((c) => c.chainId === chainId)?.name ?? `Chain ${chainId}`;
}
