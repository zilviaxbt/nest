"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useState,
  type ReactNode,
} from "react";
import {
  fetchGraphExpand,
  fetchNodeDetails,
  fetchSearchSuggestions,
  fetchTokenMap,
  fetchWalletMap,
} from "@/lib/maps/api";
import { DEFAULT_FILTERS, DEFAULT_SETTINGS } from "@/lib/maps/constants";
import { readStoredMapsSource, writeStoredMapsSource } from "@/lib/maps/data-source";
import { mergeGraphs } from "@/lib/maps/layout";
import { DEMO_WALLET } from "@/lib/maps/mock-data";
import type {
  InspectorTab,
  MapFilters,
  MapsDataSource,
  MapSettings,
  NestGraph,
  TokenDetails,
  ViewMode,
  WalletDetails,
} from "@/lib/maps/types";

/** In-memory graph cache keyed by `${source}:${viewMode}:${address}`. */
const graphCache = new Map<
  string,
  { graph: NestGraph; wallet?: WalletDetails; token?: TokenDetails }
>();

function cacheKey(source: MapsDataSource, viewMode: ViewMode, address: string) {
  return `${source}:${viewMode}:${address.toLowerCase()}`;
}

interface NestMapsState {
  viewMode: ViewMode;
  dataSource: MapsDataSource;
  centerAddress: string | null;
  graph: NestGraph | null;
  selectedAddress: string | null;
  hoveredAddress: string | null;
  walletDetails: WalletDetails | null;
  tokenDetails: TokenDetails | null;
  inspectorTab: InspectorTab;
  filters: MapFilters;
  settings: MapSettings;
  loading: boolean;
  expanding: boolean;
  error: string | null;
  sidebarWidth: number;
  timelineHeight: number;
  showFilters: boolean;
  showSettings: boolean;
  isFullscreen: boolean;
  /** Lowercased addresses hidden from the graph (client-side eye toggles). */
  hiddenAddresses: string[];
  /** Bundle cluster id currently highlighted on the graph. */
  highlightedBundleId: string | null;
}

type Action =
  | { type: "SET_VIEW_MODE"; mode: ViewMode }
  | { type: "SET_CENTER"; address: string }
  | { type: "LOAD_START" }
  | { type: "LOAD_SUCCESS"; graph: NestGraph; wallet?: WalletDetails; token?: TokenDetails }
  | { type: "LOAD_ERROR"; error: string }
  | { type: "SELECT_NODE"; address: string | null }
  | { type: "HOVER_NODE"; address: string | null }
  | { type: "SET_INSPECTOR_TAB"; tab: InspectorTab }
  | { type: "SET_FILTERS"; filters: Partial<MapFilters> }
  | { type: "SET_SETTINGS"; settings: Partial<MapSettings> }
  | { type: "EXPAND_START" }
  | { type: "EXPAND_SUCCESS"; graph: NestGraph }
  | { type: "EXPAND_ERROR" }
  | { type: "SET_SIDEBAR_WIDTH"; width: number }
  | { type: "SET_TIMELINE_HEIGHT"; height: number }
  | { type: "TOGGLE_FILTERS" }
  | { type: "TOGGLE_SETTINGS" }
  | { type: "TOGGLE_FULLSCREEN" }
  | { type: "SET_DATA_SOURCE"; source: MapsDataSource }
  | { type: "SET_NODE_DETAILS"; wallet?: WalletDetails; token?: TokenDetails }
  | { type: "TOGGLE_HIDE_NODE"; address: string }
  | { type: "SET_HIDDEN_NODES"; addresses: string[] }
  | { type: "HIGHLIGHT_BUNDLE"; bundleId: string | null };

const initialState: NestMapsState = {
  viewMode: "wallet",
  dataSource: "indexer",
  centerAddress: DEMO_WALLET,
  graph: null,
  selectedAddress: null,
  hoveredAddress: null,
  walletDetails: null,
  tokenDetails: null,
  inspectorTab: "overview",
  filters: { ...DEFAULT_FILTERS },
  settings: { ...DEFAULT_SETTINGS },
  loading: true,
  expanding: false,
  error: null,
  sidebarWidth: 380,
  timelineHeight: 160,
  showFilters: false,
  showSettings: false,
  isFullscreen: false,
  hiddenAddresses: [],
  highlightedBundleId: null,
};

function reducer(state: NestMapsState, action: Action): NestMapsState {
  switch (action.type) {
    case "SET_VIEW_MODE":
      return { ...state, viewMode: action.mode, inspectorTab: "overview" };
    case "SET_CENTER":
      return { ...state, centerAddress: action.address, selectedAddress: action.address };
    case "LOAD_START":
      return { ...state, loading: true, error: null };
    case "LOAD_SUCCESS":
      return {
        ...state,
        loading: false,
        graph: action.graph,
        walletDetails: action.wallet ?? null,
        tokenDetails: action.token ?? null,
        centerAddress: action.graph.centerAddress,
        selectedAddress: action.graph.centerAddress,
        hiddenAddresses: [],
        highlightedBundleId: null,
      };
    case "LOAD_ERROR":
      return { ...state, loading: false, error: action.error };
    case "SELECT_NODE":
      return { ...state, selectedAddress: action.address, inspectorTab: "overview" };
    case "HOVER_NODE":
      return { ...state, hoveredAddress: action.address };
    case "SET_INSPECTOR_TAB":
      return { ...state, inspectorTab: action.tab };
    case "SET_FILTERS":
      return { ...state, filters: { ...state.filters, ...action.filters } };
    case "SET_SETTINGS":
      return { ...state, settings: { ...state.settings, ...action.settings } };
    case "EXPAND_START":
      return { ...state, expanding: true };
    case "EXPAND_SUCCESS":
      return {
        ...state,
        expanding: false,
        graph: state.graph
          ? { ...state.graph, ...mergeGraphs(state.graph, action.graph), truncated: state.graph.truncated || action.graph.truncated }
          : action.graph,
      };
    case "EXPAND_ERROR":
      return { ...state, expanding: false };
    case "SET_SIDEBAR_WIDTH":
      return { ...state, sidebarWidth: action.width };
    case "SET_TIMELINE_HEIGHT":
      return { ...state, timelineHeight: action.height };
    case "TOGGLE_FILTERS":
      return { ...state, showFilters: !state.showFilters };
    case "TOGGLE_SETTINGS":
      return { ...state, showSettings: !state.showSettings };
    case "TOGGLE_FULLSCREEN":
      return { ...state, isFullscreen: !state.isFullscreen };
    case "SET_DATA_SOURCE":
      return {
        ...state,
        dataSource: action.source,
        graph: null,
        walletDetails: null,
        tokenDetails: null,
        error: null,
      };
    case "SET_NODE_DETAILS":
      return {
        ...state,
        walletDetails: action.wallet !== undefined ? action.wallet ?? null : state.walletDetails,
        tokenDetails: action.token !== undefined ? action.token ?? null : state.tokenDetails,
      };
    case "TOGGLE_HIDE_NODE": {
      const key = action.address.toLowerCase();
      const has = state.hiddenAddresses.includes(key);
      return {
        ...state,
        hiddenAddresses: has
          ? state.hiddenAddresses.filter((a) => a !== key)
          : [...state.hiddenAddresses, key],
      };
    }
    case "SET_HIDDEN_NODES":
      return {
        ...state,
        hiddenAddresses: action.addresses.map((a) => a.toLowerCase()),
      };
    case "HIGHLIGHT_BUNDLE":
      return { ...state, highlightedBundleId: action.bundleId };
    default:
      return state;
  }
}

interface NestMapsContextValue extends NestMapsState {
  loadGraph: (address: string, mode?: ViewMode) => Promise<void>;
  expandNode: (address: string) => Promise<void>;
  selectNode: (address: string | null) => void;
  refresh: () => Promise<void>;
  setDataSource: (source: MapsDataSource) => Promise<void>;
  openTokenView: (tokenAddressOrSymbol: string) => Promise<void>;
  /** False until client has read localStorage — avoids SSR hydration mismatch. */
  isSourceHydrated: boolean;
  dispatch: (action: Action) => void;
}

const NestMapsContext = createContext<NestMapsContextValue | null>(null);

export function NestMapsProvider({
  children,
  initialAddress,
  initialMode = "wallet",
}: {
  children: ReactNode;
  initialAddress?: string;
  initialMode?: ViewMode;
}) {
  const [state, dispatch] = useReducer(reducer, {
    ...initialState,
    viewMode: initialMode,
    centerAddress: initialAddress ?? DEMO_WALLET,
  });
  const [isSourceHydrated, setIsSourceHydrated] = useState(false);

  // Restore persisted data source after mount — never read localStorage during SSR.
  useEffect(() => {
    const stored = readStoredMapsSource();
    if (stored !== state.dataSource) {
      dispatch({ type: "SET_DATA_SOURCE", source: stored });
    }
    setIsSourceHydrated(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- run once on mount
  }, []);

  const loadGraph = useCallback(
    async (address: string, mode?: ViewMode, source?: MapsDataSource) => {
      const viewMode = mode ?? state.viewMode;
      const dataSource = source ?? state.dataSource;
      const key = cacheKey(dataSource, viewMode, address);
      dispatch({ type: "SET_CENTER", address });
      dispatch({ type: "LOAD_START" });

      try {
        if (graphCache.has(key)) {
          const cached = graphCache.get(key)!;
          dispatch({
            type: "LOAD_SUCCESS",
            graph: cached.graph,
            wallet: cached.wallet,
            token: cached.token,
          });
          return;
        }

        if (viewMode === "wallet") {
          const data = await fetchWalletMap(address, dataSource, state.settings.timeRange);
          graphCache.set(key, { graph: data.graph, wallet: data.wallet });
          dispatch({
            type: "LOAD_SUCCESS",
            graph: data.graph,
            wallet: data.wallet,
          });
        } else {
          const data = await fetchTokenMap(address, dataSource, state.settings.timeRange);
          graphCache.set(key, { graph: data.graph, token: data.token });
          dispatch({
            type: "LOAD_SUCCESS",
            graph: data.graph,
            token: data.token,
          });
        }
      } catch (e) {
        dispatch({
          type: "LOAD_ERROR",
          error: e instanceof Error ? e.message : "Failed to load graph",
        });
      }
    },
    [state.viewMode, state.dataSource, state.settings.timeRange],
  );

  const expandNode = useCallback(
    async (address: string) => {
      if (!state.graph) return;
      dispatch({ type: "EXPAND_START" });
      try {
        const { graph } = await fetchGraphExpand(
          {
            address,
            viewMode: address.toLowerCase() === state.graph.centerAddress.toLowerCase() ? state.viewMode : "wallet",
            timeRange: state.settings.timeRange,
          },
          state.dataSource,
        );
        dispatch({ type: "EXPAND_SUCCESS", graph });
      } catch {
        dispatch({ type: "EXPAND_ERROR" });
      }
    },
    [state.graph, state.viewMode, state.dataSource, state.settings.timeRange],
  );

  const selectNode = useCallback(
    async (address: string | null) => {
      dispatch({ type: "SELECT_NODE", address });
      if (!address) return;
      try {
        const details = await fetchNodeDetails(address, state.dataSource);
        dispatch({
          type: "SET_NODE_DETAILS",
          wallet: details.wallet,
          token: details.token,
        });
      } catch {
        /* inspector falls back to graph node data */
      }
    },
    [state.dataSource],
  );

  const refresh = useCallback(async () => {
    if (!state.centerAddress) return;
    graphCache.delete(cacheKey(state.dataSource, state.viewMode, state.centerAddress));
    await loadGraph(state.centerAddress, state.viewMode, state.dataSource);
  }, [state.centerAddress, state.viewMode, state.dataSource, loadGraph]);

  const setDataSource = useCallback(
    async (source: MapsDataSource) => {
      if (source === state.dataSource) return;
      writeStoredMapsSource(source);
      graphCache.clear();
      dispatch({ type: "SET_DATA_SOURCE", source });
      if (state.centerAddress) {
        await loadGraph(state.centerAddress, state.viewMode, source);
      }
    },
    [state.dataSource, state.centerAddress, state.viewMode, loadGraph],
  );

  const openTokenView = useCallback(
    async (tokenAddressOrSymbol: string) => {
      let address = tokenAddressOrSymbol.trim();
      if (!/^0x[a-fA-F0-9]{40}$/.test(address)) {
        const lower = address.toLowerCase();
        const fromGraph = state.graph?.edges.find(
          (e) =>
            e.tokenSymbol?.toLowerCase() === lower && e.tokenAddress &&
            /^0x[a-fA-F0-9]{40}$/.test(e.tokenAddress),
        )?.tokenAddress;
        if (fromGraph) {
          address = fromGraph;
        } else {
          const { suggestions } = await fetchSearchSuggestions(address, state.dataSource);
          const match = suggestions.find(
            (s) =>
              s.type === "token" &&
              (s.symbol?.toLowerCase() === lower ||
                s.display.toLowerCase().includes(lower)),
          );
          if (!match?.address) return;
          address = match.address;
        }
      }

      dispatch({ type: "SET_VIEW_MODE", mode: "token" });
      dispatch({ type: "SET_INSPECTOR_TAB", tab: "overview" });
      await loadGraph(address, "token", state.dataSource);
    },
    [state.dataSource, state.graph, loadGraph],
  );

  const value = useMemo(
    () => ({
      ...state,
      loadGraph,
      expandNode,
      selectNode,
      refresh,
      setDataSource,
      openTokenView,
      isSourceHydrated,
      dispatch,
    }),
    [state, loadGraph, expandNode, selectNode, refresh, setDataSource, openTokenView, isSourceHydrated],
  );

  return (
    <NestMapsContext.Provider value={value}>
      {children}
    </NestMapsContext.Provider>
  );
}

export function useNestMaps() {
  const ctx = useContext(NestMapsContext);
  if (!ctx) throw new Error("useNestMaps must be used within NestMapsProvider");
  return ctx;
}

export { DEMO_WALLET };
