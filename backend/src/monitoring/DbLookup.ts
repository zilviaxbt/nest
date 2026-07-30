import type { AnalyticsService } from "../api/AnalyticsService";
import type { ExplorerService } from "../services/ExplorerService";

/** Slim token row for the Nest Ops DB lookup panel. */
export interface DbLookupToken {
  address: string;
  symbol: string;
  name: string;
  decimals: number;
  priceUsd: number | null;
  marketCapUsd: number | null;
  liquidityUsd: number | null;
  volume24hUsd: number;
  pairs: number;
}

/** Slim pair row for the Nest Ops DB lookup panel. */
export interface DbLookupPair {
  address: string;
  baseSymbol: string;
  quoteSymbol: string;
  priceUsd: number | null;
  liquidityUsd: number | null;
  volume24hUsd: number;
  txns24h: number;
}

/** Explorer hit (tx / block / address / token / pool / contract). */
export interface DbLookupExplorerHit {
  type: string;
  id: string;
  label: string;
  detail: string;
}

export interface DbLookupResponse {
  query: string;
  tokens: DbLookupToken[];
  pairs: DbLookupPair[];
  explorer: DbLookupExplorerHit[];
  explorerAvailable: boolean;
}

export type DbLookupKind = "all" | "dex" | "explorer";

/**
 * Curated entity lookup for the Nest Ops dashboard. Reuses the same read paths
 * as the public search APIs — never exposes raw SQL.
 */
export class DbLookup {
  constructor(
    private readonly analytics: AnalyticsService,
    private readonly explorer?: ExplorerService,
  ) {}

  public async search(
    query: string,
    limit = 20,
    kind: DbLookupKind = "all",
  ): Promise<DbLookupResponse> {
    const q = query.trim();
    const lim = Math.min(Math.max(1, Math.floor(limit)), 50);
    const empty: DbLookupResponse = {
      query: q,
      tokens: [],
      pairs: [],
      explorer: [],
      explorerAvailable: !!this.explorer,
    };
    if (!q) return empty;

    const [dex, explorerHits] = await Promise.all([
      kind === "explorer"
        ? Promise.resolve({ tokens: [] as DbLookupToken[], pairs: [] as DbLookupPair[] })
        : this.searchDex(q, lim),
      kind === "dex" || !this.explorer
        ? Promise.resolve([] as DbLookupExplorerHit[])
        : this.searchExplorer(q, lim),
    ]);

    return {
      query: q,
      tokens: dex.tokens,
      pairs: dex.pairs,
      explorer: explorerHits,
      explorerAvailable: !!this.explorer,
    };
  }

  private async searchDex(
    q: string,
    lim: number,
  ): Promise<{ tokens: DbLookupToken[]; pairs: DbLookupPair[] }> {
    const result = await this.analytics.search(q, lim);
    return {
      tokens: result.tokens.map((t) => ({
        address: t.address,
        symbol: t.symbol,
        name: t.name,
        decimals: t.decimals,
        priceUsd: t.priceUsd,
        marketCapUsd: t.marketCapUsd,
        liquidityUsd: t.liquidityUsd,
        volume24hUsd: t.volume24hUsd,
        pairs: t.pairs,
      })),
      pairs: result.pairs.map((p) => ({
        address: p.address,
        baseSymbol: p.base.symbol,
        quoteSymbol: p.quote.symbol,
        priceUsd: p.priceUsd,
        liquidityUsd: p.liquidityUsd,
        volume24hUsd: p.volume24hUsd,
        txns24h: p.txns24h,
      })),
    };
  }

  private async searchExplorer(q: string, lim: number): Promise<DbLookupExplorerHit[]> {
    if (!this.explorer) return [];
    const { results } = await this.explorer.search(q, lim);
    return results.map((r) => {
      const type = String(r.type ?? "unknown");
      if (type === "transaction") {
        const hash = String(r.hash ?? "");
        return { type, id: hash, label: "Transaction", detail: hash };
      }
      if (type === "block") {
        const hash = r.hash != null ? String(r.hash) : "";
        const number = r.number != null ? String(r.number) : "";
        return {
          type,
          id: hash || number,
          label: number ? `Block #${number}` : "Block",
          detail: hash || number,
        };
      }
      const address = String(r.address ?? "");
      const displayName = r.displayName != null ? String(r.displayName) : "";
      const symbol = r.symbol != null ? String(r.symbol) : "";
      const name = r.name != null ? String(r.name) : "";
      const entityType = r.entityType != null ? String(r.entityType) : type;
      const label =
        symbol || displayName || name || entityType.charAt(0) + entityType.slice(1).toLowerCase();
      const detail = [entityType !== type ? entityType : "", address].filter(Boolean).join(" · ");
      return { type, id: address, label, detail: detail || address };
    });
  }
}
