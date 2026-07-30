import {
  createPublicClient,
  http,
  parseAbiItem,
  type Address,
  type PublicClient,
} from "viem";
import type { Launch } from "../types/launch";
import { fetchTokenLogosFromChain } from "@/lib/token-logo";

const TOKEN_LAUNCHED = parseAbiItem(
  "event TokenLaunched(address indexed token, address indexed deployer, address indexed dexFactory, address pairToken, address pool, uint256 dexId, uint256 launchConfigId, uint256 positionId, uint256 restrictionsEndBlock, uint256 initialBuyAmount)"
);

type TokenLaunchedLog = {
  args: {
    token?: Address;
    deployer?: Address;
    pool?: Address;
    pairToken?: Address;
    restrictionsEndBlock?: bigint;
    initialBuyAmount?: bigint;
  };
  blockNumber: bigint | null;
  transactionHash: `0x${string}` | null;
};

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
    name: "name",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "string" }],
  },
] as const;

const ERC20_BALANCE_ABI = [
  {
    type: "function",
    name: "balanceOf",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ type: "uint256" }],
  },
] as const;

export type NoxaLaunchConfig = {
  rpcUrl: string;
  factoryAddress: Address;
  wrappedNative: Address;
  /** Robinhood graduation target per NOXA docs */
  graduationTargetEth: number;
  launchpadBaseUrl: string;
  /** How far back to scan for TokenLaunched (blocks) */
  lookbackBlocks: number;
  /** Max launches to return after enrichment */
  limit: number;
  /** eth_getLogs chunk size (RPC may reject large ranges) */
  chunkSize: number;
};

type RawLaunch = {
  token: Address;
  deployer: Address;
  pool: Address;
  pairToken: Address;
  blockNumber: bigint;
  txHash: `0x${string}`;
  restrictionsEndBlock: bigint;
  initialBuyAmount: bigint;
};

type DsPairLite = {
  pairAddress?: string;
  priceUsd?: string;
  marketCap?: number;
  fdv?: number;
  volume?: { h24?: number };
  liquidity?: { usd?: number; quote?: number };
  info?: { imageUrl?: string };
  baseToken?: { symbol?: string; name?: string; address?: string };
};

const GECKO_BASE = "https://api.geckoterminal.com/api/v2";
const DS_BASE = "https://api.dexscreener.com";

function defaultClient(rpcUrl: string): PublicClient {
  return createPublicClient({ transport: http(rpcUrl) });
}

async function fetchLogsChunked(
  client: PublicClient,
  factory: Address,
  fromBlock: bigint,
  toBlock: bigint,
  chunkSize: bigint
): Promise<TokenLaunchedLog[]> {
  const out: TokenLaunchedLog[] = [];
  let from = fromBlock;
  const one = BigInt(1);
  while (from <= toBlock) {
    const to = from + chunkSize - one > toBlock ? toBlock : from + chunkSize - one;
    try {
      const logs = (await client.getLogs({
        address: factory,
        event: TOKEN_LAUNCHED,
        fromBlock: from,
        toBlock: to,
      })) as TokenLaunchedLog[];
      out.push(...logs);
    } catch (e) {
      // Halve chunk on RPC rejection
      if (chunkSize > BigInt(2000)) {
        const half = chunkSize / BigInt(2);
        const left = await fetchLogsChunked(client, factory, from, from + half - one, half);
        const right = await fetchLogsChunked(client, factory, from + half, to, half);
        out.push(...left, ...right);
      } else {
        console.warn(
          `[noxa-launches] getLogs failed ${from}-${to}:`,
          e instanceof Error ? e.message : e
        );
      }
    }
    from = to + one;
  }
  return out;
}

/** Walk backward with large probes until TokenLaunched activity is found. */
async function findNewestLaunchBlock(
  client: PublicClient,
  factory: Address,
  latest: bigint,
  floor: bigint
): Promise<bigint | null> {
  const probe = BigInt(80_000);
  const one = BigInt(1);
  const zero = BigInt(0);
  let end = latest;
  while (end >= floor) {
    const start = end > probe ? end - probe + one : floor;
    try {
      const logs = (await client.getLogs({
        address: factory,
        event: TOKEN_LAUNCHED,
        fromBlock: start,
        toBlock: end,
      })) as TokenLaunchedLog[];
      if (logs.length) {
        let max = logs[0].blockNumber ?? zero;
        for (const l of logs) {
          if (l.blockNumber != null && l.blockNumber > max) max = l.blockNumber;
        }
        return max;
      }
    } catch {
      // Fall back to smaller chunks for this window
      const logs = await fetchLogsChunked(client, factory, start, end, BigInt(10_000));
      if (logs.length) {
        let max = logs[0].blockNumber ?? zero;
        for (const l of logs) {
          if (l.blockNumber != null && l.blockNumber > max) max = l.blockNumber;
        }
        return max;
      }
    }
    if (start === floor) break;
    end = start - one;
  }
  return null;
}

function decodeLog(log: TokenLaunchedLog): RawLaunch | null {
  const args = log.args;
  if (!args?.token || !args.deployer || !args.pool || !log.blockNumber || !log.transactionHash) {
    return null;
  }
  return {
    token: args.token,
    deployer: args.deployer,
    pool: args.pool,
    pairToken: args.pairToken ?? ("0x0000000000000000000000000000000000000000" as Address),
    blockNumber: log.blockNumber,
    txHash: log.transactionHash,
    restrictionsEndBlock: args.restrictionsEndBlock ?? BigInt(0),
    initialBuyAmount: args.initialBuyAmount ?? BigInt(0),
  };
}

async function erc20Meta(
  client: PublicClient,
  token: Address
): Promise<{ symbol: string; name: string }> {
  try {
    const [symbol, name] = await Promise.all([
      client.readContract({ address: token, abi: ERC20_META_ABI, functionName: "symbol" }),
      client.readContract({ address: token, abi: ERC20_META_ABI, functionName: "name" }),
    ]);
    return { symbol: String(symbol), name: String(name) };
  } catch {
    return { symbol: "TOKEN", name: "Unknown" };
  }
}

async function wethBalanceEth(
  client: PublicClient,
  weth: Address,
  pool: Address
): Promise<number | null> {
  try {
    const bal = await client.readContract({
      address: weth,
      abi: ERC20_BALANCE_ABI,
      functionName: "balanceOf",
      args: [pool],
    });
    return Number(bal) / 1e18;
  } catch {
    return null;
  }
}

async function dexPairsForTokens(
  chainId: string,
  tokens: string[]
): Promise<Map<string, DsPairLite>> {
  const map = new Map<string, DsPairLite>();
  const chunk = 30;
  for (let i = 0; i < tokens.length; i += chunk) {
    const batch = tokens.slice(i, i + chunk);
    try {
      const res = await fetch(
        `${DS_BASE}/tokens/v1/${chainId}/${batch.join(",")}`,
        { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(12_000) }
      );
      if (!res.ok) continue;
      const pairs = (await res.json()) as DsPairLite[];
      if (!Array.isArray(pairs)) continue;
      for (const p of pairs) {
        const addr = p.baseToken?.address?.toLowerCase();
        if (!addr) continue;
        const prev = map.get(addr);
        const vol = p.volume?.h24 ?? 0;
        const prevVol = prev?.volume?.h24 ?? 0;
        if (!prev || vol >= prevVol) map.set(addr, p);
      }
    } catch (e) {
      console.warn("[noxa-launches] DexScreener enrich failed:", e);
    }
  }
  return map;
}

type GeckoNewPool = {
  id: string;
  attributes?: {
    name?: string;
    address?: string;
    pool_created_at?: string;
    base_token_price_usd?: string;
    fdv_usd?: string;
    market_cap_usd?: string;
    reserve_in_usd?: string;
    volume_usd?: { h24?: string };
  };
  relationships?: {
    base_token?: { data?: { id?: string } };
    quote_token?: { data?: { id?: string } };
  };
};

function tokenFromGeckoId(id: string | undefined, network: string): string | null {
  if (!id) return null;
  const prefix = `${network}_`;
  if (id.toLowerCase().startsWith(prefix.toLowerCase())) {
    return id.slice(prefix.length);
  }
  const parts = id.split("_");
  return parts.length >= 2 ? parts.slice(1).join("_") : null;
}

/**
 * Fetch recent NOXA Fun TokenLaunched events and map them into Launch DTOs.
 * Optionally merges GeckoTerminal new_pools so brand-new non-indexed pairs still appear.
 */
export async function fetchNoxaLaunches(
  config: NoxaLaunchConfig,
  opts?: { chainId?: string; includeGeckoNewPools?: boolean }
): Promise<Launch[]> {
  const client = defaultClient(config.rpcUrl);
  const latest = await client.getBlockNumber();
  const floor =
    latest > BigInt(config.lookbackBlocks)
      ? latest - BigInt(config.lookbackBlocks)
      : BigInt(0);

  const newestBlock = await findNewestLaunchBlock(
    client,
    config.factoryAddress,
    latest,
    floor
  );

  const raw: RawLaunch[] = [];
  if (newestBlock != null) {
    // Collect a window ending at the newest launch (~150k blocks ≈ many launches)
    const collectSpan = BigInt(150_000);
    const one = BigInt(1);
    const start =
      newestBlock > collectSpan ? newestBlock - collectSpan + one : floor;
    const logs = await fetchLogsChunked(
      client,
      config.factoryAddress,
      start,
      newestBlock,
      BigInt(config.chunkSize)
    );
    for (const log of logs) {
      const d = decodeLog(log);
      if (d) raw.push(d);
    }
  }

  raw.sort((a, b) => (a.blockNumber < b.blockNumber ? 1 : -1));
  const unique = new Map<string, RawLaunch>();
  for (const r of raw) {
    const key = r.token.toLowerCase();
    if (!unique.has(key)) unique.set(key, r);
  }
  const selected = [...unique.values()].slice(0, config.limit);

  // Timestamps for selected blocks
  const blockTs = new Map<string, number>();
  await Promise.all(
    selected.map(async (r) => {
      try {
        const b = await client.getBlock({ blockNumber: r.blockNumber });
        blockTs.set(r.blockNumber.toString(), Number(b.timestamp));
      } catch {
        /* ignore */
      }
    })
  );

  const chainId = opts?.chainId ?? "robinhood";
  const dsMap = await dexPairsForTokens(
    chainId,
    selected.map((r) => r.token)
  );

  const logoMap = await fetchTokenLogosFromChain(
    config.rpcUrl,
    selected.map((r) => r.token),
    { client }
  );

  const launches: Launch[] = await Promise.all(
    selected.map(async (r) => {
      const meta = await erc20Meta(client, r.token);
      const ds = dsMap.get(r.token.toLowerCase());
      const wethInPool =
        (await wethBalanceEth(client, config.wrappedNative, r.pool)) ??
        (ds?.liquidity?.quote != null ? Number(ds.liquidity.quote) : null);

      const target = config.graduationTargetEth;
      const progressPct =
        wethInPool != null && target > 0
          ? Math.max(0, Math.min(100, (wethInPool / target) * 100))
          : null;
      const graduated = progressPct != null && progressPct >= 100;
      const ts = blockTs.get(r.blockNumber.toString());
      const createdAt = ts ? new Date(ts * 1000).toISOString() : null;
      const symbol = ds?.baseToken?.symbol || meta.symbol;
      const name = ds?.baseToken?.name || meta.name;
      const priceUsd = ds?.priceUsd != null ? Number(ds.priceUsd) : null;
      const mcap = ds?.marketCap ?? ds?.fdv ?? null;
      const imageUrl =
        ds?.info?.imageUrl ?? logoMap.get(r.token.toLowerCase()) ?? null;
      const launchpadUrl = `${config.launchpadBaseUrl.replace(/\/$/, "")}/${r.token}`;

      return {
        vault_address: r.pool,
        sale_owner: r.deployer,
        sale_status: graduated ? "finished" : "ongoing",
        max_supply: null,
        selling_token_quantity: null,
        selling_token_collection: r.token,
        selling_token_category: "Token",
        selling_token_type: symbol,
        selling_token_instance: name,
        selling_token_additional_key: "none",
        native_token_collection: "WETH",
        native_token_category: "Token",
        native_token_type: "WETH",
        native_token_instance: null,
        native_token_additional_key: "none",
        native_token_quantity: wethInPool,
        last_block_number: Number(r.blockNumber),
        last_tx_number: r.txHash,
        created_at: createdAt,
        updated_at: createdAt,
        // passthrough enrichments for UI
        token_address: r.token,
        pool_address: r.pool,
        pair_token: r.pairToken,
        image_url: imageUrl,
        price_usd: priceUsd,
        market_cap_usd: mcap,
        volume_24h_usd: ds?.volume?.h24 ?? null,
        liquidity_usd: ds?.liquidity?.usd ?? null,
        graduation_target: target,
        graduation_progress: progressPct,
        launchpad_url: launchpadUrl,
        launch_source: "noxa",
        pair_href: `/pair/${r.pool}`,
      } as Launch;
    })
  );

  if (opts?.includeGeckoNewPools !== false) {
    const gecko = await fetchGeckoNewPoolsAsLaunches(config, chainId, new Set(launches.map((l) => String(l.token_address).toLowerCase())));
    // Prefer NOXA rows; append gecko-only new pairs
    const merged = [...launches];
    for (const g of gecko) {
      const addr = String(g.token_address ?? "").toLowerCase();
      if (!addr || merged.some((l) => String(l.token_address).toLowerCase() === addr)) continue;
      merged.push(g);
    }

    const geckoNeedLogo = merged
      .filter((l) => !(l as { image_url?: string | null }).image_url)
      .map((l) => (l as { token_address?: string }).token_address)
      .filter((a): a is string => !!a && /^0x[a-fA-F0-9]{40}$/.test(a));
    if (geckoNeedLogo.length) {
      const extraLogos = await fetchTokenLogosFromChain(config.rpcUrl, geckoNeedLogo as Address[], { client });
      for (const l of merged) {
        const addr = String((l as { token_address?: string }).token_address ?? "").toLowerCase();
        if ((l as { image_url?: string | null }).image_url || !addr) continue;
        const url = extraLogos.get(addr);
        if (url) (l as { image_url?: string }).image_url = url;
      }
    }

    merged.sort((a, b) => {
      const ta = a.created_at ? Date.parse(a.created_at) : 0;
      const tb = b.created_at ? Date.parse(b.created_at) : 0;
      return tb - ta;
    });
    return merged.slice(0, config.limit);
  }

  return launches;
}

async function fetchGeckoNewPoolsAsLaunches(
  config: NoxaLaunchConfig,
  network: string,
  skipTokens: Set<string>
): Promise<Launch[]> {
  try {
    const res = await fetch(`${GECKO_BASE}/networks/${network}/new_pools?page=1`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) return [];
    const json = (await res.json()) as { data?: GeckoNewPool[] };
    const pools = json.data ?? [];
    const out: Launch[] = [];

    for (const p of pools.slice(0, 24)) {
      const token = tokenFromGeckoId(p.relationships?.base_token?.data?.id, network);
      const pool = p.attributes?.address;
      if (!token || !pool) continue;
      if (!/^0x[a-fA-F0-9]{40}$/.test(token) || !/^0x[a-fA-F0-9]{40}$/.test(pool)) continue;
      if (skipTokens.has(token.toLowerCase())) continue;

      const nameAttr = p.attributes?.name ?? "TOKEN / WETH";
      const symbol = nameAttr.split("/")[0]?.trim() || "TOKEN";
      if (/^(WETH|ETH|USDG|USDC|USDT)$/i.test(symbol)) continue;
      const priceUsd =
        p.attributes?.base_token_price_usd != null
          ? Number(p.attributes.base_token_price_usd)
          : null;
      const mcap =
        p.attributes?.market_cap_usd != null
          ? Number(p.attributes.market_cap_usd)
          : p.attributes?.fdv_usd != null
            ? Number(p.attributes.fdv_usd)
            : null;
      const liq =
        p.attributes?.reserve_in_usd != null ? Number(p.attributes.reserve_in_usd) : null;
      const vol =
        p.attributes?.volume_usd?.h24 != null ? Number(p.attributes.volume_usd.h24) : null;
      const createdAt = p.attributes?.pool_created_at ?? null;

      // Rough ETH-in-pool proxy from USD reserve (no ETH price here) — leave null for progress
      out.push({
        vault_address: pool,
        sale_owner: null,
        sale_status: "ongoing",
        selling_token_collection: token,
        selling_token_category: "Token",
        selling_token_type: symbol,
        selling_token_instance: symbol,
        selling_token_additional_key: "none",
        native_token_quantity: null,
        created_at: createdAt,
        updated_at: createdAt,
        token_address: token,
        pool_address: pool,
        image_url: null,
        price_usd: priceUsd,
        market_cap_usd: mcap,
        volume_24h_usd: vol,
        liquidity_usd: liq,
        graduation_target: config.graduationTargetEth,
        graduation_progress: null,
        launchpad_url: config.launchpadBaseUrl,
        launch_source: "new_pool",
        pair_href: `/pair/${pool}`,
      } as Launch);
    }
    return out;
  } catch (e) {
    console.warn("[noxa-launches] Gecko new_pools failed:", e);
    return [];
  }
}
