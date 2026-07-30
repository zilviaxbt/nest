import type { PricePort } from "../interfaces/price-port";

const warned = new Set<string>();

function todoOnce(method: string): void {
  if (warned.has(method)) return;
  warned.add(method);
  console.warn(
    `[PlaceholderPrice] TODO: ${method} — set PRICE_API_URL when a price feed is available.`
  );
}

export class PlaceholderPrice implements PricePort {
  async getTokenPriceUsd(_addressOrSymbol: string): Promise<number | null> {
    todoOnce("getTokenPriceUsd");
    return null;
  }

  async getTokenPricesUsd(ids: string[]): Promise<Record<string, number | null>> {
    todoOnce("getTokenPricesUsd");
    const out: Record<string, number | null> = {};
    for (const id of ids) out[id] = null;
    return out;
  }
}

/**
 * Optional HTTP price API.
 * Expected: GET {PRICE_API_URL}/price?ids=a,b → { "a": 1.23, "b": null }
 */
export class HttpPrice implements PricePort {
  private readonly fallback = new PlaceholderPrice();

  constructor(private readonly baseUrl: string) {}

  async getTokenPriceUsd(addressOrSymbol: string): Promise<number | null> {
    const map = await this.getTokenPricesUsd([addressOrSymbol]);
    return map[addressOrSymbol] ?? null;
  }

  async getTokenPricesUsd(ids: string[]): Promise<Record<string, number | null>> {
    if (ids.length === 0) return {};
    try {
      const res = await fetch(
        `${this.baseUrl.replace(/\/$/, "")}/price?ids=${ids.map(encodeURIComponent).join(",")}`,
        { signal: AbortSignal.timeout(10_000) }
      );
      if (!res.ok) return this.fallback.getTokenPricesUsd(ids);
      return (await res.json()) as Record<string, number | null>;
    } catch {
      return this.fallback.getTokenPricesUsd(ids);
    }
  }
}
