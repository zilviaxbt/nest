/**
 * A USD bound only filters when the graph carries that USD field at all
 * (lib/maps/filters.ts skips it otherwise), and the indexer emits none today.
 * Pinned here: an input the graph cannot honour renders disabled with the
 * "No USD data" hint in place of a value, and one it can honour renders as before.
 */

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_FILTERS } from "@/lib/maps/constants";
import type { MapFilters, NestGraph } from "@/lib/maps/types";

import { FilterPanel } from "./FilterPanel";

const store = vi.hoisted(() => ({ graph: null as NestGraph | null, filters: null as MapFilters | null }));

vi.mock("@/lib/maps/hooks/useNestMapsStore", () => ({
  useNestMaps: () => ({
    filters: store.filters,
    graph: store.graph,
    settings: {},
    showFilters: true,
    showSettings: false,
    dispatch: () => {},
  }),
}));

const center = `0x${"1".repeat(40)}`;
const peer = `0x${"2".repeat(40)}`;

function graphWith(nodeUsd: number | null, edgeUsd: number | null): NestGraph {
  return {
    nodes: [
      { address: center, category: "wallet", isCenter: true, level: 0 },
      { address: peer, category: "wallet", level: 1, balanceUsd: nodeUsd },
    ],
    edges: [{ id: "e", source: center, target: peer, value: "0", txCount: 1, valueUsd: edgeUsd }],
    centerAddress: center,
    viewMode: "wallet",
    generatedAt: 0,
  };
}

/** Min balance, Max balance and Min transfer, in panel order. */
function usdInputs(): string[] {
  const html = renderToStaticMarkup(createElement(FilterPanel));
  return html.match(/<input[^>]*type="number"[^>]*>/g) ?? [];
}

beforeEach(() => {
  store.filters = { ...DEFAULT_FILTERS };
});

describe("FilterPanel USD inputs", () => {
  it("disables all three on an indexer-shaped graph with no USD values", () => {
    store.graph = graphWith(null, null);
    const inputs = usdInputs();
    expect(inputs).toHaveLength(3);
    for (const input of inputs) {
      expect(input).toContain("disabled");
      expect(input).toContain('placeholder="No USD data"');
    }
  });

  it("keeps an input usable when its field has data and parks a value typed for one that has none", () => {
    store.graph = graphWith(25, null);
    store.filters = { ...DEFAULT_FILTERS, minBalance: 10, minTransferValue: 50 };
    const [minBalance, maxBalance, minTransfer] = usdInputs();
    expect(minBalance).not.toContain("disabled");
    expect(minBalance).toContain('value="10"');
    expect(maxBalance).not.toContain("disabled");
    expect(maxBalance).toContain('placeholder="∞"');
    expect(minTransfer).toContain("disabled");
    expect(minTransfer).toContain('placeholder="No USD data"');
    expect(minTransfer).toContain('value=""');
  });
});
