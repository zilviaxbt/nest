import type { Contracts } from "../chain";
import type { DexscreenerLogoService } from "./DexscreenerLogoService";

/**
 * Resolve a token logo: on-chain `logo()` first, optional DexScreener fallback.
 * Returns a https URL, or "" when no logo is available from any enabled source.
 */
export class LogoResolver {
  constructor(
    private readonly contracts: Contracts,
    private readonly dexscreener: DexscreenerLogoService | null,
  ) {}

  public async resolve(address: string, opts?: { skipChain?: boolean }): Promise<string> {
    if (!opts?.skipChain) {
      const chain = await this.contracts.getTokenLogo(address);
      if (chain) return chain;
    }
    if (this.dexscreener?.enabled) {
      const ds = await this.dexscreener.fetchLogo(address);
      if (ds) return ds;
    }
    return "";
  }
}
