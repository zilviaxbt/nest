import { beforeEach, describe, expect, it, vi } from "vitest";
import { explorerClient } from "@/lib/explorer/client";
import { explorerGraphToNest } from "@/lib/explorer/graph-adapter";
import type { ExplorerGraphResponse } from "@/lib/explorer/types";
import { DEFAULT_FILTERS } from "./constants";
import { applyFilters, usdFilterSupport } from "./filters";
import { formatShare } from "./format";
import { mergeGraphs } from "./layout";
import { DEMO_WALLET, mockWalletGraph } from "./mock-data";
import { indexerExpandGraph, indexerHolders, indexerWalletMap } from "./nest-explorer-data";
import { holdingValueUsd, mergeWalletHoldings } from "./values";
import type { NestGraph } from "./types";
import { MAX_POSITION_USD } from "@/lib/prices/position-cap";

vi.mock("@/lib/explorer/client", () => ({ explorerClient: {
  getAddress: vi.fn(), addressGraph: vi.fn(), addressCounterparties: vi.fn(),
  addressTransfers: vi.fn(), addressTokens: vi.fn(), tokenHolders: vi.fn(), tokenBubbleMap: vi.fn(),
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
});
