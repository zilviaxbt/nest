import type { SendTransactionAction } from "./actions";
import type { NestSwapQuote } from "./types";

export interface PendingSwapExecution {
  walletAddress: string;
  quoteId: string;
  quote: NestSwapQuote | null;
  swapId: string;
  planId: string | null;
  sourceHash?: string;
  destinationHash?: string;
  /** No transaction request has reached the wallet while this is true. */
  preparing?: boolean;
  /** Persisted before requesting a transaction; absence of a hash is ambiguous. */
  awaitingBroadcast?: SendTransactionAction;
  revision?: number;
  broadcast?: { action: SendTransactionAction; hash: `0x${string}` };
}

const key = (address: string) => `nest:pending-swap:${address.toLowerCase()}`;

export function readPendingSwap(address: string): PendingSwapExecution | null {
  return pendingSwapSnapshot(address).record;
}

export function pendingSwapSnapshot(address: string): { available: boolean; record: PendingSwapExecution | null } {
  if (typeof window === "undefined") return { available: false, record: null };
  try {
    const record = JSON.parse(window.localStorage.getItem(key(address)) ?? "null") as PendingSwapExecution | null;
    if (!record || record.walletAddress.toLowerCase() !== address.toLowerCase() ||
        !record.swapId || !record.quoteId || (record.broadcast && !/^0x[\da-f]{64}$/i.test(record.broadcast.hash))) return { available: true, record: null };
    return { available: true, record };
  } catch { return { available: false, record: null }; }
}

/** Persist immediately after the wallet returns, before any reporting request. */
export function writePendingSwap(record: PendingSwapExecution): boolean {
  if (typeof window === "undefined") return false;
  try {
    const current = pendingSwapSnapshot(record.walletAddress);
    if (!current.available) return false;
    if (current.record) {
      if (current.record.quoteId !== record.quoteId ||
          (current.record.swapId !== record.swapId && !current.record.preparing) ||
          current.record.revision !== record.revision) return false;
    } else if (record.revision !== undefined) return false;
    const revision = (record.revision ?? 0) + 1;
    window.localStorage.setItem(key(record.walletAddress), JSON.stringify({ ...record, revision }));
    record.revision = revision;
    return true;
  }
  catch { return false; /* The active hook retains its in-memory recovery record. */ }
}

const activeWallets = new Set<string>();

/** Never queue another signing operation behind the current one. */
export async function withSwapWalletLock(address: string, run: () => Promise<void>): Promise<void> {
  const wallet = address.toLowerCase();
  if (activeWallets.has(wallet)) throw new Error("A wallet action is already in progress. Resume the pending swap.");
  if (typeof navigator === "undefined" || !navigator.locks) {
    throw new Error("This browser cannot safely coordinate wallet actions. Use a browser with Web Locks support.");
  }
  activeWallets.add(wallet);
  try {
    await navigator.locks.request(`nest:swap-wallet:${wallet}`, { ifAvailable: true }, async (lock) => {
      if (!lock) throw new Error("Another tab is handling this wallet. Resume the pending swap there.");
      await run();
    });
  } finally { activeWallets.delete(wallet); }
}

export function clearPendingSwap(address: string, expected: Pick<PendingSwapExecution, "swapId" | "quoteId" | "revision"> | null): void {
  if (typeof window === "undefined") return;
  try {
    const current = readPendingSwap(address);
    if (!expected || !current || current.swapId !== expected.swapId || current.quoteId !== expected.quoteId ||
        current.revision !== expected.revision) return;
    window.localStorage.removeItem(key(address));
  } catch { /* private mode */ }
}
