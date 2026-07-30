import { id, keccak256 } from "ethers";

/** ERC-20 / ERC-721 `Transfer(address,address,uint256)` topic0. */
export const TRANSFER_TOPIC = id("Transfer(address,address,uint256)");
/** ERC-20 `Approval(address,address,uint256)` topic0. */
export const APPROVAL_TOPIC = id("Approval(address,address,uint256)");

export const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
export const DEAD_ADDRESS = "0x000000000000000000000000000000000000dead";

/** Extract a lowercased 20-byte address from a 32-byte topic. */
export function addressFromTopic(topic: string | undefined): string | null {
  if (!topic || topic.length < 66) return null;
  return ("0x" + topic.slice(26)).toLowerCase();
}

/** Common method selectors, derived from real signatures (never fabricated). */
const KNOWN_SIGNATURES = [
  "transfer(address,uint256)",
  "transferFrom(address,address,uint256)",
  "approve(address,uint256)",
  "mint(address,uint256)",
  "burn(uint256)",
  "deposit()",
  "withdraw(uint256)",
  "swapExactTokensForTokens(uint256,uint256,address[],address,uint256)",
  "swapExactETHForTokens(uint256,address[],address,uint256)",
  "swapExactTokensForETH(uint256,uint256,address[],address,uint256)",
  "swapTokensForExactTokens(uint256,uint256,address[],address,uint256)",
  "addLiquidity(address,address,uint256,uint256,uint256,uint256,address,uint256)",
  "addLiquidityETH(address,uint256,uint256,uint256,address,uint256)",
  "removeLiquidity(address,address,uint256,uint256,uint256,address,uint256)",
  "multicall(bytes[])",
  "exactInputSingle((address,address,uint24,address,uint256,uint256,uint256,uint160))",
] as const;

export const KNOWN_SELECTORS: Record<string, string> = (() => {
  const map: Record<string, string> = {};
  for (const sig of KNOWN_SIGNATURES) {
    const selector = id(sig).slice(0, 10);
    map[selector] = sig.slice(0, sig.indexOf("("));
  }
  return map;
})();

/** Decode a uint256 from 32-byte hex data (returns "0" on failure). */
export function decodeUint(data: string): string {
  try {
    if (!data || data === "0x") return "0";
    return BigInt(data.length > 66 ? data.slice(0, 66) : data).toString();
  } catch {
    return "0";
  }
}

/** keccak256 of contract bytecode (null for EOAs / empty code). */
export function bytecodeHash(code: string | null | undefined): string | null {
  if (!code || code === "0x") return null;
  try {
    return keccak256(code);
  } catch {
    return null;
  }
}

/**
 * Best-effort EIP-1167 minimal-proxy detection. Returns the implementation
 * address when the bytecode matches the minimal-proxy template, else null.
 */
export function detectMinimalProxy(code: string | null | undefined): string | null {
  if (!code || code.length < 90) return null;
  const lower = code.toLowerCase();
  const marker = "363d3d373d3d3d363d73";
  const idx = lower.indexOf(marker);
  if (idx === -1) return null;
  const start = idx + marker.length;
  const impl = lower.slice(start, start + 40);
  if (impl.length !== 40) return null;
  return "0x" + impl;
}
