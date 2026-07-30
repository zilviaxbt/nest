import { createPublicClient, http, parseAbi, formatUnits, type Address } from "viem";
import { env } from "@/lib/env";

const PAIR_ABI = parseAbi([
  "function token0() view returns (address)",
  "function token1() view returns (address)",
]);

export type BlockscoutSwapLog = {
  txHash: string;
  timestamp: string;
  blockNumber: number | null;
  sender: string | null;
  amount0In: bigint;
  amount1In: bigint;
  amount0Out: bigint;
  amount1Out: bigint;
  to: string | null;
};

function explorerApiV2(): string | null {
  const raw = env.EXPLORER_API_URL?.replace(/\/$/, "");
  if (!raw) return null;
  if (raw.endsWith("/v2")) return raw;
  return `${raw}/v2`;
}

function authHeaders(): HeadersInit {
  const headers: HeadersInit = { Accept: "application/json" };
  if (env.EXPLORER_API_KEY) {
    headers.Authorization = `Bearer ${env.EXPLORER_API_KEY}`;
  }
  return headers;
}

async function blockscoutJson<T>(path: string): Promise<T | null> {
  const base = explorerApiV2();
  if (!base) return null;
  try {
    const res = await fetch(`${base}${path}`, {
      headers: authHeaders(),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      console.warn(`[blockscout] ${path} → ${res.status}`);
      return null;
    }
    return (await res.json()) as T;
  } catch (e) {
    console.warn(`[blockscout] ${path} failed:`, e);
    return null;
  }
}

/** Uniswap V2 pair token0/token1 via RPC. */
export async function readPairTokens(
  pairAddress: string
): Promise<{ token0: Address; token1: Address } | null> {
  const rpc = env.RPC_URL;
  if (!rpc || !/^0x[a-fA-F0-9]{40}$/.test(pairAddress)) return null;
  try {
    const client = createPublicClient({ transport: http(rpc) });
    const addr = pairAddress as Address;
    const [token0, token1] = await Promise.all([
      client.readContract({ address: addr, abi: PAIR_ABI, functionName: "token0" }),
      client.readContract({ address: addr, abi: PAIR_ABI, functionName: "token1" }),
    ]);
    return { token0, token1 };
  } catch (e) {
    console.warn(`[blockscout] readPairTokens ${pairAddress}:`, e);
    return null;
  }
}

/**
 * Recent Uniswap V2 Swap events from Blockscout address logs.
 * Same data as the explorer token/pair pages.
 */
export async function fetchPoolSwapLogs(
  poolAddress: string,
  limit = 50
): Promise<BlockscoutSwapLog[]> {
  const data = await blockscoutJson<{
    items?: Array<{
      transaction_hash?: string;
      block_number?: number;
      timestamp?: string;
      decoded?: {
        method_call?: string;
        parameters?: Array<{ name?: string; value?: string }>;
      };
    }>;
  }>(`/addresses/${encodeURIComponent(poolAddress)}/logs`);

  const items = data?.items;
  if (!Array.isArray(items)) return [];

  const swaps: BlockscoutSwapLog[] = [];
  for (const item of items) {
    const call = item.decoded?.method_call ?? "";
    if (!call.startsWith("Swap(")) continue;
    const params = item.decoded?.parameters ?? [];
    const get = (name: string) =>
      params.find((p) => p.name === name)?.value ?? "0";

    const txHash = item.transaction_hash;
    if (!txHash) continue;

    swaps.push({
      txHash,
      timestamp: item.timestamp ?? new Date().toISOString(),
      blockNumber: item.block_number ?? null,
      sender: get("sender") || null,
      amount0In: BigInt(get("amount0In") || "0"),
      amount1In: BigInt(get("amount1In") || "0"),
      amount0Out: BigInt(get("amount0Out") || "0"),
      amount1Out: BigInt(get("amount1Out") || "0"),
      to: get("to") || null,
    });
    if (swaps.length >= limit) break;
  }
  return swaps;
}

export function formatTokenAmount(raw: bigint, decimals = 18): number {
  try {
    return Number(formatUnits(raw, decimals));
  } catch {
    return 0;
  }
}
