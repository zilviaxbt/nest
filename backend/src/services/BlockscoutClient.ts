import type { ILogger } from "../interfaces";

/** One transaction row from Blockscout v2 `/addresses/:a/transactions`. */
export interface BlockscoutTxRow {
  hash: string;
  blockNumber: number | null;
}

/**
 * Thin Blockscout v2 client for discovering which blocks contain an address's
 * activity. Used by {@link AddressBackfiller} to seed on-demand ingestion.
 */
export class BlockscoutClient {
  private readonly base: string | null;
  private readonly logger: ILogger;

  constructor(
    apiUrl: string | undefined,
    private readonly apiKey: string | undefined,
    logger: ILogger,
  ) {
    const raw = apiUrl?.replace(/\/$/, "");
    if (!raw) {
      this.base = null;
    } else if (raw.endsWith("/v2")) {
      this.base = raw;
    } else {
      this.base = `${raw}/v2`;
    }
    this.logger = logger.child("blockscout");
  }

  public get available(): boolean {
    return this.base != null;
  }

  /**
   * Paginate Blockscout address transactions and return unique block numbers.
   * When Blockscout omits `block_number`, callers should resolve via RPC.
   */
  public async discoverTransactionBlocks(address: string, maxTxs: number): Promise<BlockscoutTxRow[]> {
    if (!this.base) return [];

    const out: BlockscoutTxRow[] = [];
    const seen = new Set<string>();
    let cursor: Record<string, string | number> | undefined;

    while (out.length < maxTxs) {
      const qs = new URLSearchParams();
      if (cursor) {
        for (const [k, v] of Object.entries(cursor)) qs.set(k, String(v));
      }
      const params = qs.toString();
      const suffix = params ? `?${params}` : "";
      const data = await this.get<{
        items?: Array<{
          hash?: string;
          block_number?: number | null;
          block?: number | { number?: number | null } | null;
        }>;
        next_page_params?: Record<string, string | number> | null;
      }>(`/addresses/${encodeURIComponent(address.toLowerCase())}/transactions${suffix}`);

      if (!data?.items?.length) break;

      for (const item of data.items) {
        const hash = item.hash?.toLowerCase();
        if (!hash || seen.has(hash)) continue;
        seen.add(hash);
        let blockNumber: number | null = null;
        if (typeof item.block_number === "number") {
          blockNumber = item.block_number;
        } else if (typeof item.block === "number") {
          blockNumber = item.block;
        } else if (item.block && typeof item.block === "object" && typeof item.block.number === "number") {
          blockNumber = item.block.number;
        }
        out.push({ hash, blockNumber });
        if (out.length >= maxTxs) break;
      }

      cursor = data.next_page_params ?? undefined;
      if (!cursor) break;
    }

    return out;
  }

  private async get<T>(path: string): Promise<T | null> {
    if (!this.base) return null;
    const headers: Record<string, string> = { Accept: "application/json" };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;

    try {
      const res = await fetch(`${this.base}${path}`, {
        headers,
        signal: AbortSignal.timeout(20_000),
      });
      if (!res.ok) {
        this.logger.debug("Blockscout request failed", { path, status: res.status });
        return null;
      }
      return (await res.json()) as T;
    } catch (err) {
      this.logger.debug("Blockscout request error", {
        path,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }
}
