"use client";

import { useMemo, useState } from "react";
import type { CSSProperties } from "react";
import Image from "next/image";
import type { DefiPoolDto } from "@/blockchain/interfaces/indexer-port";
import { formatTokenBalance, tokenAccentTriple, tokenAvatarLetter } from "@/lib/format";
import { V3_FACTORY, v3PoolAddress, WETH_ADDRESS } from "@/lib/liquidity/constants";
import { knownTokenLogo, ETH_LOGO } from "@/lib/known-token-logos";
import type { WalletHolding } from "@/lib/swap/hooks/useWalletBalances";

export type LpToken = {
  address: string;
  symbol: string;
  decimals: number;
  image: string | null;
};

export type PickSide = "a" | "b" | null;

export const ETH_TOKEN: LpToken = {
  address: WETH_ADDRESS,
  symbol: "ETH",
  decimals: 18,
  image: ETH_LOGO,
};

export function norm(addr: string): string {
  return addr.toLowerCase();
}

export function TokenAvatar({
  symbol,
  address,
  image,
  size = 28,
}: {
  symbol: string;
  address?: string;
  image?: string | null;
  size?: number;
}) {
  const [err, setErr] = useState(false);
  const logo =
    image ||
    (symbol.toUpperCase() === "ETH" || symbol.toUpperCase() === "WETH"
      ? ETH_LOGO
      : knownTokenLogo(address, symbol));
  const letter = tokenAvatarLetter(symbol);
  if (logo && !err) {
    return (
      <Image
        src={logo}
        alt={symbol}
        width={size}
        height={size}
        className="rounded-full object-cover shrink-0"
        style={{ width: size, height: size }}
        onError={() => setErr(true)}
        unoptimized
      />
    );
  }
  // Letter fallback rides the clamped per-token identity var — round market
  // object, token-tinted, zero raw color literals (PairTable's pattern).
  return (
    <span
      className="inline-flex items-center justify-center rounded-full bg-token-accent/20 text-token-accent font-bold shrink-0"
      style={
        {
          width: size,
          height: size,
          fontSize: size * 0.38,
          "--token-accent": tokenAccentTriple(symbol),
        } as CSSProperties
      }
    >
      {letter}
    </span>
  );
}

export function AmountBubble({
  label,
  token,
  value,
  onChange,
  onPickToken,
}: {
  label: string;
  token: LpToken | null;
  value: string;
  onChange: (v: string) => void;
  onPickToken: () => void;
}) {
  return (
    // Amount panel per the swap grammar: bordered card, and a borderless
    // left-aligned 24px mono tabular input with the token picker trailing it.
    // This panel already read amount-first; the swap ticket was the outlier
    // until the 2026-08-07 ruling brought it here.
    <div className="rounded border border-border bg-card p-4 transition-colors focus-within:border-primary/60">
      <div className="mb-2 text-[13px] font-medium text-muted-foreground">
        {label}
      </div>
      <div className="flex items-center gap-3">
        <input
          type="text"
          inputMode="decimal"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder="0"
          disabled={!token}
          className="num min-w-0 flex-1 border-0 bg-transparent p-0 text-left text-[24px] font-medium tracking-tight text-foreground outline-none placeholder:text-muted-foreground/30 focus:outline-none focus:ring-0 disabled:opacity-40"
        />
        <button
          type="button"
          onClick={onPickToken}
          className="flex shrink-0 items-center gap-2 rounded-full border border-border bg-background/80 py-1.5 pl-1.5 pr-2.5 transition-colors duration-150 hover:border-foreground/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          {token ? (
            <>
              <TokenAvatar
                symbol={token.symbol}
                address={token.address}
                image={token.image}
                size={24}
              />
              <span className="text-[15px] font-semibold">{token.symbol}</span>
            </>
          ) : (
            <span className="text-[14px] font-semibold px-1">Choose token</span>
          )}
          <svg
            className="h-3.5 w-3.5 text-muted-foreground"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.5"
          >
            <path d="m6 9 6 6 6-6" />
          </svg>
        </button>
      </div>
    </div>
  );
}

function holdingToToken(h: WalletHolding, catalog: LpToken[]): LpToken {
  const id = h.assetId.toLowerCase();
  if (id === "native" || id === norm(WETH_ADDRESS)) {
    return ETH_TOKEN;
  }
  const fromCatalog = catalog.find((t) => norm(t.address) === id);
  if (fromCatalog) return fromCatalog;
  return {
    address: h.assetId,
    symbol: h.symbol || "TOKEN",
    decimals: 18,
    image: h.image || knownTokenLogo(h.assetId, h.symbol),
  };
}

function isExcludedHolding(h: WalletHolding, exclude: string | null): boolean {
  if (!exclude) return false;
  const ex = norm(exclude);
  const id = h.assetId.toLowerCase();
  if (id === ex) return true;
  if (
    ex === norm(WETH_ADDRESS) &&
    (id === "native" || id === norm(WETH_ADDRESS))
  ) {
    return true;
  }
  return false;
}

export function TokenPickerSheet({
  tokens,
  holdings,
  holdingsLoading,
  exclude,
  onSelect,
  onClose,
  presentation = "embedded",
}: {
  tokens: LpToken[];
  holdings: WalletHolding[];
  holdingsLoading: boolean;
  exclude?: string | null;
  onSelect: (t: LpToken) => void;
  onClose: () => void;
  /** embedded = absolute fill of parent card; overlay = fixed centered modal */
  presentation?: "embedded" | "overlay";
}) {
  const [q, setQ] = useState("");

  const { yours, rest } = useMemo(() => {
    const query = q.trim().toLowerCase();
    const ex = exclude ? norm(exclude) : null;
    const matchesQuery = (symbol: string, address: string) => {
      if (!query) return true;
      return (
        symbol.toLowerCase().includes(query) ||
        address.toLowerCase().includes(query) ||
        (symbol.toUpperCase() === "ETH" && "native".includes(query))
      );
    };

    const yoursKeys = new Set<string>();
    const withBal: { token: LpToken; balance: number; valueUsd: number }[] = [];
    for (const h of holdings) {
      if (!(h.balance > 0)) continue;
      if (isExcludedHolding(h, ex)) continue;
      const token = holdingToToken(h, tokens);
      if (!matchesQuery(token.symbol, token.address)) continue;
      const key =
        h.assetId.toLowerCase() === "native"
          ? norm(WETH_ADDRESS)
          : norm(token.address);
      if (yoursKeys.has(key)) continue;
      yoursKeys.add(key);
      withBal.push({
        token,
        balance: h.balance,
        valueUsd: h.valueUsd ?? 0,
      });
    }
    withBal.sort(
      (a, b) => b.valueUsd - a.valueUsd || b.balance - a.balance
    );

    const without: LpToken[] = [];
    for (const t of tokens) {
      const key = norm(t.address);
      if (ex && key === ex) continue;
      if (yoursKeys.has(key)) continue;
      if (!matchesQuery(t.symbol, t.address)) continue;
      without.push(t);
    }
    without.sort((a, b) => a.symbol.localeCompare(b.symbol));
    return { yours: withBal, rest: without };
  }, [tokens, holdings, q, exclude]);

  const quickPicks = useMemo(() => {
    const fromWallet = yours.slice(0, 5).map((x) => x.token);
    if (fromWallet.length > 0) return fromWallet;
    return [
      ETH_TOKEN,
      ...tokens
        .filter((t) =>
          ["USDC", "USDT", "WETH", "USDG"].includes(t.symbol.toUpperCase())
        )
        .slice(0, 4),
    ];
  }, [yours, tokens]);

  const renderRow = (t: LpToken, bal?: number) => (
    <button
      key={`${norm(t.address)}-${t.symbol}`}
      type="button"
      onClick={() => onSelect(t)}
      className="flex w-full items-center gap-3 rounded px-3 py-2.5 text-left transition-colors duration-150 hover:bg-primary/[0.06] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
    >
      <TokenAvatar
        symbol={t.symbol}
        address={t.address}
        image={t.image}
        size={32}
      />
      <div className="min-w-0 flex-1">
        <div className="text-[14px] font-semibold">{t.symbol}</div>
        {/* Mono middle-ellipsis per the typography law. */}
        <div className="num truncate text-[11px] text-muted-foreground">
          {t.symbol.toUpperCase() === "ETH"
            ? "Native"
            : `${t.address.slice(0, 6)}…${t.address.slice(-4)}`}
        </div>
      </div>
      {bal != null && bal > 0 ? (
        <div className="num shrink-0 text-[13px] font-semibold">
          {formatTokenBalance(bal)}
        </div>
      ) : null}
    </button>
  );

  const panel = (
    // Overlay presentation is an L3 surface: solid popover ground, hairline
    // border, and the system's one sanctioned drop shadow.
    <div
      className={`flex flex-col rounded border border-border ${
        presentation === "overlay"
          ? "relative w-full max-w-[420px] max-h-[min(92vh,640px)] bg-popover shadow-[0_24px_48px_-24px_rgba(0,0,0,0.6)] overflow-hidden"
          : "absolute inset-0 z-10 bg-card"
      }`}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="flex items-center justify-between px-5 pt-5 pb-3">
        <div className="text-[17px] font-semibold">Select a token</div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close"
          className="flex h-8 w-8 items-center justify-center rounded text-muted-foreground transition-colors duration-150 hover:bg-muted/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          ×
        </button>
      </div>
      <div className="px-5 mb-3">
        <div className="relative">
          <svg
            className="absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground/60"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
          >
            <circle cx="11" cy="11" r="7" />
            <path d="m20 20-3.5-3.5" />
          </svg>
          <input
            autoFocus
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search tokens"
            className="h-9 w-full rounded border border-border bg-input pl-10 pr-3 text-[13px] placeholder:text-muted-foreground focus:border-primary/60 focus:outline-none focus:ring-1 focus:ring-primary/30"
          />
        </div>
      </div>
      <div className="flex gap-2 px-5 mb-3 flex-wrap">
        {quickPicks.map((t) => (
          <button
            key={t.address + t.symbol}
            type="button"
            onClick={() => onSelect(t)}
            className="flex items-center gap-1.5 rounded-full border border-border bg-card/60 px-2.5 py-1.5 text-[12px] font-semibold transition-colors duration-150 hover:border-foreground/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            <TokenAvatar
              symbol={t.symbol}
              address={t.address}
              image={t.image}
              size={18}
            />
            {t.symbol}
          </button>
        ))}
      </div>
      <div className="flex-1 overflow-y-auto px-2 pb-4 min-h-0">
        {holdingsLoading && yours.length === 0 ? (
          <div className="px-3 pt-1 pb-2">
            <div className="terminal-title mb-2">Your tokens</div>
            {/* Geometry-only .skeleton blocks — no shimmer, no pulse. */}
            <div className="space-y-1">
              {[0, 1, 2].map((i) => (
                <div key={i} className="flex items-center gap-3 px-3 py-2.5">
                  <div className="skeleton h-8 w-8 rounded-full" />
                  <div className="flex-1 space-y-1.5">
                    <div className="skeleton h-3 w-16 rounded" />
                    <div className="skeleton h-2.5 w-24 rounded" />
                  </div>
                </div>
              ))}
            </div>
          </div>
        ) : null}
        {yours.length === 0 && rest.length === 0 && !holdingsLoading ? (
          <p className="text-center text-[13px] text-muted-foreground py-8">
            No tokens found
          </p>
        ) : (
          <>
            {yours.length > 0 && (
              <>
                <div className="terminal-title px-3 pt-1 pb-1.5">
                  Your tokens
                </div>
                {yours.map(({ token, balance }) => renderRow(token, balance))}
              </>
            )}
            {rest.length > 0 && (
              <>
                <div className="terminal-title px-3 pt-3 pb-1.5">
                  {yours.length > 0 || holdingsLoading
                    ? "Tokens by name"
                    : "Tokens"}
                </div>
                {rest.map((t) => renderRow(t))}
              </>
            )}
          </>
        )}
      </div>
    </div>
  );

  if (presentation === "overlay") {
    // L3 backdrop: bg-black/60 + the one sanctioned blur.
    return (
      <div
        className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 backdrop-blur-sm p-3"
        onClick={onClose}
      >
        {panel}
      </div>
    );
  }

  return panel;
}

export function tokensFromPools(pools: DefiPoolDto[]): LpToken[] {
  const map = new Map<string, LpToken>();
  map.set(norm(WETH_ADDRESS), ETH_TOKEN);
  for (const p of pools) {
    for (const side of [
      {
        address: p.token0Address,
        symbol: p.token0,
        decimals: p.token0Decimals,
        image: p.token0Image,
      },
      {
        address: p.token1Address,
        symbol: p.token1,
        decimals: p.token1Decimals,
        image: p.token1Image,
      },
    ]) {
      if (!side.address) continue;
      const key = norm(side.address);
      if (map.has(key)) continue;
      const isWeth = key === norm(WETH_ADDRESS);
      map.set(key, {
        address: side.address,
        symbol: isWeth ? "ETH" : side.symbol,
        decimals: side.decimals || 18,
        image: isWeth ? ETH_LOGO : side.image,
      });
    }
  }
  return [...map.values()].sort((a, b) => a.symbol.localeCompare(b.symbol));
}

export function findPoolsForPair(
  pools: DefiPoolDto[],
  a: string,
  b: string
): DefiPoolDto[] {
  const A = norm(a);
  const B = norm(b);
  return pools
    .filter((p) => {
      const t0 = norm(p.token0Address);
      const t1 = norm(p.token1Address);
      return (t0 === A && t1 === B) || (t0 === B && t1 === A);
    })
    .sort((x, y) => y.tvl - x.tvl);
}

/**
 * The pool a v3 position NFT belongs to, for the "Manage" entry points.
 *
 * The position manager resolves a position's pool from (token0, token1, fee), so
 * the pair alone does not identify it: a pair can trade in several v3 fee tiers,
 * in v2, and in another DEX's pool at the same tier. LiquidityModal lists only
 * the opened pool's own tier, and a removal is refused for any pool but the
 * NFT's own, so opening anything else hides the very position that was clicked.
 *
 * The pool is matched by its address (v3PoolAddress), not by version and fee.
 * The list holds only the top pools by liquidity, so when the NFT's own pool is
 * not in it, this still returns that pool: labelled like the pair's listed pools,
 * with no reserves or volume, since none are known. Undefined only when nothing
 * for the pair is listed.
 */
export function poolForPosition(
  pools: DefiPoolDto[],
  position: { token0: string; token1: string; fee: number },
): DefiPoolDto | undefined {
  const pair = findPoolsForPair(pools, position.token0, position.token1);
  const like = pair[0];
  if (!like) return undefined;
  let address: string;
  try {
    address = v3PoolAddress(position.token0, position.token1, position.fee);
  } catch {
    return undefined;
  }
  const listed = pair.find((p) => norm(p.poolHash) === norm(address));
  if (listed) return listed;
  return {
    ...like,
    poolHash: address,
    fee: position.fee,
    version: "v3",
    factory: V3_FACTORY,
    tvl: 0,
    volume24h: 0,
    volume30d: 0,
    apr: 0,
    reserve0: 0,
    reserve1: 0,
  };
}

/** `pools` plus each of `extra` it leaves out, matched by pool address. */
export function withPools(
  pools: DefiPoolDto[],
  ...extra: (DefiPoolDto | null | undefined)[]
): DefiPoolDto[] {
  let out = pools;
  for (const p of extra) {
    if (p && !out.some((q) => norm(q.poolHash) === norm(p.poolHash))) out = [...out, p];
  }
  return out;
}

/**
 * The pool a liquidity modal has selected after its pair or pool list changes.
 *
 * While the pair is the same the selection stays, even when a refresh leaves it
 * out of the list: My Nest's widget re-fetches the top pools every minute, and
 * switching there to another of the pair's pools would put the typed amounts
 * into a tier or version the user never picked. A send checks the pool on chain
 * anyway. A new pair starts on its deepest listed pool.
 */
export function nextSelectedPool(
  prev: DefiPoolDto | null,
  pools: DefiPoolDto[],
  a: string,
  b: string,
): DefiPoolDto | null {
  if (prev && findPoolsForPair([prev], a, b).length > 0) return prev;
  return findPoolsForPair(pools, a, b)[0] ?? null;
}

/**
 * The NFT the Remove tab selects once its list changes: the one already selected
 * while it is still listed, else the one "Manage" was clicked on, else the first.
 */
export function nextSelectedPosition(
  previous: bigint | null,
  listed: readonly { tokenId: bigint }[],
  wanted: bigint | null,
): bigint | null {
  if (previous != null && listed.some((p) => p.tokenId === previous)) return previous;
  if (wanted != null && listed.some((p) => p.tokenId === wanted)) return wanted;
  return listed[0]?.tokenId ?? null;
}

export function tokenFromPoolSide(pool: DefiPoolDto, side: 0 | 1): LpToken {
  if (side === 0) {
    const isWeth = norm(pool.token0Address) === norm(WETH_ADDRESS);
    return {
      address: pool.token0Address,
      symbol: isWeth ? "ETH" : pool.token0,
      decimals: pool.token0Decimals,
      image: isWeth ? ETH_LOGO : pool.token0Image,
    };
  }
  const isWeth = norm(pool.token1Address) === norm(WETH_ADDRESS);
  return {
    address: pool.token1Address,
    symbol: isWeth ? "ETH" : pool.token1,
    decimals: pool.token1Decimals,
    image: isWeth ? ETH_LOGO : pool.token1Image,
  };
}
