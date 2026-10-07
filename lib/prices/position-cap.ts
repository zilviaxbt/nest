/**
 * Largest USD value one wallet position may show. A dust-pool or spoofed unit
 * price times a large balance must not fabricate a whale position, so a
 * valuation above this is treated as unknown, never clamped to it. Shared by
 * WalletService and Nest Maps holdings so the two cannot drift apart.
 */
export const MAX_POSITION_USD = 5_000_000;
