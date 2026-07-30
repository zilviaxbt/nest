/**
 * Minimal ERC-20 ABI — event fragments only.
 *
 * Included because Transfer/Approval underpin future holder, wallet and token
 * metadata tracking. Registered by default so those logs are decodable, but the
 * placeholder indexers do not act on them yet.
 */
export const ERC20_ABI: readonly string[] = [
  "event Transfer(address indexed from, address indexed to, uint256 value)",
  "event Approval(address indexed owner, address indexed spender, uint256 value)",
];
