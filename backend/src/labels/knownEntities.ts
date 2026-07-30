import type { EntityType } from "../types";

export interface KnownEntitySeed {
  chainId: number;
  address: string;
  type: EntityType;
  name: string;
  source: string;
}

/**
 * Publicly documented addresses for Nest's indexed chain (Robinhood / 4663).
 * Only include addresses that appear in public docs, explorer configs, or
 * well-known on-chain factory deployments — never invent CEX hot wallets.
 */
export const KNOWN_ENTITIES: readonly KnownEntitySeed[] = [
  {
    chainId: 4663,
    address: "0x8bcEaA40B9AcdfAedF85AdF4FF01F5Ad6517937f",
    type: "FACTORY",
    name: "Uniswap V2 Factory",
    source: "Robinhood Chain public DEX factory (DEX_FACTORY_ADDRESSES)",
  },
  {
    chainId: 4663,
    address: "0xFC2E4Da3EdB2E18100473339c763705d263D20A9",
    type: "FACTORY",
    name: "DEX Factory",
    source: "Robinhood Chain public DEX factory (DEX_FACTORY_ADDRESSES)",
  },
  {
    chainId: 4663,
    address: "0x1f7d7550B1b028f7571E69A784071F0205FD2EfA",
    type: "FACTORY",
    name: "Uniswap V3 Factory",
    source: "Robinhood Chain public V3 factory (DEX_V3_FACTORY_ADDRESSES)",
  },
  {
    chainId: 4663,
    address: "0x52453b4289A6c3a70Bb8B4682BCD3D8731267E28",
    type: "FACTORY",
    name: "NOXA Launch Factory",
    source: "Public launchpad factory (LAUNCH_FACTORY_ADDRESS)",
  },
  {
    chainId: 4663,
    address: "0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73",
    type: "TOKEN",
    name: "WETH",
    source: "Wrapped native on Robinhood Chain (WRAPPED_NATIVE_ADDRESS)",
  },
];
