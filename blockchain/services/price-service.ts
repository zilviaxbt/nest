import type { PricePort } from "../interfaces/price-port";

export class PriceService {
  constructor(private readonly price: PricePort) {}

  getTokenPriceUsd(id: string): Promise<number | null> {
    return this.price.getTokenPriceUsd(id);
  }

  getTokenPricesUsd(ids: string[]): Promise<Record<string, number | null>> {
    return this.price.getTokenPricesUsd(ids);
  }
}
