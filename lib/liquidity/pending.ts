import { RH_CHAIN_ID } from "./constants";

export type LiquidityTransaction = {
  owner: string;
  hash: `0x${string}`;
  chainId: number;
  submittedAt: number;
  status: "pending" | "confirmed" | "reverted";
};

const prefix = "nest:liquidity:transaction:";
export const LIQUIDITY_TRANSACTION_EVENT = "nest:liquidity-transaction";
const memory = new Map<string, LiquidityTransaction>();

export function readLiquidityTransaction(owner: string): LiquidityTransaction | null {
  const key = owner.toLowerCase();
  if (typeof window !== "undefined") {
    try {
      const parsed: unknown = JSON.parse(window.localStorage.getItem(prefix + key) ?? "null");
      if (parsed && typeof parsed === "object") {
        const row = parsed as Partial<LiquidityTransaction>;
        if (row.owner === key && row.chainId === RH_CHAIN_ID &&
            /^0x[a-fA-F0-9]{64}$/.test(row.hash ?? "") &&
            Number.isFinite(row.submittedAt) &&
            ["pending", "confirmed", "reverted"].includes(row.status ?? "")) {
          const cached = memory.get(key);
          if (!cached || row.submittedAt! > cached.submittedAt ||
              (row.submittedAt === cached.submittedAt && row.hash === cached.hash && cached.status === "pending" && row.status !== "pending")) {
            memory.set(key, row as LiquidityTransaction);
          }
        }
      }
    } catch { /* The in-memory copy still preserves a hash if storage fails. */ }
  }
  return memory.get(key) ?? null;
}

export function writeLiquidityTransaction(row: LiquidityTransaction): void {
  const stored = { ...row, owner: row.owner.toLowerCase() };
  memory.set(stored.owner, stored);
  if (typeof window !== "undefined") {
    try { window.localStorage.setItem(prefix + stored.owner, JSON.stringify(stored)); }
    catch { /* Broadcast cannot be undone. Keep the hash in memory and in the UI. */ }
    window.dispatchEvent(new Event(LIQUIDITY_TRANSACTION_EVENT));
  }
}

export class LiquidityPendingError extends Error {
  constructor(public readonly hash: `0x${string}`) {
    super("Transaction submitted. Confirmation is still pending; follow the existing transaction before trying again.");
    this.name = "LiquidityPendingError";
  }
}

export function assertNoPendingLiquidity(owner: string): void {
  const row = readLiquidityTransaction(owner);
  if (row?.status === "pending") throw new LiquidityPendingError(row.hash);
}

const submissions = new Set<string>();

/** Reserve before opening the wallet; queued concurrent calls must not broadcast twice. */
export async function withLiquiditySubmissionLock<T>(owner: string, submit: () => Promise<T>): Promise<T> {
  const key = `${RH_CHAIN_ID}:${owner.toLowerCase()}`;
  const busy = () => new Error("A liquidity transaction is already awaiting wallet confirmation. Finish it before continuing.");
  if (submissions.has(key)) throw busy();
  submissions.add(key);
  try {
    if (typeof navigator !== "undefined" && navigator.locks) {
      return await navigator.locks.request(prefix + key, { ifAvailable: true }, async (lock) => {
        if (!lock) throw busy();
        assertNoPendingLiquidity(owner);
        return submit();
      });
    }
    assertNoPendingLiquidity(owner);
    return await submit();
  } finally {
    submissions.delete(key);
  }
}
