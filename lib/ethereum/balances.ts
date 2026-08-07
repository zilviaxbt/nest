import { formatUnits, getAddress } from "viem";
import { env } from "@/lib/env";
import { tryNormalizeAddress } from "@/blockchain/utils/address";
import type { WalletBalanceEntry } from "@/blockchain/services/wallet-service";

/**
 * Ethereum-mainnet wallet balances via Blockscout's public v2 REST API
 * (`ETHEREUM_BLOCKSCOUT_URL`). Powers the swap token-selector autofill for
 * the Ethereum tab — discovery of every ERC-20 the wallet holds, which RPC
 * alone cannot do. Payload shape mirrors WalletService.getBalances so the
 * client hook can treat both chains uniformly.
 *
 * Fail-soft by design: any upstream hiccup returns [] — the swap widget
 * treats missing balances as "unknown", never as zero.
 */

/** Same sanity cap as WalletService: a fake exchange_rate on a spam token
 * must not fabricate a whale position. Price is dropped, balance kept. */
const MAX_POSITION_USD = 5_000_000;

const FETCH_TIMEOUT_MS = 8_000;

interface BlockscoutTokenBalance {
  token?: {
    address?: string | null;
    address_hash?: string | null;
    symbol?: string | null;
    name?: string | null;
    decimals?: string | number | null;
    exchange_rate?: string | null;
    icon_url?: string | null;
    type?: string | null;
  } | null;
  value?: string | null;
}

async function blockscoutJson<T>(path: string): Promise<T | null> {
  const res = await fetch(`${env.ETHEREUM_BLOCKSCOUT_URL}${path}`, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    cache: "no-store",
  });
  // Blockscout 404s addresses it has never seen — that is "no balances",
  // not an error.
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`blockscout ${path} → ${res.status}`);
  return (await res.json()) as T;
}

function toNumber(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export async function fetchEthereumBalances(address: string): Promise<{
  address: string;
  balances: WalletBalanceEntry[];
}> {
  const addr = tryNormalizeAddress(address);
  if (!addr) throw new Error("Invalid wallet address");

  const balances: WalletBalanceEntry[] = [];

  const [info, tokens] = await Promise.all([
    blockscoutJson<{ coin_balance?: string | null; exchange_rate?: string | null }>(
      `/api/v2/addresses/${addr}`
    ).catch((e) => {
      console.warn("[ethereum-balances] address info failed:", e);
      return null;
    }),
    blockscoutJson<BlockscoutTokenBalance[]>(
      `/api/v2/addresses/${addr}/token-balances`
    ).catch((e) => {
      console.warn("[ethereum-balances] token balances failed:", e);
      return null;
    }),
  ]);

  if (info?.coin_balance) {
    const native = Number(formatUnits(BigInt(info.coin_balance), 18));
    if (native > 0) {
      const priceUsd = toNumber(info.exchange_rate);
      balances.push({
        assetId: "native",
        symbol: "ETH",
        balance: native,
        locked: 0,
        priceUsd,
        valueUsd: priceUsd != null && priceUsd > 0 ? native * priceUsd : null,
        image: null,
      });
    }
  }

  const seen = new Set<string>();
  for (const entry of tokens ?? []) {
    const t = entry?.token;
    const rawAddr = t?.address_hash ?? t?.address;
    const tokenAddr = rawAddr ? tryNormalizeAddress(rawAddr) : null;
    if (!t || !tokenAddr) continue;
    if (t.type && t.type !== "ERC-20") continue;
    const key = tokenAddr.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    const decimals = toNumber(t.decimals) ?? 18;
    let balance: number;
    try {
      balance = Number(formatUnits(BigInt(entry.value ?? "0"), decimals));
    } catch {
      continue;
    }
    if (!(balance > 0)) continue;

    let priceUsd = toNumber(t.exchange_rate);
    let valueUsd = priceUsd != null && priceUsd > 0 ? balance * priceUsd : null;
    if (valueUsd != null && valueUsd > MAX_POSITION_USD) {
      priceUsd = null;
      valueUsd = null;
    }

    balances.push({
      assetId: getAddress(tokenAddr),
      symbol: t.symbol || "TOKEN",
      balance,
      locked: 0,
      priceUsd,
      valueUsd,
      image: t.icon_url ?? null,
    });
  }

  return { address: addr, balances };
}
