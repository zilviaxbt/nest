import { id, keccak256 } from "ethers";

/** ERC-20 / ERC-721 `Transfer(address,address,uint256)` topic0. */
export const TRANSFER_TOPIC = id("Transfer(address,address,uint256)");
/** ERC-20 `Approval(address,address,uint256)` topic0. */
export const APPROVAL_TOPIC = id("Approval(address,address,uint256)");
/** ERC-1155 `TransferSingle(address,address,address,uint256,uint256)` topic0 (id/value in DATA). */
export const TRANSFER_SINGLE_TOPIC = id("TransferSingle(address,address,address,uint256,uint256)");
/** ERC-1155 `TransferBatch(address,address,address,uint256[],uint256[])` topic0 (arrays in DATA). */
export const TRANSFER_BATCH_TOPIC = id("TransferBatch(address,address,address,uint256[],uint256[])");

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

/** One (id, value) leg of an ERC-1155 transfer, both as uint256 decimal strings. */
export interface Decoded1155Leg {
  tokenId: string;
  amount: string;
}

/**
 * Largest TransferBatch we decode. Real batches are gas-bounded far below this;
 * a "length" beyond it is malformed/hostile data and the whole log is skipped
 * (never partially decoded — the raw log row is stored either way).
 */
const MAX_1155_BATCH = 1024;

/** Split ABI data into 32-byte words as bigints, or null when not word-aligned. */
function dataWords(data: string): bigint[] | null {
  if (!data || !data.startsWith("0x")) return null;
  const hex = data.slice(2);
  if (hex.length === 0 || hex.length % 64 !== 0) return null;
  const out: bigint[] = [];
  try {
    for (let i = 0; i < hex.length; i += 64) out.push(BigInt("0x" + hex.slice(i, i + 64)));
  } catch {
    return null;
  }
  return out;
}

/** Decode ERC-1155 TransferSingle data (`id, value` — two static words). Null on malformed data. */
export function decode1155Single(data: string): Decoded1155Leg | null {
  const w = dataWords(data);
  if (!w || w.length < 2) return null;
  return { tokenId: w[0].toString(), amount: w[1].toString() };
}

/**
 * Decode ERC-1155 TransferBatch data (`uint256[] ids, uint256[] values`):
 * two head words hold byte offsets to each array; at each offset sits a length
 * word followed by the elements. Lengths must match and every referenced word
 * must exist — anything else returns null (skip, never guess). The batch
 * expands to one leg per (id, value), in log order.
 */
export function decode1155Batch(data: string): Decoded1155Leg[] | null {
  const w = dataWords(data);
  if (!w || w.length < 2) return null;

  /** Resolve a head byte-offset into the word index of the array's length slot. */
  const arrayAt = (offsetWord: bigint): bigint[] | null => {
    if (offsetWord % 32n !== 0n) return null;
    const lenIdx = Number(offsetWord / 32n);
    if (!Number.isSafeInteger(lenIdx) || lenIdx >= w.length) return null;
    const len = w[lenIdx];
    if (len > BigInt(MAX_1155_BATCH)) return null;
    const n = Number(len);
    if (lenIdx + 1 + n > w.length) return null; // elements out of range
    return w.slice(lenIdx + 1, lenIdx + 1 + n);
  };

  const ids = arrayAt(w[0]);
  const values = arrayAt(w[1]);
  if (!ids || !values || ids.length !== values.length) return null;
  return ids.map((tokenId, i) => ({ tokenId: tokenId.toString(), amount: values[i].toString() }));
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
