/**
 * Nest Maps — real data from OUR indexed backend (`NEST_API_URL` /explorer/*).
 *
 * This is the production data path for `?source=indexer`. It reuses the same
 * explorer graph contract + `explorerGraphToNest` adapter that powers the
 * in-explorer bubble maps, so `/nestmaps` renders the identical indexed graph
 * (top holders + inter-holder funding edges for tokens; counterparty graph for
 * wallets) instead of mock/Blockscout data.
 *
 * Server-only: `explorerClient` reads `NEST_API_URL` (a server env var). These
 * functions must only be called from route handlers / server components.
 *
 * Export names mirror the `/api/maps/*` route contract (`indexer*` handlers).
 */
import { explorerClient } from "@/lib/explorer/client";
import { finiteUsd, holdingValueUsd } from "./values";
import {
  entityToCategory,
  explorerBundlesToNest,
  explorerGraphToNest,
} from "@/lib/explorer/graph-adapter";
import type {
  Counterparty,
  HolderRow,
  LabelDto,
  TransferDto,
} from "@/lib/explorer/types";
import type {
  CounterpartySummary,
  HolderRecord,
  LabelType,
  NestGraph,
  NestLabel,
  NestNode,
  SearchSuggestion,
  TokenDetails,
  TokenHolding,
  TokenMapResponse,
  TransferRecord,
  ViewMode,
  WalletDetails,
  WalletMapResponse,
} from "./types";

const BURN = "0x000000000000000000000000000000000000dead";

/** Backend timestamps are unix SECONDS; Nest Maps uses unix MILLISECONDS. */
function msFromSec(ts: number | null | undefined): number {
  return ts != null && Number.isFinite(ts) ? ts * 1000 : Date.now();
}

/** Convert a wei-scale integer string to a human number (best-effort display). */
function weiToNum(wei: string | null | undefined, decimals = 18): number {
  if (!wei) return 0;
  try {
    const bi = BigInt(wei);
    const base = 10n ** BigInt(Math.max(0, Math.min(decimals, 36)));
    return Number(bi / base) + Number(bi % base) / Number(base);
  } catch {
    const n = Number(wei) / 10 ** decimals;
    return Number.isFinite(n) ? n : 0;
  }
}

/** Best-effort map from backend label DTOs to the Nest Maps label taxonomy. */
function toLabelTypes(labels: LabelDto[] | undefined, address?: string): LabelType[] {
  const out = new Set<LabelType>();
  for (const l of labels ?? []) {
    const c = `${l.category ?? ""} ${l.name ?? ""}`.toLowerCase();
    if (/pool|pair|\blp\b/.test(c)) out.add("liquidity_pair");
    else if (c.includes("router") || c.includes("factory")) out.add("robinhood_router");
    else if (c.includes("bridge")) out.add("bridge");
    else if (c.includes("exchange") || c.includes("cex") || c.includes("dex")) out.add("exchange");
    else if (c.includes("burn")) out.add("burn");
    else if (c.includes("deployer")) out.add("deployer");
    else if (c.includes("treasury")) out.add("treasury");
    else if (c.includes("team")) out.add("team");
    else if (c.includes("multisig")) out.add("multisig");
    else if (c.includes("contract")) out.add("contract");
  }
  if (address && address.toLowerCase() === BURN) out.add("burn");
  return [...out];
}

function directionFor(from: string, to: string, center: string): "in" | "out" | undefined {
  const c = center.toLowerCase();
  if (from.toLowerCase() === c) return "out";
  if (to.toLowerCase() === c) return "in";
  return undefined;
}

function transferDtoToRecord(t: TransferDto, center: string, i: number): TransferRecord {
  return {
    id: `tr-${i}-${t.txHash}-${t.logIndex}`,
    hash: t.txHash,
    from: t.from,
    to: t.to,
    tokenAddress: t.token,
    tokenSymbol: t.symbol ?? undefined,
    value: t.amount,
    timestamp: msFromSec(t.ts),
    direction: directionFor(t.from, t.to, center),
  };
}

function counterpartyToSummary(c: Counterparty): CounterpartySummary {
  return {
    address: c.address,
    txCount: c.interactions,
    totalVolume: "0",
    totalVolumeUsd: null,
    inbound: c.received,
    outbound: c.sent,
    lastSeen: msFromSec(c.lastTs),
    labels: toLabelTypes(c.entity?.labels, c.address),
    nickname: c.entity?.displayName ?? undefined,
  };
}

/** The backend sends a holder's share as a percent; Maps uses a 0–1 fraction. */
function shareFraction(h: HolderRow): number | null {
  return h.share != null && Number.isFinite(h.share) ? h.share / 100 : null;
}

function holderRowToRecord(h: HolderRow): HolderRecord {
  return {
    address: h.address,
    balance: h.balance,
    share: shareFraction(h) ?? 0,
    labels: toLabelTypes(h.entity?.labels, h.address),
    nickname: h.entity?.displayName ?? undefined,
  };
}

/**
 * Put bubble-map holders on the Holders list's footing. The bubble map sends
 * each holder's percent of the sampled top holders' combined balance, while the
 * list (like the no-bubble fallback) gives share of supply, so one holder read
 * 50% in the inspector and 5% in the list. A holder the list has takes the
 * list's share, and the rest are scaled by the ratio the listed ones imply
 * (sampled total over supply). Node size and "Hide small holders" read the same
 * field. With no listed holder on the map, the shares stay as sent.
 */
function withListedShares(graph: NestGraph, rows: HolderRow[]): NestGraph {
  const listed = new Map<string, number>();
  for (const h of rows) {
    const share = shareFraction(h);
    if (share != null) listed.set(h.address.toLowerCase(), share);
  }
  let listedTotal = 0;
  let sampledTotal = 0;
  for (const n of graph.nodes) {
    const share = listed.get(n.address.toLowerCase());
    if (share == null || n.holderShare == null) continue;
    listedTotal += share;
    sampledTotal += n.holderShare;
  }
  if (!(sampledTotal > 0)) return graph;
  const ratio = listedTotal / sampledTotal;
  return {
    ...graph,
    nodes: graph.nodes.map((n) =>
      n.holderShare == null
        ? n
        : { ...n, holderShare: listed.get(n.address.toLowerCase()) ?? n.holderShare * ratio },
    ),
  };
}

/** Minimal single-node graph used when the backend has no relationships yet. */
function soloGraph(address: string, viewMode: ViewMode): NestGraph {
  return {
    nodes: [
      {
        address,
        category: viewMode === "token" ? "token_contract" : "wallet",
        isCenter: true,
        level: 0,
      },
    ],
    edges: [],
    centerAddress: address,
    viewMode,
    generatedAt: Date.now(),
  };
}

export async function indexerWalletMap(address: string): Promise<WalletMapResponse> {
  const [detail, graphResp, cpResp, transfersResp, tokensResp] = await Promise.all([
    explorerClient.getAddress(address),
    explorerClient.addressGraph(address, "all", 40),
    explorerClient.addressCounterparties(address, 25),
    explorerClient.addressTransfers(address, 30),
    explorerClient.addressTokens(address, 100),
  ]);

  const graph = graphResp && graphResp.nodes.length
    ? explorerGraphToNest(graphResp)
    : soloGraph(address, "wallet");

  const recentTransfers = (transfersResp?.items ?? []).map((t, i) =>
    transferDtoToRecord(t, address, i),
  );
  const counterparties = (cpResp?.items ?? []).map(counterpartyToSummary);
  const nativeNum = weiToNum(detail?.nativeBalance, 18);

  const tokensHeld: TokenHolding[] = [];
  if (nativeNum > 0) {
    tokensHeld.push({
      tokenAddress: "native",
      symbol: detail?.nativeSymbol ?? "ETH",
      name: detail?.nativeSymbol ?? "ETH",
      balance: String(nativeNum),
      balanceUsd: finiteUsd(detail?.nativeUsd),
      decimals: 18,
    });
  }
  for (const t of tokensResp?.tokens ?? []) {
    const dec = t.decimals ?? 18;
    const bal = weiToNum(t.balance, dec);
    if (!(bal > 0)) continue;
    tokensHeld.push({
      tokenAddress: t.tokenAddress,
      symbol: t.symbol,
      name: t.name,
      balance: String(bal),
      balanceUsd: holdingValueUsd(bal, t.priceUsd),
      priceUsd: finiteUsd(t.priceUsd),
      decimals: dec,
    });
  }

  const wallet: WalletDetails = {
    address,
    ens: null,
    nickname: detail?.displayName ?? undefined,
    labels: toLabelTypes(detail?.labels, address),
    tags: [],
    balance: String(nativeNum),
    balanceUsd: finiteUsd(detail?.nativeUsd),
    netWorthUsd: null,
    tokensHeld,
    recentTransfers,
    counterparties,
    txCount: detail?.transactionCount ?? recentTransfers.length,
    firstSeen: msFromSec(detail?.firstSeenTs),
    lastSeen: msFromSec(detail?.lastSeenTs),
    riskScore: null,
  };

  return { wallet, graph };
}

export async function indexerTokenMap(address: string): Promise<TokenMapResponse> {
  const [token, bubble, holdersResp, transfersResp] = await Promise.all([
    explorerClient.getToken(address),
    explorerClient.tokenBubbleMap(address, 60),
    explorerClient.tokenHolders(address, 50),
    explorerClient.tokenTransfers(address, 30),
  ]);

  const topHolders: HolderRecord[] = (holdersResp?.holders ?? []).map(holderRowToRecord);

  let graph: NestGraph;
  if (bubble && bubble.nodes.length) {
    graph = withListedShares(explorerGraphToNest(bubble), holdersResp?.holders ?? []);
  } else {
    // Fallback: build a radial holder graph (no inter-holder edges available yet).
    const centerNode: NestNode = {
      address,
      category: "token_contract",
      isCenter: true,
      level: 0,
      nickname: token?.symbol,
      labels: ["contract"],
    };
    graph = {
      nodes: [
        centerNode,
        ...topHolders.slice(0, 24).map((h) => ({
          address: h.address,
          category: (h.labels?.includes("contract") ? "token_contract" : "wallet") as NestNode["category"],
          level: 1,
          holderShare: h.share,
          labels: h.labels,
          nickname: h.nickname,
        })),
      ],
      edges: [],
      centerAddress: address,
      viewMode: "token",
      generatedAt: Date.now(),
    };
  }

  const mappedLabels = toLabelTypes(token?.labels, address);
  const bundles = explorerBundlesToNest(bubble?.bundles);
  const tokenDetails: TokenDetails = {
    address,
    symbol: token?.symbol ?? address.slice(2, 8).toUpperCase(),
    name: token?.name ?? "Unknown Token",
    decimals: token?.decimals ?? holdersResp?.decimals ?? 18,
    totalSupply: token?.totalSupply ?? holdersResp?.totalSupply ?? "0",
    holderCount: token?.holderCount ?? holdersResp?.holderCount ?? topHolders.length,
    labels: mappedLabels.length ? mappedLabels : ["contract"],
    deployer: token?.deployer ?? undefined,
    pairAddress: token?.pools?.[0]?.address,
    lpAddress: token?.pools?.[0]?.address,
    burnAddress: topHolders.find((h) => h.address.toLowerCase() === BURN)?.address,
    treasuryAddress: undefined,
    topHolders,
    liquidityUsd: null,
    recentTransfers: (transfersResp?.items ?? []).map((t, i) =>
      transferDtoToRecord(t, address, i),
    ),
    bundles,
  };

  return { token: tokenDetails, graph };
}

/**
 * One hop around `address`, in one backend call: a token expands through its
 * bubble map, anything else through its address graph. There is no multi-hop
 * walk on purpose: no UI asks for one, and every extra hop is another graph
 * call on the BFF's single shared backend rate-limit bucket.
 */
export async function indexerExpandGraph(
  address: string,
  viewMode: ViewMode,
): Promise<NestGraph> {
  if (viewMode === "token") {
    const bubble = await explorerClient.tokenBubbleMap(address, 40);
    return bubble && bubble.nodes.length
      ? explorerGraphToNest(bubble)
      : soloGraph(address, "token");
  }
  const g = await explorerClient.addressGraph(address, "all", 24);
  return g && g.nodes.length ? explorerGraphToNest(g) : soloGraph(address, "wallet");
}

export async function indexerSearchSuggestions(query: string): Promise<SearchSuggestion[]> {
  const q = query.trim();
  if (!q) return [];

  const resp = await explorerClient.search(q, 10);
  const out: SearchSuggestion[] = [];
  for (const r of resp?.results ?? []) {
    if (!r.address) continue;
    if (r.type === "token") {
      out.push({
        type: "token",
        address: r.address,
        symbol: r.symbol,
        display: r.symbol ? `${r.symbol}${r.name ? ` — ${r.name}` : ""}` : r.address,
        subtitle: r.address,
      });
    } else if (r.type === "address" || r.type === "contract" || r.type === "pool") {
      out.push({
        type: "wallet",
        address: r.address,
        display: r.displayName ?? r.address,
        subtitle: r.address,
      });
    }
  }
  return out.slice(0, 8);
}

export async function indexerLabels(addresses: string[]): Promise<NestLabel[]> {
  // Enrich the most relevant nodes with real labels/nicknames; bound the fan-out
  // so a large graph doesn't trigger a fetch storm. Remaining nodes fall back to
  // "unknown" (the graph already carries a category from the adapter).
  const CAP = 24;
  const head = addresses.slice(0, CAP);
  const enriched = await Promise.all(
    head.map(async (address): Promise<NestLabel> => {
      const detail = await explorerClient.getAddress(address);
      const labels = toLabelTypes(detail?.labels, address);
      return {
        address,
        labels: labels.length ? labels : (["unknown"] as LabelType[]),
        nickname: detail?.displayName ?? undefined,
      };
    }),
  );
  const tail: NestLabel[] = addresses.slice(CAP).map((address) => ({
    address,
    labels: address.toLowerCase() === BURN ? ["burn"] : (["unknown"] as LabelType[]),
  }));
  return [...enriched, ...tail];
}

export async function indexerNodeDetails(address: string) {
  const detail = await explorerClient.getAddress(address);
  const node: NestNode = {
    address,
    category: detail ? entityToCategory(detail.entityType) : "unknown",
    nickname: detail?.displayName ?? undefined,
    labels: toLabelTypes(detail?.labels, address),
  };

  if (detail?.entityType === "TOKEN") {
    const { token } = await indexerTokenMap(address);
    return { node, token };
  }

  const { wallet } = await indexerWalletMap(address);
  return { node, wallet };
}

export async function indexerTransfers(address: string, page = 0, pageSize = 25) {
  // The explorer transfers API is cursor-based; the maps UI pages by index, so
  // fetch a bounded window once and slice it.
  const resp = await explorerClient.addressTransfers(address, 200);
  const all = (resp?.items ?? []).map((t, i) => transferDtoToRecord(t, address, i));
  const start = page * pageSize;
  return {
    transfers: all.slice(start, start + pageSize),
    total: all.length,
    page,
    pageSize,
  };
}

export async function indexerHolders(tokenAddress: string, limit = 50) {
  const resp = await explorerClient.tokenHolders(tokenAddress, limit);
  const holders = (resp?.holders ?? []).map(holderRowToRecord);
  return {
    holders,
    total: resp?.holderCount ?? holders.length,
  };
}
