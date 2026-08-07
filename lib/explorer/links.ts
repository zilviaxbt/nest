/**
 * Canonical in-app explorer links. All user-facing tx/address/token/block
 * references route to the built-in Nest Explorer — never to an external
 * explorer. (External URLs remain only in wallet chain metadata, where
 * EIP-3085 requires an absolute URL — see lib/wallet/chain.ts.)
 */

export const EXPLORER_BASE = "/explorer";

export function explorerTxUrl(hash: string): string {
  return `${EXPLORER_BASE}/tx/${hash}`;
}

export function explorerAddressUrl(address: string): string {
  return `${EXPLORER_BASE}/address/${address}`;
}

export function explorerTokenUrl(address: string): string {
  return `${EXPLORER_BASE}/token/${address}`;
}

export function explorerBlockUrl(id: string | number): string {
  return `${EXPLORER_BASE}/block/${id}`;
}
