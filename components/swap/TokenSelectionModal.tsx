"use client";

import { useEffect, useMemo, useState } from "react";
import { isAddress } from "viem";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { usePoolsData } from "@/lib/hooks/usePoolsData";
import { useTokenImages } from "@/lib/token-image-cache";
import { knownTokenLogo, ETH_LOGO } from "@/lib/known-token-logos";
import { NATIVE_TOKEN_ADDRESS, ETHEREUM_CHAIN_ID, ROBINHOOD_CHAIN_ID } from "@/lib/swap/constants";
import { useWalletBalances } from "@/lib/swap/hooks/useWalletBalances";
import type { Pool } from "@/lib/types";
import { NetworkTabs, ALL_NETWORKS } from "./NetworkTabs";
import { TokenSearchInput } from "./TokenSearchInput";
import { TokenList, tokenChoiceKey, type TokenChoice } from "./TokenList";
import { TokenLogo } from "./TokenLogoWithChainBadge";

const SWAP_CHAIN_IDS = [ROBINHOOD_CHAIN_ID, ETHEREUM_CHAIN_ID];

const NATIVE_ETH_CHOICE = (chainId: number): TokenChoice => ({
  chainId,
  address: NATIVE_TOKEN_ADDRESS,
  symbol: "ETH",
  name: "Ether",
  logoUrl: ETH_LOGO,
  verified: true,
});

function poolTokenChoices(pools: Pool[]): TokenChoice[] {
  const seen = new Set<string>([NATIVE_TOKEN_ADDRESS]);
  const out: TokenChoice[] = [];
  for (const p of pools) {
    for (const side of [0, 1] as const) {
      const address = side === 0 ? p.token0_asset_id : p.token1_asset_id;
      const symbol = side === 0 ? p.token0 : p.token1;
      const image = side === 0 ? p.token0_image : p.token1_image;
      if (!address || !isAddress(address)) continue;
      const key = address.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        chainId: ROBINHOOD_CHAIN_ID,
        address,
        symbol: symbol || "TOKEN",
        name: symbol || "Token",
        logoUrl: image ?? knownTokenLogo(address, symbol),
      });
    }
  }
  return out;
}

interface SearchToken {
  asset_id: string;
  asset_address?: string | null;
  asset_type?: string | null;
  asset_collection?: string | null;
  asset_image?: string | null;
}

/**
 * Familiar token-selection modal: network tabs (All networks / per chain),
 * search (name / symbol / pasted address), a popular row, and a token list
 * with balances. When a wallet is connected, everything it holds on any
 * supported EVM chain floats to the top — the "All networks" tab is the
 * wallet-first view and the default landing tab for connected users.
 */
export function TokenSelectionModal({
  open,
  onClose,
  initialChainId,
  selectedKey,
  address,
  onSelect,
}: {
  open: boolean;
  onClose: () => void;
  initialChainId: number;
  selectedKey?: string;
  address: string | null;
  onSelect: (chainId: number, tokenAddress: string) => void;
}) {
  const [activeChain, setActiveChain] = useState<number>(initialChainId);
  const [query, setQuery] = useState("");
  const [searchResults, setSearchResults] = useState<TokenChoice[]>([]);
  const [searching, setSearching] = useState(false);

  const { pools, loading: poolsLoading } = usePoolsData(100);
  const { getBalance, getPriceUsd, holdings } = useWalletBalances(address, {
    includeEthereum: true,
  });

  // Reset transient state whenever the modal (re)opens. Connected wallets
  // land on the wallet-first "All networks" view; guests land on the chain
  // the widget side is currently set to.
  useEffect(() => {
    if (open) {
      setActiveChain(address ? ALL_NETWORKS : initialChainId);
      setQuery("");
      setSearchResults([]);
    }
  }, [open, initialChainId, address]);

  const robinhoodBase = useMemo(() => {
    return [NATIVE_ETH_CHOICE(ROBINHOOD_CHAIN_ID), ...poolTokenChoices(pools)];
  }, [pools]);

  // Everything the wallet holds, as selectable choices (already USD-sorted).
  const heldChoices = useMemo<TokenChoice[]>(
    () =>
      holdings.map((h) => ({
        chainId: h.chainId,
        address: h.assetId === "native" ? NATIVE_TOKEN_ADDRESS : h.assetId,
        symbol: h.symbol,
        name: h.symbol,
        logoUrl:
          h.image ??
          (h.assetId === "native"
            ? ETH_LOGO
            : knownTokenLogo(h.assetId, h.symbol)),
      })),
    [holdings]
  );

  // Enrich Robinhood logos from the shared token-image cache.
  const imageIds = useMemo(
    () =>
      [...robinhoodBase, ...heldChoices.filter((t) => t.chainId === ROBINHOOD_CHAIN_ID)]
        .filter((t) => !t.logoUrl && t.address !== NATIVE_TOKEN_ADDRESS)
        .map((t) => t.address),
    [robinhoodBase, heldChoices]
  );
  const images = useTokenImages(imageIds);

  // Debounced Robinhood search against the existing screener endpoint.
  useEffect(() => {
    const q = query.trim();
    const robinhoodVisible =
      activeChain === ROBINHOOD_CHAIN_ID || activeChain === ALL_NETWORKS;
    if (!open || !robinhoodVisible || q.length < 1 || isAddress(q)) {
      setSearchResults([]);
      setSearching(false);
      return;
    }
    const controller = new AbortController();
    setSearching(true);
    const timer = setTimeout(() => {
      fetch(`/api/search?q=${encodeURIComponent(q)}`, { signal: controller.signal })
        .then((r) => (r.ok ? r.json() : { tokens: [] }))
        .then((data: { tokens?: SearchToken[] }) => {
          const mapped: TokenChoice[] = (data.tokens ?? [])
            .filter((t) => t.asset_address && isAddress(t.asset_address))
            .map((t) => ({
              chainId: ROBINHOOD_CHAIN_ID,
              address: t.asset_address as string,
              symbol: t.asset_type || "TOKEN",
              name: t.asset_collection || t.asset_type || "Token",
              logoUrl: t.asset_image ?? knownTokenLogo(t.asset_address, t.asset_type),
            }));
          setSearchResults(mapped);
        })
        .catch(() => {
          /* ignore aborts/errors; keep prior results empty */
        })
        .finally(() => {
          if (!controller.signal.aborted) setSearching(false);
        });
    }, 250);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [query, activeChain, open]);

  const withLogos = (list: TokenChoice[]): TokenChoice[] =>
    list.map((t) =>
      t.logoUrl ? t : { ...t, logoUrl: images[t.address]?.image ?? t.logoUrl }
    );

  const displayed = useMemo<TokenChoice[]>(() => {
    const q = query.trim().toLowerCase();
    // A pasted address imports on the tab's chain; on "All networks" it is
    // ambiguous, so offer it once per chain (rows carry a chain badge).
    const importChains =
      activeChain === ALL_NETWORKS ? SWAP_CHAIN_IDS : [activeChain];
    const pasted = isAddress(query.trim())
      ? importChains.map(
          (chainId) =>
            ({
              chainId,
              address: query.trim(),
              symbol: `${query.trim().slice(0, 6)}…${query.trim().slice(-4)}`,
              name: "Imported token",
            }) as TokenChoice
        )
      : [];

    const matches = (t: TokenChoice) =>
      t.symbol.toLowerCase().includes(q) ||
      t.name.toLowerCase().includes(q) ||
      t.address.toLowerCase().includes(q);

    const held = withLogos(
      heldChoices.filter(
        (t) => activeChain === ALL_NETWORKS || t.chainId === activeChain
      )
    );

    if (activeChain === ETHEREUM_CHAIN_ID) {
      const base = dedupe([...held, NATIVE_ETH_CHOICE(ETHEREUM_CHAIN_ID)]);
      return dedupe([...pasted, ...(q ? base.filter(matches) : base)]);
    }

    const robinhood = withLogos(robinhoodBase);
    const base =
      activeChain === ALL_NETWORKS
        ? dedupe([...held, NATIVE_ETH_CHOICE(ETHEREUM_CHAIN_ID), ...robinhood])
        : dedupe([...held, ...robinhood]);
    if (!q) return base;
    return dedupe([...pasted, ...withLogos(searchResults), ...base.filter(matches)]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, activeChain, robinhoodBase, heldChoices, searchResults, images]);

  const popular = useMemo(() => withLogos(robinhoodBase).slice(0, 5), [robinhoodBase, images]); // eslint-disable-line react-hooks/exhaustive-deps

  const tokenRefOf = (t: TokenChoice) => ({
    chainId: t.chainId,
    address: t.address,
    isNative: t.address.toLowerCase() === NATIVE_TOKEN_ADDRESS,
    symbol: t.symbol,
    name: t.name,
    decimals: 18,
  });

  const balanceFor = (t: TokenChoice): number | undefined => getBalance(tokenRefOf(t));

  const usdFor = (t: TokenChoice): number | undefined => {
    const bal = getBalance(tokenRefOf(t));
    const price = getPriceUsd(tokenRefOf(t));
    if (bal === undefined || price === undefined) return undefined;
    return bal * price;
  };

  // Float tokens the wallet holds to the top of the list (by USD value when a
  // price is known, otherwise by raw balance). A pasted-address import stays
  // pinned first; everything else keeps its pool-ranked order. Stable sort.
  const sortedDisplayed = useMemo(() => {
    const pastedPinned = isAddress(query.trim());
    const scored = displayed.map((t, i) => {
      const bal = getBalance(tokenRefOf(t)) ?? 0;
      const price = getPriceUsd(tokenRefOf(t));
      return {
        t,
        i,
        pinned: pastedPinned && t.name === "Imported token",
        held: bal > 0,
        usd: price !== undefined ? bal * price : undefined,
        bal,
      };
    });
    scored.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      if (a.held !== b.held) return a.held ? -1 : 1;
      if (a.held && b.held) {
        if (a.usd !== undefined && b.usd !== undefined && a.usd !== b.usd) return b.usd - a.usd;
        if ((a.usd !== undefined) !== (b.usd !== undefined)) return a.usd !== undefined ? -1 : 1;
        if (a.bal !== b.bal) return b.bal - a.bal;
      }
      return a.i - b.i;
    });
    return scored.map((s) => s.t);
  }, [displayed, getBalance, getPriceUsd, query]);

  const handleSelect = (t: TokenChoice) => {
    onSelect(t.chainId, t.address);
    onClose();
  };

  const showPopular =
    (activeChain === ROBINHOOD_CHAIN_ID || activeChain === ALL_NETWORKS) &&
    query.trim() === "";

  return (
    <Dialog open={open} onOpenChange={(o) => (!o ? onClose() : undefined)}>
      <DialogContent className="gap-3">
        <DialogTitle className="font-mono text-[11px] font-medium uppercase tracking-widest text-muted-foreground">
          Select token
        </DialogTitle>

        <TokenSearchInput value={query} onChange={setQuery} autoFocus />

        <NetworkTabs
          chains={SWAP_CHAIN_IDS}
          active={activeChain}
          onChange={setActiveChain}
          includeAll
        />

        {showPopular && popular.length > 0 ? (
          <div className="flex flex-wrap gap-2">
            {popular.map((t) => (
              <button
                key={tokenChoiceKey(t)}
                type="button"
                onClick={() => handleSelect(t)}
                className="flex items-center gap-1.5 rounded-md border border-border bg-muted/40 py-1 pl-1 pr-2.5 font-mono text-[12px] font-medium text-foreground transition-colors hover:border-primary/40 hover:bg-muted"
              >
                <TokenLogo logoUrl={t.logoUrl} symbol={t.symbol} size={20} />
                {t.symbol}
              </button>
            ))}
          </div>
        ) : null}

        <div className="-mx-1 max-h-[46vh] overflow-y-auto px-1 sm:max-h-[340px]">
          <TokenList
            tokens={sortedDisplayed}
            getBalance={balanceFor}
            getUsdValue={usdFor}
            selectedKey={selectedKey}
            onSelect={handleSelect}
            loading={
              activeChain !== ETHEREUM_CHAIN_ID && poolsLoading && displayed.length <= 1
            }
            emptyLabel={
              activeChain === ETHEREUM_CHAIN_ID
                ? address
                  ? "No Ethereum balances found. Paste a token address to import it."
                  : "Connect your wallet to see your Ethereum tokens, or paste an address."
                : searching
                  ? "Searching…"
                  : "No tokens found. Paste a contract address to import."
            }
          />
        </div>
      </DialogContent>
    </Dialog>
  );
}

function dedupe(list: TokenChoice[]): TokenChoice[] {
  const seen = new Set<string>();
  const out: TokenChoice[] = [];
  for (const t of list) {
    const key = tokenChoiceKey(t);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
  }
  return out;
}
