"use client";

import { useMemo, useState } from "react";
import Image from "next/image";
import type { DefiPoolDto } from "@/blockchain/interfaces/indexer-port";
import { WETH_ADDRESS } from "@/lib/liquidity/constants";
import { knownTokenLogo, ETH_LOGO } from "@/lib/known-token-logos";
import type { WalletHolding } from "@/lib/swap/hooks/useWalletBalances";

export type LpToken = {
  address: string;
  symbol: string;
  decimals: number;
  image: string | null;
};

export type PickSide = "a" | "b" | null;

export function formatBal(n: number): string {
  if (!(n > 0)) return "0";
  if (n >= 1e6) return (n / 1e6).toFixed(2) + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(2) + "K";
  if (n >= 1) return n.toFixed(4);
  return n.toPrecision(4);
}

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
  const letter = (symbol.slice(0, 1) || "?").toUpperCase();
  const hue = (symbol.charCodeAt(0) * 17) % 360;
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
  return (
    <span
      className="inline-flex items-center justify-center rounded-full font-bold shrink-0"
      style={{
        width: size,
        height: size,
        fontSize: size * 0.38,
        backgroundColor: `hsl(${hue} 35% 22%)`,
        color: `hsl(${hue} 50% 75%)`,
      }}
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
    <div className="rounded-3xl bg-muted/40 p-4 transition-colors focus-within:bg-muted/55">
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
          className="min-w-0 flex-1 bg-transparent text-[28px] font-semibold tabular-nums tracking-tight text-foreground placeholder:text-muted-foreground/30 focus:outline-none disabled:opacity-40"
        />
        <button
          type="button"
          onClick={onPickToken}
          className="flex items-center gap-2 rounded-full bg-background/80 border border-border/50 hover:border-border pl-1.5 pr-2.5 py-1.5 shrink-0 transition-colors"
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
      className="w-full flex items-center gap-3 rounded-2xl px-3 py-2.5 hover:bg-muted/45 transition-colors text-left"
    >
      <TokenAvatar
        symbol={t.symbol}
        address={t.address}
        image={t.image}
        size={32}
      />
      <div className="min-w-0 flex-1">
        <div className="text-[14px] font-semibold">{t.symbol}</div>
        <div className="text-[11px] text-muted-foreground font-mono truncate">
          {t.symbol.toUpperCase() === "ETH"
            ? "Native"
            : `${t.address.slice(0, 6)}…${t.address.slice(-4)}`}
        </div>
      </div>
      {bal != null && bal > 0 ? (
        <div className="text-[13px] font-semibold tabular-nums shrink-0">
          {formatBal(bal)}
        </div>
      ) : null}
    </button>
  );

  const panel = (
    <div
      className={`flex flex-col rounded-[28px] bg-card border border-border/50 ${
        presentation === "overlay"
          ? "relative w-full max-w-[420px] max-h-[min(92vh,640px)] shadow-2xl overflow-hidden"
          : "absolute inset-0 z-10"
      }`}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="flex items-center justify-between px-5 pt-5 pb-3">
        <div className="text-[17px] font-semibold">Select a token</div>
        <button
          type="button"
          onClick={onClose}
          className="h-9 w-9 rounded-full bg-muted/50 hover:bg-muted flex items-center justify-center text-muted-foreground"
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
            className="w-full rounded-full bg-muted/40 border border-border/40 pl-10 pr-4 py-2.5 text-[14px] focus:outline-none focus:border-border"
          />
        </div>
      </div>
      <div className="flex gap-2 px-5 mb-3 flex-wrap">
        {quickPicks.map((t) => (
          <button
            key={t.address + t.symbol}
            type="button"
            onClick={() => onSelect(t)}
            className="flex items-center gap-1.5 rounded-full bg-muted/40 hover:bg-muted/60 border border-border/30 px-2.5 py-1.5 text-[12px] font-semibold transition-colors"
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
            <div className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground/60 mb-2">
              Your tokens
            </div>
            <div className="space-y-1">
              {[0, 1, 2].map((i) => (
                <div key={i} className="flex items-center gap-3 px-3 py-2.5">
                  <div className="h-8 w-8 animate-pulse rounded-full bg-muted" />
                  <div className="flex-1 space-y-1.5">
                    <div className="h-3 w-16 animate-pulse rounded bg-muted" />
                    <div className="h-2.5 w-24 animate-pulse rounded bg-muted/70" />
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
                <div className="px-3 pt-1 pb-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground/60">
                  Your tokens
                </div>
                {yours.map(({ token, balance }) => renderRow(token, balance))}
              </>
            )}
            {rest.length > 0 && (
              <>
                <div className="px-3 pt-3 pb-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground/60">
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
    return (
      <div
        className="fixed inset-0 z-[60] flex items-center justify-center bg-black/75 backdrop-blur-sm p-3"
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
