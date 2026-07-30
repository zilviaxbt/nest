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

async function readChainIdHex(provider: EIP1193Provider): Promise<string> {
  const current = (await provider.request({ method: "eth_chainId" } as never)) as string;
  return (current ?? "").toLowerCase();
}

function isTargetChain(chainIdHex: string): boolean {
  return chainIdHex === TARGET_CHAIN.chainIdHex.toLowerCase();
}

async function requestSwitch(provider: EIP1193Provider): Promise<void> {
  await provider.request({
    method: "wallet_switchEthereumChain",
    params: [{ chainId: TARGET_CHAIN.chainIdHex }],
  } as never);
}

/**
 * Leaves the wallet on the target chain, or throws.
 *
 * The final re-read is the load-bearing part, not a sanity check. A wallet may
 * resolve wallet_switchEthereumChain without actually switching, and EIP-3085 says
 * a wallet SHOULD NOT switch as a side effect of wallet_addEthereumChain — so
 * neither call succeeding proves anything about the active chain. Callers that go
 * on to sign value-bearing calldata built for one specific chain depend on that
 * guarantee: without it, the transaction is broadcast on whatever chain the wallet
 * happens to be on, to an address that means something different there.
 */
export async function ensureTargetChain(provider: EIP1193Provider): Promise<void> {
  if (isTargetChain(await readChainIdHex(provider))) return;

  try {
    await requestSwitch(provider);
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

    // Adding is not selecting. Ask explicitly, and tolerate a wallet that already
    // switched on add and rejects a redundant request.
    if (!isTargetChain(await readChainIdHex(provider))) {
      await requestSwitch(provider).catch(() => undefined);
    }
  }

  const settled = await readChainIdHex(provider);
  if (!isTargetChain(settled)) {
    throw new Error(
      `Wallet is on chain ${settled || "unknown"}; switch to ${TARGET_CHAIN.chainName} ` +
        `(${TARGET_CHAIN.chainIdHex}) to continue.`,
    );
  }
}
