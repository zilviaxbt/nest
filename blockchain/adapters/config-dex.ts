import type { ChainConfig } from "../types/chain-config";
import type { DexPort } from "../interfaces/dex-port";

export class ConfigDex implements DexPort {
  constructor(private readonly config: ChainConfig) {}

  getFactoryAddress(): string | undefined {
    return this.config.dexFactoryAddress;
  }

  getRouterAddress(): string | undefined {
    return this.config.dexRouterAddress;
  }

  getWrappedNativeAddress(): string | undefined {
    return this.config.wrappedNativeAddress;
  }
}
