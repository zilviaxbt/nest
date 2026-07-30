/**
 * NOXA Fun launchpad factory ABI — event fragments only.
 *
 * `TokenLaunched` is emitted whenever a new token is launched through the pad. We
 * decode it to power the "new launches" feed (token, its pool, and the graduation
 * quote token). Signature must match the on-chain event exactly for topic0 to
 * resolve.
 */
export const NOXA_LAUNCH_FACTORY_ABI: readonly string[] = [
  "event TokenLaunched(address indexed token, address indexed deployer, address indexed dexFactory, address pairToken, address pool, uint256 dexId, uint256 launchConfigId, uint256 positionId, uint256 restrictionsEndBlock, uint256 initialBuyAmount)",
];
