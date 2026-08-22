import type { IAbiRegistry, ILogger } from "../../interfaces";
import { ERC20_ABI } from "./erc20";
import { NOXA_LAUNCH_FACTORY_ABI } from "./noxaLaunchFactory";
import { UNISWAP_V2_FACTORY_ABI } from "./uniswapV2Factory";
import { UNISWAP_V2_PAIR_ABI } from "./uniswapV2Pair";
import { UNISWAP_V3_FACTORY_ABI } from "./uniswapV3Factory";
import { UNISWAP_V3_POOL_ABI } from "./uniswapV3Pool";
import { UNISWAP_V4_POOL_MANAGER_ABI } from "./uniswapV4PoolManager";

export {
  ERC20_ABI,
  NOXA_LAUNCH_FACTORY_ABI,
  UNISWAP_V2_FACTORY_ABI,
  UNISWAP_V2_PAIR_ABI,
  UNISWAP_V3_FACTORY_ABI,
  UNISWAP_V3_POOL_ABI,
  UNISWAP_V4_POOL_MANAGER_ABI,
};

/**
 * Registers the ABIs Nest decodes out of the box. Adding support for another DEX
 * or protocol is a one-line change here (or a runtime `registry.register(...)`).
 *
 * The registry is generic: it does not care what a protocol is, only what its
 * event signatures are. This keeps DEX support open for extension.
 */
export function registerDefaultAbis(registry: IAbiRegistry, logger?: ILogger): void {
  registry.register("UniswapV2Factory", UNISWAP_V2_FACTORY_ABI);
  registry.register("UniswapV2Pair", UNISWAP_V2_PAIR_ABI);
  registry.register("UniswapV3Factory", UNISWAP_V3_FACTORY_ABI);
  registry.register("UniswapV3Pool", UNISWAP_V3_POOL_ABI);
  registry.register("ERC20", ERC20_ABI);
  registry.register("NoxaLaunchFactory", NOXA_LAUNCH_FACTORY_ABI);
  logger?.info("Registered default ABIs", { topics: registry.size() });
}
