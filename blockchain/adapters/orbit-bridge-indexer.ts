/**
 * Canonical Arbitrum Orbit bridge indexer for Ethereum ↔ Robinhood Chain.
 * Scans L1 Bridge/Inbox (native ETH deposits) and L2 gateways + ArbSys
 * (ERC-20 deposits/withdrawals, native ETH withdrawals) via eth_getLogs.
 */

import {
  createPublicClient,
  http,
  parseAbiItem,
  formatUnits,
  getAddress,
  type Address,
  type PublicClient,
} from "viem";
import type { BridgeGateway, BridgeTx } from "../interfaces/indexer-port";
import { fetchExplorerCoinPrice } from "@/lib/maps/explorer-maps";
import { fetchGeckoTerminalPrices } from "@/lib/prices/geckoterminal";

// ── Robinhood Orbit mainnet contracts ──────────────────────────────────

const L1_BRIDGE = "0xDf8755334ce7A73cCF6b581C02eA649AE3E864b3" as Address;
const L1_INBOX = "0x1A07cc4BD17E0118BdB54D70990D2158AbAD7a2D" as Address;

const L2_ERC20_GATEWAY = "0xfd9b17206278C16DdaacF6AC8f05dBf97EdCb31e" as Address;
const L2_CUSTOM_GATEWAY = "0x912285144fC0f6e89d3Ed16F5Ab72f87A1878959" as Address;
const L2_WETH_GATEWAY = "0x1D187C3E2dA52D72BC9C41e3AbA0fdFa6a7bF055" as Address;
const L2_GATEWAY_ROUTER = "0x1E324B9316138CA9a73F960213621AD1aaf01B89" as Address;
const ARB_SYS = "0x0000000000000000000000000000000000000064" as Address;

const NATIVE_ETH = "0x0000000000000000000000000000000000000000";
/** Arbitrum L1MessageType_ethDeposit */
const KIND_ETH_DEPOSIT = 12;

const L2_GATEWAYS: { address: Address; gateway: BridgeGateway }[] = [
  { address: L2_ERC20_GATEWAY, gateway: "erc20" },
  { address: L2_CUSTOM_GATEWAY, gateway: "custom" },
  { address: L2_WETH_GATEWAY, gateway: "weth" },
];

const STABLE_L1: Record<string, { symbol: string; decimals: number; usd: number }> = {
  "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48": { symbol: "USDC", decimals: 6, usd: 1 },
  "0xdac17f958d2ee523a2206206994597c13d831ec7": { symbol: "USDT", decimals: 6, usd: 1 },
  "0x6b175474e89094c44da98b954eedeac495271d0f": { symbol: "DAI", decimals: 18, usd: 1 },
  "0x4c9edd5852cd905f086c759e8383e09bff1e68b3": { symbol: "USDe", decimals: 18, usd: 1 },
};

const KNOWN_L1: Record<string, { symbol: string; decimals: number }> = {
  "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2": { symbol: "WETH", decimals: 18 },
  ...Object.fromEntries(
    Object.entries(STABLE_L1).map(([k, v]) => [k, { symbol: v.symbol, decimals: v.decimals }])
  ),
};

// ── Events ─────────────────────────────────────────────────────────────

const MESSAGE_DELIVERED = parseAbiItem(
  "event MessageDelivered(uint256 indexed messageIndex, bytes32 indexed beforeInboxAcc, address inbox, uint8 kind, address sender, bytes32 messageDataHash, uint256 baseFeeL1, uint64 timestamp)"
);

const INBOX_MESSAGE_DELIVERED = parseAbiItem(
  "event InboxMessageDelivered(uint256 indexed messageNum, bytes data)"
);

const DEPOSIT_FINALIZED = parseAbiItem(
  "event DepositFinalized(address indexed l1Token, address indexed _from, address indexed _to, uint256 _amount)"
);

const WITHDRAWAL_INITIATED = parseAbiItem(
  "event WithdrawalInitiated(address l1Token, address indexed _from, address indexed _to, uint256 indexed _l2ToL1Id, uint256 _exitNum, uint256 _amount)"
);

const L2_TO_L1_TX = parseAbiItem(
  "event L2ToL1Tx(address caller, address indexed destination, uint256 indexed hash, uint256 indexed position, uint256 arbBlockNum, uint256 ethBlockNum, uint256 timestamp, uint256 callvalue, bytes data)"
);

const ERC20_META_ABI = [
  {
    type: "function",
    name: "symbol",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "string" }],
  },
  {
    type: "function",
    name: "decimals",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "uint8" }],
  },
] as const;

const ROUTER_ABI = [
  {
    type: "function",
    name: "calculateL2TokenAddress",
    stateMutability: "view",
    inputs: [{ name: "l1Token", type: "address" }],
    outputs: [{ type: "address" }],
  },
] as const;

// ── Config / cache ─────────────────────────────────────────────────────

const L1_BLOCK_MS = 12_000;
const L2_BLOCK_MS = 250;
const CACHE_TTL_MS = 15_000;
/** Alchemy free tier caps eth_getLogs at 10 blocks on Ethereum. */
const DEFAULT_CHUNK_L1 = 10n;
const DEFAULT_CHUNK_L2 = 8_000n;
const MIN_CHUNK = 10n;

type CacheEntry = { at: number; txs: BridgeTx[]; sinceHours: number };

let cache: CacheEntry | null = null;

/**
 * Immutable-per-token lookups (ERC-20 metadata, L1→L2 address mapping), so
 * these never expire — but "never expires" and "never released" are different
 * things. Bounded here because the map is keyed by token and this chain has
 * 120k+ of them; without a cap a long-lived server accumulates every token it
 * has ever bridged. Oldest-inserted is evicted first, which is the right
 * eviction for a bridge feed dominated by recently-active tokens.
 */
const TOKEN_CACHE_MAX = 5000;
const tokenMetaCache = new Map<string, { symbol: string; decimals: number }>();
const l2TokenCache = new Map<string, Address | null>();

/** Trim a keyed cache back to `max`, dropping oldest-inserted entries. */
function trimCache(map: Map<string, unknown>, max: number): void {
  if (map.size <= max) return;
  let excess = map.size - max;
  for (const k of map.keys()) {
    if (excess-- <= 0) break;
    map.delete(k);
  }
}

export type OrbitBridgeIndexerConfig = {
  ethereumRpcUrl: string;
  robinhoodRpcUrl: string;
};

type RawRow = Omit<BridgeTx, "usdVolume" | "assetSymbol" | "decimals" | "l2TokenAddress"> & {
  assetSymbol?: string;
  decimals?: number;
  l2TokenAddress?: string;
  needsMeta?: boolean;
};

function clientFor(url: string): PublicClient {
  return createPublicClient({ transport: http(url, { timeout: 30_000 }) });
}

function checksum(addr: string): string {
  try {
    return getAddress(addr);
  } catch {
    return addr.toLowerCase();
  }
}

function decodeEthDepositData(data: `0x${string}`): { to: Address; amount: bigint } | null {
  const hex = data.startsWith("0x") ? data.slice(2) : data;
  // abi.encodePacked(address dest, uint256 amount) => 20 + 32 = 52 bytes
  if (hex.length < 104) return null;
  const to = `0x${hex.slice(0, 40)}` as Address;
  const amount = BigInt(`0x${hex.slice(40, 104)}`);
  return { to, amount };
}

function isAlchemyUrl(url: string): boolean {
  return /alchemy\.com/i.test(url);
}

async function fetchLogsChunked<T>(
  fetchChunk: (from: bigint, to: bigint) => Promise<T[]>,
  fromBlock: bigint,
  toBlock: bigint,
  chunkSize: bigint,
  label: string
): Promise<T[]> {
  const out: T[] = [];
  let from = fromBlock;
  const one = 1n;
  let size = chunkSize;
  while (from <= toBlock) {
    const to = from + size - one > toBlock ? toBlock : from + size - one;
    try {
      out.push(...(await fetchChunk(from, to)));
      from = to + one;
    } catch (e) {
      if (size > MIN_CHUNK) {
        size = size > MIN_CHUNK * 2n ? size / 2n : MIN_CHUNK;
        continue;
      }
      console.warn(
        `[orbit-bridge] getLogs failed ${label} ${from}-${to}:`,
        e instanceof Error ? e.message : e
      );
      from = to + one;
    }
  }
  return out;
}

type AlchemyTransfer = {
  hash?: string;
  from?: string;
  to?: string;
  value?: number | null;
  asset?: string | null;
  category?: string;
  blockNum?: string;
  uniqueId?: string;
  rawContract?: { value?: string | null; decimal?: string | null };
  metadata?: { blockTimestamp?: string };
};

/** Alchemy Transfers API — avoids eth_getLogs 10-block free-tier limit. */
async function alchemyAssetTransfers(
  rpcUrl: string,
  params: Record<string, unknown>
): Promise<AlchemyTransfer[]> {
  const out: AlchemyTransfer[] = [];
  let pageKey: string | undefined;
  for (let page = 0; page < 20; page++) {
    const body = {
      jsonrpc: "2.0",
      id: 1,
      method: "alchemy_getAssetTransfers",
      params: [{ ...params, ...(pageKey ? { pageKey } : {}) }],
    };
    const res = await fetch(rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      console.warn(`[orbit-bridge] alchemy_getAssetTransfers HTTP ${res.status}`);
      break;
    }
    const json = (await res.json()) as {
      result?: { transfers?: AlchemyTransfer[]; pageKey?: string };
      error?: { message?: string };
    };
    if (json.error) {
      console.warn("[orbit-bridge] alchemy_getAssetTransfers:", json.error.message);
      break;
    }
    const transfers = json.result?.transfers ?? [];
    out.push(...transfers);
    pageKey = json.result?.pageKey;
    if (!pageKey) break;
  }
  return out;
}

async function resolveFromBlock(
  client: PublicClient,
  latest: bigint,
  sinceHours: number,
  blockMs: number
): Promise<bigint> {
  const estimated = BigInt(Math.ceil((sinceHours * 3_600_000) / blockMs));
  let from = latest > estimated ? latest - estimated : 0n;
  // Clamp using tip timestamp — walk back if estimate was short
  try {
    const tip = await client.getBlock({ blockNumber: latest });
    const cutoff = BigInt(Math.floor(Date.now() / 1000) - sinceHours * 3600);
    if (tip.timestamp < cutoff) return from;
    // If tip is recent, binary-search a better from when estimate overshoots badly
    let lo = from;
    let hi = latest;
    for (let i = 0; i < 12 && hi - lo > 200n; i++) {
      const mid = (lo + hi) / 2n;
      const b = await client.getBlock({ blockNumber: mid });
      if (b.timestamp >= cutoff) hi = mid;
      else lo = mid;
    }
    from = hi > 0n ? hi - 1n : 0n;
  } catch {
    /* keep estimate */
  }
  return from;
}

async function blockTimestamps(
  client: PublicClient,
  blocks: bigint[]
): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  const unique = [...new Set(blocks.map(String))];
  const concurrency = 12;
  for (let i = 0; i < unique.length; i += concurrency) {
    const slice = unique.slice(i, i + concurrency);
    await Promise.all(
      slice.map(async (bn) => {
        try {
          const b = await client.getBlock({ blockNumber: BigInt(bn) });
          map.set(bn, Number(b.timestamp));
        } catch {
          /* ignore */
        }
      })
    );
  }
  return map;
}

async function readTokenMeta(
  client: PublicClient,
  token: Address
): Promise<{ symbol: string; decimals: number }> {
  const key = token.toLowerCase();
  const known = KNOWN_L1[key];
  if (known) return known;
  const cached = tokenMetaCache.get(key);
  if (cached) return cached;
  try {
    const [symbol, decimals] = await Promise.all([
      client.readContract({ address: token, abi: ERC20_META_ABI, functionName: "symbol" }),
      client.readContract({ address: token, abi: ERC20_META_ABI, functionName: "decimals" }),
    ]);
    const meta = {
      symbol: String(symbol || "TOKEN").slice(0, 16),
      decimals: Number(decimals),
    };
    tokenMetaCache.set(key, meta);
    trimCache(tokenMetaCache, TOKEN_CACHE_MAX);
    return meta;
  } catch {
    const fallback = { symbol: "TOKEN", decimals: 18 };
    tokenMetaCache.set(key, fallback);
    trimCache(tokenMetaCache, TOKEN_CACHE_MAX);
    return fallback;
  }
}

async function resolveL2Token(
  l2: PublicClient,
  l1Token: Address
): Promise<Address | undefined> {
  const key = l1Token.toLowerCase();
  if (l2TokenCache.has(key)) {
    const v = l2TokenCache.get(key);
    return v ?? undefined;
  }
  try {
    const addr = (await l2.readContract({
      address: L2_GATEWAY_ROUTER,
      abi: ROUTER_ABI,
      functionName: "calculateL2TokenAddress",
      args: [l1Token],
    })) as Address;
    const zero = NATIVE_ETH.toLowerCase();
    if (!addr || addr.toLowerCase() === zero) {
      l2TokenCache.set(key, null);
      trimCache(l2TokenCache, TOKEN_CACHE_MAX);
      return undefined;
    }
    l2TokenCache.set(key, addr);
    trimCache(l2TokenCache, TOKEN_CACHE_MAX);
    return addr;
  } catch {
    l2TokenCache.set(key, null);
    trimCache(l2TokenCache, TOKEN_CACHE_MAX);
    return undefined;
  }
}

async function fetchEthUsd(): Promise<number | null> {
  try {
    const nest = await fetchExplorerCoinPrice();
    if (nest != null && nest > 0) return nest;
  } catch {
    /* fall through */
  }
  try {
    const res = await fetch(
      "https://api.coingecko.com/api/v3/simple/price?ids=ethereum&vs_currencies=usd",
      { signal: AbortSignal.timeout(8_000), next: { revalidate: 60 } }
    );
    if (!res.ok) return null;
    const json = (await res.json()) as { ethereum?: { usd?: number } };
    const n = json.ethereum?.usd;
    return typeof n === "number" && n > 0 ? n : null;
  } catch {
    return null;
  }
}

async function fetchL1TokenPricesUsd(
  addresses: string[]
): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  const need: string[] = [];
  for (const a of addresses) {
    const key = a.toLowerCase();
    const stable = STABLE_L1[key];
    if (stable) {
      out[key] = stable.usd;
      continue;
    }
    if (key === NATIVE_ETH.toLowerCase() || key === "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2") {
      continue; // handled via ethUsd
    }
    need.push(key);
  }
  if (need.length === 0) return out;

  // CoinGecko ethereum contract prices (batched)
  const chunkSize = 40;
  for (let i = 0; i < need.length; i += chunkSize) {
    const chunk = need.slice(i, i + chunkSize);
    try {
      const url =
        `https://api.coingecko.com/api/v3/simple/token_price/ethereum` +
        `?contract_addresses=${chunk.join(",")}&vs_currencies=usd`;
      const res = await fetch(url, {
        signal: AbortSignal.timeout(10_000),
        next: { revalidate: 60 },
      });
      if (!res.ok) continue;
      const json = (await res.json()) as Record<string, { usd?: number }>;
      for (const [addr, row] of Object.entries(json)) {
        if (row?.usd != null && row.usd > 0) out[addr.toLowerCase()] = row.usd;
      }
    } catch {
      /* ignore */
    }
  }
  return out;
}

// ── Scanners ───────────────────────────────────────────────────────────

async function scanEthDepositsL1Alchemy(
  rpcUrl: string,
  fromBlock: bigint,
  toBlock: bigint
): Promise<RawRow[]> {
  const transfers = await alchemyAssetTransfers(rpcUrl, {
    fromBlock: `0x${fromBlock.toString(16)}`,
    toBlock: `0x${toBlock.toString(16)}`,
    toAddress: L1_INBOX,
    category: ["external"],
    withMetadata: true,
    excludeZeroValue: true,
    maxCount: "0x3e8",
  });

  const rows: RawRow[] = [];
  for (let i = 0; i < transfers.length; i++) {
    const t = transfers[i];
    if (!t.hash || !t.from) continue;
    if (t.asset && t.asset.toUpperCase() !== "ETH") continue;
    const raw = t.rawContract?.value;
    const amount =
      raw && raw !== "0x"
        ? BigInt(raw)
        : BigInt(Math.round((t.value ?? 0) * 1e18));
    if (amount <= 0n) continue;
    const bn = t.blockNum ? Number(BigInt(t.blockNum)) : 0;
    const createdAt = t.metadata?.blockTimestamp
      ? new Date(t.metadata.blockTimestamp).toISOString()
      : new Date().toISOString();
    const from = checksum(t.from);
    rows.push({
      id: `${t.hash}:eth-in-${i}`,
      txHash: t.hash,
      createdAt,
      direction: "in",
      assetAddress: NATIVE_ETH,
      assetSymbol: "ETH",
      decimals: 18,
      amount: Number(formatUnits(amount, 18)),
      amountRaw: amount.toString(),
      from,
      to: from, // dest defaults to sender for depositEth
      gateway: "inbox",
      observedOn: "l1",
      blockNumber: bn,
      logIndex: i,
      needsMeta: false,
    });
  }
  return rows;
}

async function scanEthDepositsL1Logs(
  l1: PublicClient,
  fromBlock: bigint,
  toBlock: bigint
): Promise<RawRow[]> {
  const msgLogs = await fetchLogsChunked(
    (from, to) =>
      l1.getLogs({
        address: L1_BRIDGE,
        event: MESSAGE_DELIVERED,
        fromBlock: from,
        toBlock: to,
      }),
    fromBlock,
    toBlock,
    DEFAULT_CHUNK_L1,
    "MessageDelivered"
  );

  const ethMsgs = msgLogs.filter(
    (l) => Number(l.args.kind ?? -1) === KIND_ETH_DEPOSIT
  );
  if (ethMsgs.length === 0) return [];

  const inboxLogs = await fetchLogsChunked(
    (from, to) =>
      l1.getLogs({
        address: L1_INBOX,
        event: INBOX_MESSAGE_DELIVERED,
        fromBlock: from,
        toBlock: to,
      }),
    fromBlock,
    toBlock,
    DEFAULT_CHUNK_L1,
    "InboxMessageDelivered"
  );

  const inboxByNum = new Map<string, (typeof inboxLogs)[number]>();
  for (const l of inboxLogs) {
    if (l.args.messageNum != null) inboxByNum.set(l.args.messageNum.toString(), l);
  }

  const blocks = ethMsgs
    .map((l) => l.blockNumber)
    .filter((b): b is bigint => b != null);
  const tsMap = await blockTimestamps(l1, blocks);

  const rows: RawRow[] = [];
  for (const log of ethMsgs) {
    const msgIndex = log.args.messageIndex;
    if (msgIndex == null || !log.transactionHash || log.blockNumber == null) continue;
    const inbox = inboxByNum.get(msgIndex.toString());
    const decoded = inbox?.args.data
      ? decodeEthDepositData(inbox.args.data as `0x${string}`)
      : null;
    const sender = log.args.sender ? checksum(log.args.sender) : NATIVE_ETH;
    const to = decoded ? checksum(decoded.to) : sender;
    const amount = decoded?.amount ?? 0n;
    const logIndex = log.logIndex ?? 0;
    const bn = Number(log.blockNumber);
    const ts = tsMap.get(String(log.blockNumber)) ?? Math.floor(Date.now() / 1000);
    rows.push({
      id: `${log.transactionHash}:${logIndex}`,
      txHash: log.transactionHash,
      createdAt: new Date(ts * 1000).toISOString(),
      direction: "in",
      assetAddress: NATIVE_ETH,
      assetSymbol: "ETH",
      decimals: 18,
      amount: Number(formatUnits(amount, 18)),
      amountRaw: amount.toString(),
      from: sender,
      to,
      gateway: "inbox",
      observedOn: "l1",
      blockNumber: bn,
      logIndex,
      needsMeta: false,
    });
  }
  return rows;
}

async function scanEthDepositsL1(
  l1: PublicClient,
  rpcUrl: string,
  fromBlock: bigint,
  toBlock: bigint
): Promise<RawRow[]> {
  if (isAlchemyUrl(rpcUrl)) {
    try {
      return await scanEthDepositsL1Alchemy(rpcUrl, fromBlock, toBlock);
    } catch (e) {
      console.warn(
        "[orbit-bridge] Alchemy transfers failed, falling back to getLogs:",
        e instanceof Error ? e.message : e
      );
    }
  }
  return scanEthDepositsL1Logs(l1, fromBlock, toBlock);
}

async function scanL2GatewayEvents(
  l2: PublicClient,
  fromBlock: bigint,
  toBlock: bigint
): Promise<RawRow[]> {
  const rows: RawRow[] = [];

  for (const { address, gateway } of L2_GATEWAYS) {
    const [deposits, withdrawals] = await Promise.all([
      fetchLogsChunked(
        (from, to) =>
          l2.getLogs({
            address,
            event: DEPOSIT_FINALIZED,
            fromBlock: from,
            toBlock: to,
          }),
        fromBlock,
        toBlock,
        DEFAULT_CHUNK_L2,
        `DepositFinalized:${gateway}`
      ),
      fetchLogsChunked(
        (from, to) =>
          l2.getLogs({
            address,
            event: WITHDRAWAL_INITIATED,
            fromBlock: from,
            toBlock: to,
          }),
        fromBlock,
        toBlock,
        DEFAULT_CHUNK_L2,
        `WithdrawalInitiated:${gateway}`
      ),
    ]);

    const blocks = [...deposits, ...withdrawals]
      .map((l) => l.blockNumber)
      .filter((b): b is bigint => b != null);
    const tsMap = await blockTimestamps(l2, blocks);

    for (const log of deposits) {
      const args = log.args;
      if (!args.l1Token || !log.transactionHash || log.blockNumber == null) continue;
      const amount = args._amount ?? 0n;
      const logIndex = log.logIndex ?? 0;
      const ts = tsMap.get(String(log.blockNumber)) ?? Math.floor(Date.now() / 1000);
      rows.push({
        id: `${log.transactionHash}:${logIndex}`,
        txHash: log.transactionHash,
        createdAt: new Date(ts * 1000).toISOString(),
        direction: "in",
        assetAddress: checksum(args.l1Token),
        amount: 0, // filled after meta
        amountRaw: amount.toString(),
        from: args._from ? checksum(args._from) : NATIVE_ETH,
        to: args._to ? checksum(args._to) : NATIVE_ETH,
        gateway,
        observedOn: "l2",
        blockNumber: Number(log.blockNumber),
        logIndex,
        needsMeta: true,
      });
    }

    for (const log of withdrawals) {
      const args = log.args;
      if (!args.l1Token || !log.transactionHash || log.blockNumber == null) continue;
      const amount = args._amount ?? 0n;
      const logIndex = log.logIndex ?? 0;
      const ts = tsMap.get(String(log.blockNumber)) ?? Math.floor(Date.now() / 1000);
      rows.push({
        id: `${log.transactionHash}:${logIndex}`,
        txHash: log.transactionHash,
        createdAt: new Date(ts * 1000).toISOString(),
        direction: "out",
        assetAddress: checksum(args.l1Token),
        amount: 0,
        amountRaw: amount.toString(),
        from: args._from ? checksum(args._from) : NATIVE_ETH,
        to: args._to ? checksum(args._to) : NATIVE_ETH,
        gateway,
        observedOn: "l2",
        blockNumber: Number(log.blockNumber),
        logIndex,
        needsMeta: true,
      });
    }
  }

  return rows;
}

async function scanEthWithdrawalsL2(
  l2: PublicClient,
  fromBlock: bigint,
  toBlock: bigint
): Promise<RawRow[]> {
  const logs = await fetchLogsChunked(
    (from, to) =>
      l2.getLogs({
        address: ARB_SYS,
        event: L2_TO_L1_TX,
        fromBlock: from,
        toBlock: to,
      }),
    fromBlock,
    toBlock,
    DEFAULT_CHUNK_L2,
    "L2ToL1Tx"
  );

  const ethOut = logs.filter((l) => (l.args.callvalue ?? 0n) > 0n);
  if (ethOut.length === 0) return [];

  const blocks = ethOut
    .map((l) => l.blockNumber)
    .filter((b): b is bigint => b != null);
  const tsMap = await blockTimestamps(l2, blocks);

  const rows: RawRow[] = [];
  for (const log of ethOut) {
    const args = log.args;
    if (!log.transactionHash || log.blockNumber == null) continue;
    const amount = args.callvalue ?? 0n;
    const logIndex = log.logIndex ?? 0;
    // Prefer event timestamp field when present
    const eventTs = args.timestamp != null ? Number(args.timestamp) : null;
    const ts =
      eventTs && eventTs > 0
        ? eventTs
        : (tsMap.get(String(log.blockNumber)) ?? Math.floor(Date.now() / 1000));
    rows.push({
      id: `${log.transactionHash}:${logIndex}`,
      txHash: log.transactionHash,
      createdAt: new Date(ts * 1000).toISOString(),
      direction: "out",
      assetAddress: NATIVE_ETH,
      assetSymbol: "ETH",
      decimals: 18,
      amount: Number(formatUnits(amount, 18)),
      amountRaw: amount.toString(),
      from: args.caller ? checksum(args.caller) : NATIVE_ETH,
      to: args.destination ? checksum(args.destination) : NATIVE_ETH,
      gateway: "arbsys",
      observedOn: "l2",
      blockNumber: Number(log.blockNumber),
      logIndex,
      needsMeta: false,
    });
  }
  return rows;
}

// ── Public API ─────────────────────────────────────────────────────────

export class OrbitBridgeIndexer {
  private readonly ethereumRpcUrl: string;
  private readonly robinhoodRpcUrl: string;

  constructor(config: OrbitBridgeIndexerConfig) {
    this.ethereumRpcUrl = config.ethereumRpcUrl;
    this.robinhoodRpcUrl = config.robinhoodRpcUrl;
  }

  async fetchBridgeTransactions(
    sinceHours = 24,
    limit = 100,
    direction?: "in" | "out"
  ): Promise<BridgeTx[]> {
    const hours = Math.min(Math.max(sinceHours, 1), 24);
    const now = Date.now();
    if (
      cache &&
      cache.sinceHours === hours &&
      now - cache.at < CACHE_TTL_MS
    ) {
      return this.slice(cache.txs, limit, direction);
    }

    if (!this.ethereumRpcUrl || !this.robinhoodRpcUrl) {
      console.warn("[orbit-bridge] Missing ETHEREUM_RPC_URL or ROBINHOOD_RPC_URL");
      return [];
    }

    const l1 = clientFor(this.ethereumRpcUrl);
    const l2 = clientFor(this.robinhoodRpcUrl);

    const [l1Latest, l2Latest] = await Promise.all([
      l1.getBlockNumber(),
      l2.getBlockNumber(),
    ]);

    const [l1From, l2From] = await Promise.all([
      resolveFromBlock(l1, l1Latest, hours, L1_BLOCK_MS),
      resolveFromBlock(l2, l2Latest, hours, L2_BLOCK_MS),
    ]);

    const [ethIn, gatewayRows, ethOut] = await Promise.all([
      scanEthDepositsL1(l1, this.ethereumRpcUrl, l1From, l1Latest),
      scanL2GatewayEvents(l2, l2From, l2Latest),
      scanEthWithdrawalsL2(l2, l2From, l2Latest),
    ]);

    const raw = [...ethIn, ...gatewayRows, ...ethOut];

    // Enrich ERC-20 metadata + L2 token addresses
    const uniqueL1 = [
      ...new Set(
        raw
          .filter((r) => r.needsMeta)
          .map((r) => r.assetAddress.toLowerCase())
      ),
    ] as Address[];

    const metaMap = new Map<string, { symbol: string; decimals: number }>();
    await Promise.all(
      uniqueL1.map(async (addr) => {
        const meta = await readTokenMeta(l1, getAddress(addr));
        metaMap.set(addr.toLowerCase(), meta);
      })
    );

    const l2Map = new Map<string, string>();
    await Promise.all(
      uniqueL1.map(async (addr) => {
        const l2Addr = await resolveL2Token(l2, getAddress(addr));
        if (l2Addr) l2Map.set(addr.toLowerCase(), l2Addr);
      })
    );

    for (const r of raw) {
      if (!r.needsMeta) continue;
      const meta = metaMap.get(r.assetAddress.toLowerCase()) ?? {
        symbol: "TOKEN",
        decimals: 18,
      };
      r.assetSymbol = meta.symbol;
      r.decimals = meta.decimals;
      r.amount = Number(formatUnits(BigInt(r.amountRaw), meta.decimals));
      const l2t = l2Map.get(r.assetAddress.toLowerCase());
      if (l2t) r.l2TokenAddress = checksum(l2t);
    }

    // Pricing
    const ethUsd = await fetchEthUsd();
    const l1PriceAddrs = raw
      .map((r) => r.assetAddress.toLowerCase())
      .filter((a) => a !== NATIVE_ETH.toLowerCase());
    const l1Prices = await fetchL1TokenPricesUsd(l1PriceAddrs);

    // GeckoTerminal fallback for L2-mapped tokens still missing price
    const missingL2 = raw
      .filter((r) => {
        const key = r.assetAddress.toLowerCase();
        if (key === NATIVE_ETH.toLowerCase()) return false;
        if (STABLE_L1[key]) return false;
        if (l1Prices[key] != null) return false;
        return !!r.l2TokenAddress;
      })
      .map((r) => r.l2TokenAddress!.toLowerCase());
    const gecko =
      missingL2.length > 0 ? await fetchGeckoTerminalPrices(missingL2) : {};

    const txs: BridgeTx[] = raw.map((r) => {
      const key = r.assetAddress.toLowerCase();
      let usd: number | null = null;
      if (key === NATIVE_ETH.toLowerCase() || r.assetSymbol === "WETH") {
        usd = ethUsd != null ? r.amount * ethUsd : null;
      } else if (STABLE_L1[key]) {
        usd = r.amount * STABLE_L1[key].usd;
      } else if (l1Prices[key] != null) {
        usd = r.amount * l1Prices[key];
      } else if (r.l2TokenAddress && gecko[r.l2TokenAddress.toLowerCase()] != null) {
        usd = r.amount * gecko[r.l2TokenAddress.toLowerCase()];
      }
      return {
        id: r.id,
        txHash: r.txHash,
        createdAt: r.createdAt,
        direction: r.direction,
        assetSymbol: r.assetSymbol ?? "TOKEN",
        assetAddress: r.assetAddress,
        l2TokenAddress: r.l2TokenAddress,
        amount: r.amount,
        amountRaw: r.amountRaw,
        decimals: r.decimals ?? 18,
        usdVolume: usd != null && Number.isFinite(usd) ? usd : null,
        from: r.from,
        to: r.to,
        gateway: r.gateway,
        observedOn: r.observedOn,
        blockNumber: r.blockNumber,
        logIndex: r.logIndex,
      };
    });

    txs.sort(
      (a, b) =>
        new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime() ||
        b.blockNumber - a.blockNumber ||
        b.logIndex - a.logIndex
    );

    // Dedupe by id
    const seen = new Set<string>();
    const deduped: BridgeTx[] = [];
    for (const t of txs) {
      if (seen.has(t.id)) continue;
      seen.add(t.id);
      deduped.push(t);
    }

    cache = { at: Date.now(), txs: deduped, sinceHours: hours };
    return this.slice(deduped, limit, direction);
  }

  private slice(
    txs: BridgeTx[],
    limit: number,
    direction?: "in" | "out"
  ): BridgeTx[] {
    const filtered = direction ? txs.filter((t) => t.direction === direction) : txs;
    return filtered.slice(0, Math.max(1, Math.min(limit, 500)));
  }
}

/** Test helper — clear in-memory caches. */
export function resetOrbitBridgeCache(): void {
  cache = null;
}
