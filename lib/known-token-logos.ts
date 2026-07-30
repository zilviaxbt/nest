/**
 * Hardcoded logos for major Robinhood quote / stable assets that DexScreener
 * often omits from pair.info.imageUrl.
 */
const ETH_LOGO =
  "https://assets.coingecko.com/coins/images/279/small/ethereum.png";
const USDG_LOGO =
  "https://coin-images.coingecko.com/coins/images/51281/small/GDN_USDG_Token_200x200.png";
const USDC_LOGO =
  "https://assets.coingecko.com/coins/images/6319/small/usdc.png";
const USDT_LOGO =
  "https://assets.coingecko.com/coins/images/325/small/Tether.png";

/** lowercase address → https logo URL */
const BY_ADDRESS: Record<string, string> = {
  // WETH (Robinhood)
  "0x0bd7d308f8e1639fab988df18a8011f41eacad73": ETH_LOGO,
  // USDG / Global Dollar (Robinhood)
  "0x5fc5360d0400a0fd4f2af552add042d716f1d168": USDG_LOGO,
};

const BY_SYMBOL: Record<string, string> = {
  WETH: ETH_LOGO,
  ETH: ETH_LOGO,
  USDG: USDG_LOGO,
  USDC: USDC_LOGO,
  USDT: USDT_LOGO,
};

export function knownTokenLogo(
  address?: string | null,
  symbol?: string | null
): string | null {
  if (address) {
    const byAddr = BY_ADDRESS[address.toLowerCase()];
    if (byAddr) return byAddr;
  }
  if (symbol) {
    const bySym = BY_SYMBOL[symbol.toUpperCase()];
    if (bySym) return bySym;
  }
  return null;
}

export { ETH_LOGO, USDG_LOGO };
