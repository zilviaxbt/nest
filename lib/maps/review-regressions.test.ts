import { beforeEach, describe, expect, it, vi } from "vitest";
import { explorerClient } from "@/lib/explorer/client";
import { explorerGraphToNest } from "@/lib/explorer/graph-adapter";
import type { ExplorerGraphResponse } from "@/lib/explorer/types";
import { DEFAULT_FILTERS } from "./constants";
import { applyFilters } from "./filters";
import { formatShare } from "./format";
import { mergeGraphs } from "./layout";
import { indexerExpandGraph, indexerHolders, indexerWalletMap } from "./nest-explorer-data";
import { holdingValueUsd, mergeWalletHoldings } from "./values";
import type { NestGraph } from "./types";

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

  it("numeric bounds exclude unknown values and always retain the center", () => {
    const result = explorerGraphToNest(graph(root, [holder]));
    expect(applyFilters(result, { ...DEFAULT_FILTERS, minBalance: 0 }, new Set()).nodes.map(n => n.address)).toEqual([root]);
    expect(applyFilters(result, { ...DEFAULT_FILTERS, maxBalance: 100 }, new Set()).nodes.map(n => n.address)).toEqual([root]);
    expect(applyFilters(result, { ...DEFAULT_FILTERS, minTransferValue: 0 }, new Set()).edges).toHaveLength(0);
    const empty = graph(root, [holder]);
    empty.nodes[1]!.metrics = { balanceUsd: "" };
    empty.edges[0]!.valueUsd = "";
    expect(explorerGraphToNest(empty).nodes[1]?.balanceUsd).toBeNull();
    expect(explorerGraphToNest(empty).edges[0]?.valueUsd).toBeNull();
    const tokenRoot = { ...result, nodes: result.nodes.map(n => n.isCenter ? { ...n, category: "token_contract" as const } : n) };
    expect(applyFilters(tokenRoot, { ...DEFAULT_FILTERS, excludeContracts: true }, new Set()).nodes[0]?.address).toBe(root);
  });

  it("expands token holders through address graphs and honors depth two", async () => {
    vi.mocked(explorerClient.tokenBubbleMap).mockResolvedValue(graph(root, [holder], true));
    vi.mocked(explorerClient.addressGraph).mockResolvedValue(graph(holder, [next]));
    const one = await indexerExpandGraph(root, "token", 1);
    expect(one.nodes.map(n => n.address)).toEqual([root, holder]);
    expect(explorerClient.addressGraph).not.toHaveBeenCalled();
    const two = await indexerExpandGraph(root, "token", 2);
    expect(explorerClient.addressGraph).toHaveBeenCalledWith(holder, "all", 24);
    expect(two.nodes.find(n => n.address === next)).toMatchObject({ level: 2, isCenter: false });
    expect(two.nodes.filter(n => n.isCenter)).toHaveLength(1);
    expect(explorerClient.tokenBubbleMap).toHaveBeenCalledTimes(2);
    vi.mocked(explorerClient.addressGraph).mockResolvedValue(null);
    expect((await indexerExpandGraph(root, "token", 2)).truncated).toBe(true);
  });

  it("bounds depth fan-out and preserves levels across three hops", async () => {
    let active = 0, peak = 0;
    vi.mocked(explorerClient.addressGraph).mockImplementation(async center => {
      active++; peak = Math.max(peak, active);
      await Promise.resolve();
      active--;
      const index = Number(BigInt(center));
      return graph(center, Array.from({ length: 12 }, (_, i) => addr(index * 20 + i + 1)));
    });
    const result = await indexerExpandGraph(root, "wallet", 3);
    expect(vi.mocked(explorerClient.addressGraph).mock.calls.length).toBeLessThanOrEqual(13);
    expect(peak).toBeLessThanOrEqual(3);
    expect(result.nodes.length).toBeLessThanOrEqual(80);
    expect(result.truncated).toBe(true);
    expect(result.nodes.every(n => (n.level ?? 99) <= 3)).toBe(true);
  });

  it("loads a third hop when depth three is requested", async () => {
    vi.mocked(explorerClient.addressGraph).mockImplementation(async center => graph(center,
      center === root ? [holder] : center === holder ? [next] : [addr(4)]));
    const result = await indexerExpandGraph(root, "wallet", 3);
    expect(result.nodes.find(n => n.address === addr(4))?.level).toBe(3);
    expect(explorerClient.addressGraph).toHaveBeenCalledTimes(3);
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
