import { beforeEach, describe, expect, it, vi } from "vitest";
import { explorerClient } from "@/lib/explorer/client";
import { explorerGraphToNest } from "@/lib/explorer/graph-adapter";
import type { ExplorerGraphResponse } from "@/lib/explorer/types";
import { DEFAULT_FILTERS } from "./constants";
import { applyFilters, usdFilterSupport } from "./filters";
import { formatShare } from "./format";
import { mergeGraphs } from "./layout";
import { DEMO_WALLET, mockWalletGraph } from "./mock-data";
import { indexerExpandGraph, indexerHolders, indexerTokenMap, indexerWalletMap } from "./nest-explorer-data";
import { holdingValueUsd, mergeWalletHoldings } from "./values";
import type { NestGraph } from "./types";
import { MAX_POSITION_USD } from "@/lib/prices/position-cap";

vi.mock("@/lib/explorer/client", () => ({ explorerClient: {
  getAddress: vi.fn(), addressGraph: vi.fn(), addressCounterparties: vi.fn(),
  addressTransfers: vi.fn(), addressTokens: vi.fn(), tokenHolders: vi.fn(), tokenBubbleMap: vi.fn(),
  getToken: vi.fn(), tokenTransfers: vi.fn(),
} }));
const addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
const root = addr(1), holder = addr(2), next = addr(3);
function graph(center: string, neighbors: string[], token = false): ExplorerGraphResponse {
  const rootNode = { address: center, id: center, chainId: 4663, type: token ? "TOKEN" as const : "WALLET" as const };
  return { rootNode, nodes: [rootNode, ...neighbors.map(address => ({ address, id: address, chainId: 4663, type: "WALLET" as const }))],
    edges: neighbors.map(target => ({ id: `${center}:${target}`, source: center, target, direction: "OUTBOUND" as const,
      type: "NATIVE_TRANSFER" as const, transactionCount: 1 })), truncated: false, appliedFilters: {} };
}

beforeEach(() => { vi.resetAllMocks(); });

describe("Maps data review regressions", () => {
  it("values 2.5 tokens at $3 each as $7.50 and retains native holding USD", async () => {
    vi.mocked(explorerClient.getAddress).mockResolvedValue({ address: root, entityType: "WALLET", entitySubtype: null,
      displayName: null, labels: [], riskLevel: "LOW", isContract: false, nativeSymbol: "ETH",
      nativeBalance: "1000000000000000000", nativeUsd: 2000, firstSeenTs: null, lastSeenTs: null,
      transactionCount: 0, uniqueCounterparties: 0, createdContracts: 0, creation: null });
    vi.mocked(explorerClient.addressTokens).mockResolvedValue({ total: 1, tokens: [{ tokenAddress: holder,
      symbol: "USD", name: "Example", balance: "2500000", decimals: 6, priceUsd: 3, image: null }] });
    const { wallet } = await indexerWalletMap(root);
    expect(wallet.tokensHeld.find(t => t.tokenAddress === holder)).toMatchObject({ balance: "2.5", balanceUsd: 7.5, decimals: 6 });
    expect(wallet.balanceUsd).toBe(2000);
    expect(wallet.netWorthUsd).toBeNull();
    expect(holdingValueUsd(2.5, null)).toBeNull();
    expect(holdingValueUsd(2.5, Infinity)).toBeNull();
  });

  it("uses fresh matching quantities and holding USD while preserving indexed decimals", () => {
    const result = mergeWalletHoldings([{ tokenAddress: holder, symbol: "OLD", name: "Example", balance: "99", balanceUsd: 3, decimals: 6 }],
      [{ assetId: holder.toUpperCase(), symbol: "USD", balance: 2.5, priceUsd: 3, valueUsd: 7.5 }]);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ balance: "2.5", balanceUsd: 7.5, decimals: 6, name: "Example" });
  });

  it("drops a token valuation past the WalletService position cap instead of showing a phantom whale", async () => {
    expect(MAX_POSITION_USD).toBe(5_000_000);
    expect(holdingValueUsd(1_000_000, 5)).toBe(5_000_000);
    expect(holdingValueUsd(1_000_000, 6)).toBeNull();
    // Indexed fallback: a dust-pool spot price times a large balance (1e9 tokens at $0.01).
    vi.mocked(explorerClient.addressTokens).mockResolvedValue({ total: 1, tokens: [{ tokenAddress: holder,
      symbol: "DUST", name: "Dust", balance: `1${"0".repeat(27)}`, decimals: 18, priceUsd: 0.01, image: null }] });
    const { wallet } = await indexerWalletMap(root);
    expect(wallet.tokensHeld.find(t => t.tokenAddress === holder)).toMatchObject({ balance: "1000000000", balanceUsd: null });
    // Live merge: a priced row without valueUsd goes through the same cap.
    expect(mergeWalletHoldings([], [{ assetId: holder, symbol: "DUST", balance: 1e9, priceUsd: 0.01 }])[0]?.balanceUsd).toBeNull();
  });

  it("does not keep stale valuation for an unpriced fresh balance or invent decimals", () => {
    const result = mergeWalletHoldings([{ tokenAddress: holder, symbol: "USD", name: "Example", balance: "99", balanceUsd: 30, decimals: 6 }],
      [{ assetId: holder, symbol: "USD", balance: 2.5 }, { assetId: next, symbol: "NEW", balance: 4 }]);
    expect(result.find(t => t.tokenAddress === holder)?.balanceUsd).toBeNull();
    expect(result.find(t => t.tokenAddress === next)?.decimals).toBeUndefined();
  });

  it("renders a backend five-percent holder share as five percent", async () => {
    vi.mocked(explorerClient.tokenHolders).mockResolvedValue({ holders: [{ address: holder, balance: "5", share: 5,
      entity: { address: holder, entityType: "WALLET", displayName: null, labels: [] } }], total: 1, totalSupply: "100", decimals: 0 });
    const result = await indexerHolders(root);
    expect(result.holders[0]!.share).toBe(0.05);
    expect(formatShare(result.holders[0]!.share)).toBe("5.00%");
  });

  it("preserves canonical bridge labels and known USD values for real filters", () => {
    const response = graph(root, [holder]);
    response.nodes[1]!.type = "BRIDGE";
    response.nodes[1]!.label = "Example Crossing";
    response.nodes[1]!.metrics = { balanceUsd: "25" };
    response.edges[0]!.valueUsd = "10";
    const result = explorerGraphToNest(response);
    const filtered = applyFilters(result, { ...DEFAULT_FILTERS, label: "bridge", minBalance: 20, maxBalance: 30, minTransferValue: 5 }, new Set());
    expect(filtered.nodes).toHaveLength(2);
    expect(filtered.edges).toHaveLength(1);
    expect(applyFilters(result, { ...DEFAULT_FILTERS, minBalance: 26 }, new Set()).nodes).toHaveLength(1);
    expect(applyFilters(result, { ...DEFAULT_FILTERS, maxBalance: 24 }, new Set()).nodes).toHaveLength(1);
    expect(applyFilters(result, { ...DEFAULT_FILTERS, minTransferValue: 11 }, new Set()).edges).toHaveLength(0);
  });

  it("skips USD bounds on a graph with no USD values and always retains the center", () => {
    // Indexer-shaped: the backend sets no node balanceUsd and no edge valueUsd.
    const result = explorerGraphToNest(graph(root, [holder]));
    expect(usdFilterSupport(result)).toEqual({ balance: false, transfer: false });
    const bounded = applyFilters(result, { ...DEFAULT_FILTERS, minBalance: 0, maxBalance: 100, minTransferValue: 0 }, new Set());
    expect(bounded.nodes).toEqual(result.nodes);
    expect(bounded.edges).toEqual(result.edges);
    // The center is always kept, so a priced center alone does not enable the balance bounds.
    const pricedCenter = graph(root, [holder]);
    pricedCenter.nodes[0]!.metrics = { balanceUsd: "5" };
    expect(usdFilterSupport(explorerGraphToNest(pricedCenter)).balance).toBe(false);
    const empty = graph(root, [holder]);
    empty.nodes[1]!.metrics = { balanceUsd: "" };
    empty.edges[0]!.valueUsd = "";
    expect(explorerGraphToNest(empty).nodes[1]?.balanceUsd).toBeNull();
    expect(explorerGraphToNest(empty).edges[0]?.valueUsd).toBeNull();
    const tokenRoot = { ...result, nodes: result.nodes.map(n => n.isCenter ? { ...n, category: "token_contract" as const } : n) };
    expect(applyFilters(tokenRoot, { ...DEFAULT_FILTERS, excludeContracts: true }, new Set()).nodes[0]?.address).toBe(root);
  });

  it("excludes unknown values once a graph carries USD data for the field", () => {
    const response = graph(root, [holder, next]);
    response.nodes[1]!.metrics = { balanceUsd: "25" };
    response.edges[0]!.valueUsd = "10";
    const result = explorerGraphToNest(response);
    expect(usdFilterSupport(result)).toEqual({ balance: true, transfer: true });
    expect(applyFilters(result, { ...DEFAULT_FILTERS, minBalance: 0 }, new Set()).nodes.map(n => n.address)).toEqual([root, holder]);
    expect(applyFilters(result, { ...DEFAULT_FILTERS, maxBalance: 100 }, new Set()).nodes.map(n => n.address)).toEqual([root, holder]);
    expect(applyFilters(result, { ...DEFAULT_FILTERS, minTransferValue: 0 }, new Set()).edges.map(e => e.target)).toEqual([holder]);
  });

  it("gates each USD field separately, so demo edges survive a Min transfer bound", () => {
    // Demo nodes carry balanceUsd, but no demo edge carries valueUsd.
    const demo = mockWalletGraph(DEMO_WALLET);
    expect(usdFilterSupport(demo)).toEqual({ balance: true, transfer: false });
    expect(applyFilters(demo, { ...DEFAULT_FILTERS, minTransferValue: 0 }, new Set()).edges).toHaveLength(demo.edges.length);
    const priced = applyFilters(demo, { ...DEFAULT_FILTERS, minBalance: 0 }, new Set()).nodes;
    expect(priced.every(n => n.isCenter || n.balanceUsd != null)).toBe(true);
    expect(priced.length).toBeLessThan(demo.nodes.length);
  });

  it("expands one hop with exactly one backend graph call and keeps the sample flag", async () => {
    vi.mocked(explorerClient.tokenBubbleMap).mockResolvedValue({ ...graph(root, [holder], true), truncated: true });
    const token = await indexerExpandGraph(root, "token");
    expect(token.nodes.map(n => n.address)).toEqual([root, holder]);
    expect(token).toMatchObject({ viewMode: "token", truncated: true });
    expect(explorerClient.tokenBubbleMap).toHaveBeenCalledTimes(1);
    expect(explorerClient.addressGraph).not.toHaveBeenCalled();
    vi.mocked(explorerClient.addressGraph).mockResolvedValue(graph(holder, [next]));
    const wallet = await indexerExpandGraph(holder, "wallet");
    expect(wallet.nodes.map(n => n.address)).toEqual([holder, next]);
    expect(explorerClient.addressGraph).toHaveBeenCalledTimes(1);
    expect(explorerClient.tokenBubbleMap).toHaveBeenCalledTimes(1);
  });

  it("merges a neighbor expansion at level two without changing the center", () => {
    const existing = explorerGraphToNest(graph(root, [holder]));
    const incoming = explorerGraphToNest(graph(holder, [next]));
    const merged = mergeGraphs(existing, incoming);
    expect(merged.nodes.find(n => n.address === next)?.level).toBe(2);
    expect(merged.nodes.filter(n => n.isCenter).map(n => n.address)).toEqual([root]);
    const filtered = applyFilters({ ...existing, ...merged } as NestGraph, { ...DEFAULT_FILTERS, directNeighborsOnly: true }, new Set());
    expect(filtered.nodes.map(n => n.address)).toEqual([root, holder]);
  });

  it("gives bubble-map holders the Holders list's share of supply, scaling the ones the list does not reach", async () => {
    // Supply 1,000,000. The bubble map samples three holders (50k, 50k, 25k) and sends each one's
    // percent of those 125k; the Holders list reaches the first two and sends percent of supply.
    const unlisted = addr(4);
    const bubble = graph(root, [holder, next, unlisted], true);
    bubble.nodes[1]!.metrics = { holderPercentage: 40 };
    bubble.nodes[2]!.metrics = { holderPercentage: 40 };
    bubble.nodes[3]!.metrics = { holderPercentage: 20 };
    vi.mocked(explorerClient.tokenBubbleMap).mockResolvedValue(bubble);
    const row = (address: string, balance: string, share: number) =>
      ({ address, balance, share, entity: { address, entityType: "WALLET" as const, displayName: null, labels: [] } });
    vi.mocked(explorerClient.tokenHolders).mockResolvedValue({ holders: [row(holder, "50000", 5), row(next, "50000", 5)],
      total: 2, totalSupply: "1000000", decimals: 0, holderCount: 3 });
    const { token, graph: map } = await indexerTokenMap(root);
    const share = (a: string) => map.nodes.find(n => n.address === a)?.holderShare;
    // The inspector's Share and the Holders list now read the same number for one holder.
    expect(formatShare(token.topHolders[0]!.share)).toBe("5.00%");
    expect(formatShare(share(holder))).toBe("5.00%");
    expect(share(next)).toBe(0.05);
    expect(share(unlisted)).toBeCloseTo(0.025, 12);
    expect(map.nodes.find(n => n.isCenter)?.holderShare).toBeUndefined();
    // With no Holders list to anchor them, the sampled shares stay as sent.
    vi.mocked(explorerClient.tokenHolders).mockResolvedValue(null);
    expect((await indexerTokenMap(root)).graph.nodes.find(n => n.address === holder)?.holderShare).toBe(0.4);
  });

  it("sorts a position past the value cap by its computed value while still showing no value", async () => {
    // Indexed: 20M USDC at $1 is past the cap, so it shows no USD; 3,000 MEME at $0.001 shows $3.
    const usdc = holder, meme = next, dust = addr(4);
    vi.mocked(explorerClient.addressTokens).mockResolvedValue({ total: 2, tokens: [
      { tokenAddress: meme, symbol: "MEME", name: "Meme", balance: `3${"0".repeat(21)}`, decimals: 18, priceUsd: 0.001, image: null },
      { tokenAddress: usdc, symbol: "USDC", name: "USD Coin", balance: `2${"0".repeat(13)}`, decimals: 6, priceUsd: 1, image: null },
    ] });
    const { wallet } = await indexerWalletMap(root);
    expect(mergeWalletHoldings(wallet.tokensHeld, []).map(t => [t.symbol, t.balanceUsd])).toEqual([["USDC", null], ["MEME", 3]]);
    // Live: WalletService clears both the price and the value of a position past the cap, so the
    // indexed unit price still ranks it; a row priced nowhere still sinks below every valued one.
    const live = mergeWalletHoldings(wallet.tokensHeld, [
      { assetId: usdc, symbol: "USDC", balance: 20_000_000, priceUsd: null, valueUsd: null },
      { assetId: meme, symbol: "MEME", balance: 3000, priceUsd: 0.001, valueUsd: 3 },
      { assetId: dust, symbol: "DUST", balance: 1e12, priceUsd: null, valueUsd: null },
    ]);
    expect(live.map(t => [t.symbol, t.balanceUsd])).toEqual([["USDC", null], ["MEME", 3], ["DUST", null]]);
  });

  it("skips Hide small holders on a graph whose nodes carry no holder share or USD balance", () => {
    // Indexer address graph: the backend sends neither, so the toggle used to hide every counterparty.
    const wallet = explorerGraphToNest(graph(root, [holder, next]));
    expect(applyFilters(wallet, { ...DEFAULT_FILTERS, hideSmallHolders: true }, new Set()).nodes).toEqual(wallet.nodes);
    // Where the data exists the 0.5% cut stands, and a node of unknown size is still dropped.
    const bubble = graph(root, [holder, next, addr(4)], true);
    bubble.nodes[1]!.metrics = { holderPercentage: 1 };
    bubble.nodes[2]!.metrics = { holderPercentage: 0.4 };
    const filtered = applyFilters(explorerGraphToNest(bubble), { ...DEFAULT_FILTERS, hideSmallHolders: true }, new Set());
    expect(filtered.nodes.map(n => n.address)).toEqual([root, holder]);
  });

  it("lets the Label filter's Unknown option keep the nodes that carry no label", () => {
    const response = graph(root, [holder, next]);
    response.nodes[2]!.type = "BRIDGE";
    const result = explorerGraphToNest(response);
    // The adapter still gives an unlabeled wallet no label, so the inspector shows no "Unknown" chip.
    expect(result.nodes[1]?.labels).toEqual([]);
    expect(applyFilters(result, { ...DEFAULT_FILTERS, label: "unknown" }, new Set()).nodes.map(n => n.address)).toEqual([root, holder]);
    expect(applyFilters(result, { ...DEFAULT_FILTERS, label: "bridge" }, new Set()).nodes.map(n => n.address)).toEqual([root, next]);
  });
});
