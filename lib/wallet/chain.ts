/**
 * Client-side Robinhood Chain (EVM) params for wallet_switch / wallet_add.
 * Prefer NEXT_PUBLIC_* overrides; fall back to public mainnet defaults.
 */

import type { EIP1193Provider } from "viem";

const DEFAULT_CHAIN_ID = 4663;
const DEFAULT_RPC = "https://rpc.mainnet.chain.robinhood.com";
const DEFAULT_EXPLORER = "https://robinhoodchain.blockscout.com";
const DEFAULT_NAME = "Robinhood Chain";

function readChainId(): number {
  const raw = process.env.NEXT_PUBLIC_CHAIN_ID;
  if (!raw) return DEFAULT_CHAIN_ID;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_CHAIN_ID;
}

const chainId = readChainId();

export const TARGET_CHAIN = {
  chainId,
  chainIdHex: `0x${chainId.toString(16)}`,
  chainName: process.env.NEXT_PUBLIC_CHAIN_NAME || DEFAULT_NAME,
  rpcUrl: process.env.NEXT_PUBLIC_RPC_URL || DEFAULT_RPC,
  explorerUrl:
    process.env.NEXT_PUBLIC_EXPLORER_URL?.replace(/\/$/, "") || DEFAULT_EXPLORER,
  nativeCurrency: {
    name: process.env.NEXT_PUBLIC_NATIVE_CURRENCY_NAME || "Ether",
    symbol: process.env.NEXT_PUBLIC_NATIVE_CURRENCY_SYMBOL || "ETH",
    decimals: 18,
  },
} as const;

export async function ensureTargetChain(provider: EIP1193Provider): Promise<void> {
  const current = (await provider.request({ method: "eth_chainId" } as never)) as string;
  if (current?.toLowerCase() === TARGET_CHAIN.chainIdHex.toLowerCase()) return;

  try {
    await provider.request({
      method: "wallet_switchEthereumChain",
      params: [{ chainId: TARGET_CHAIN.chainIdHex }],
    } as never);
  } catch (err: unknown) {
    const code =
      err && typeof err === "object" && "code" in err
        ? Number((err as { code: number }).code)
        : undefined;
    // 4902 = unrecognized chain — add it, then switch
    if (code !== 4902) throw err;

    await provider.request({
      method: "wallet_addEthereumChain",
      params: [
        {
          chainId: TARGET_CHAIN.chainIdHex,
          chainName: TARGET_CHAIN.chainName,
          nativeCurrency: TARGET_CHAIN.nativeCurrency,
          rpcUrls: [TARGET_CHAIN.rpcUrl],
          blockExplorerUrls: [TARGET_CHAIN.explorerUrl],
        },
      ],
    } as never);
  }
}
