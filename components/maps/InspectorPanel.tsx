"use client";

import { useNestMaps } from "@/lib/maps/hooks/useNestMapsStore";
import type { InspectorTab } from "@/lib/maps/types";
import { cn } from "@/lib/utils";
import { BundlingPanel } from "./BundlingPanel";
import { HoldersList } from "./HoldersList";
import { NodeDetails } from "./NodeDetails";
import { TokenDetailsPanel } from "./TokenDetails";
import { WalletDetailsPanel } from "./WalletDetails";

const WALLET_TABS: { id: InspectorTab; label: string }[] = [
  { id: "overview", label: "Overview" },
  { id: "portfolio", label: "Nestfolio" },
  { id: "transfers", label: "Transfers" },
  { id: "counterparties", label: "Counterparties" },
  { id: "labels", label: "Labels" },
  { id: "activity", label: "Activity" },
];

const TOKEN_TABS: { id: InspectorTab; label: string }[] = [
  { id: "overview", label: "Overview" },
  { id: "holders", label: "Holders" },
  { id: "bundling", label: "Bundling" },
  { id: "distribution", label: "Distribution" },
  { id: "supply", label: "Supply" },
  { id: "liquidity", label: "Liquidity" },
  { id: "deployer", label: "Deployer" },
  { id: "pair", label: "Pair" },
  { id: "transfers", label: "Transfers" },
];

export function InspectorPanel({ width }: { width: number }) {
  const { viewMode, selectedAddress, inspectorTab, dispatch, graph, tokenDetails } =
    useNestMaps();
  const tabs = viewMode === "wallet" ? WALLET_TABS : TOKEN_TABS;

  const selectedNode = graph?.nodes.find(
    (n) => n.address.toLowerCase() === selectedAddress?.toLowerCase(),
  );

  const showHoldersList =
    viewMode === "token" && (inspectorTab === "holders" || inspectorTab === "distribution");
  const showBundling = viewMode === "token" && inspectorTab === "bundling";

  return (
    <aside
      style={{ width }}
      className="flex shrink-0 flex-col border-l border-border bg-card"
    >
      <div className="border-b border-border px-4 py-3">
        <h2 className="terminal-title">
          {viewMode === "token" ? "Contract inspector" : "Address inspector"}
        </h2>
        <p className="mt-1 text-[10px] text-muted-foreground">
          {selectedAddress
            ? viewMode === "token" && tokenDetails
              ? `${tokenDetails.symbol} · entity details`
              : "Entity details & relationships"
            : "Select a node to inspect"}
        </p>
      </div>

      {selectedAddress && (
        <div className="flex gap-1 overflow-x-auto border-b border-border px-2 py-2 scrollbar-none">
          {tabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => dispatch({ type: "SET_INSPECTOR_TAB", tab: tab.id })}
              className={cn(
                "h-7 shrink-0 rounded px-2.5 text-[11px] font-medium transition-colors duration-150",
                inspectorTab === tab.id
                  ? "bg-secondary text-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {tab.label}
            </button>
          ))}
        </div>
      )}

      <div className="flex-1 overflow-y-auto p-4">
        {!selectedAddress ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-center text-muted-foreground">
            <svg className="h-10 w-10 opacity-30" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
              <circle cx="12" cy="12" r="10" />
              <path d="M12 16v-4M12 8h.01" />
            </svg>
            <p className="text-xs">Click any node in the graph to view details</p>
          </div>
        ) : showHoldersList ? (
          <HoldersList />
        ) : showBundling ? (
          <BundlingPanel />
        ) : (
          <>
            <NodeDetails node={selectedNode} address={selectedAddress} />
            {viewMode === "wallet" ? (
              <WalletDetailsPanel tab={inspectorTab} />
            ) : (
              <TokenDetailsPanel tab={inspectorTab} />
            )}
          </>
        )}
      </div>
    </aside>
  );
}
