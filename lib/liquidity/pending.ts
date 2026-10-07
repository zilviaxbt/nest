import { RH_CHAIN_ID } from "./constants";

/**
 * Where a broadcast liquidity transaction stands.
 *
 * Only "pending" blocks new sends. "confirmed" and "reverted" come from a
 * receipt. The other three end a record without one: "replaced" when another
 * transaction from the wallet took its nonce (a speed-up or cancel in the
 * wallet), "dropped" when the node still had no record of it once its own
 * deadline had passed on chain, and "cleared" when the user cleared it by hand
 * once it was stuck (see isLiquidityTransactionStuck). Those three unblock
 * sends and tell the user to check their wallet, because the replacement may
 * have done the same thing.
 */
export type LiquidityTransactionStatus =
  | "pending"
  | "confirmed"
  | "reverted"
  | "replaced"
  | "dropped"
  | "cleared";

export type LiquidityTransaction = {
  owner: string;
  hash: `0x${string}`;
  chainId: number;
  submittedAt: number;
  status: LiquidityTransactionStatus;
  /** The transaction's nonce once a node has returned it: the evidence for "replaced". */
  nonce?: number;
  /**
   * The deadline in the transaction's own calldata, in unix seconds. The router
   * and the position manager refuse it in any block past this, so from then on it
   * can no longer go through, however late a wallet or relay gets it mined.
   */
  deadline?: number;
};

const STATUSES: readonly LiquidityTransactionStatus[] = [
  "pending",
  "confirmed",
  "reverted",
  "replaced",
  "dropped",
  "cleared",
];

/**
 * How settled a status is. A receipt is proof and outranks the inferred endings,
 * which outrank pending, so a tab that inferred "replaced" still takes another
 * tab's receipt-backed "confirmed" for the same hash, and never the other way.
 */
function settledness(status: LiquidityTransactionStatus): number {
  if (status === "pending") return 0;
  return status === "confirmed" || status === "reverted" ? 2 : 1;
}

/** True when `next` may replace `current` for the same hash; see settledness. */
export function isMoreSettled(next: LiquidityTransactionStatus, current: LiquidityTransactionStatus): boolean {
  return settledness(next) > settledness(current);
}

/**
 * A record still pending this long, with no verdict, may be stuck for good (a
 * wallet that returned a hash it never broadcast, a dropped transaction, a read
 * RPC that is down). Nitro's sequencer includes a valid transaction within
 * seconds, so ten minutes is far past any honest wait. It is one of the two
 * conditions in isLiquidityTransactionStuck; the deadline is the other.
 */
export const LIQUIDITY_STUCK_AFTER_MS = 10 * 60_000;

/** Seconds a liquidity transaction stays valid after it is built: its calldata's deadline. */
export const LIQUIDITY_DEADLINE_SECONDS = 1200;

/**
 * How far past a record's deadline, by this browser's clock, before it may be
 * called stuck. The deadline was set from the same clock, so the margin only has
 * to absorb a clock running fast.
 */
export const LIQUIDITY_DEADLINE_MARGIN_MS = 2 * 60_000;

/**
 * A record's deadline in ms. A row stored without one gets the latest it can
 * have had: the deadline is set before the send, from the same clock.
 */
export function liquidityDeadlineMs(row: LiquidityTransaction): number {
  return (row.deadline ?? Math.floor(row.submittedAt / 1000) + LIQUIDITY_DEADLINE_SECONDS) * 1000;
}

/**
 * True once a pending record may be stuck for good: LIQUIDITY_STUCK_AFTER_MS
 * since the send, and its own deadline past by this browser's clock. From then
 * on the user may clear it by hand, and a hash the node has no record of is
 * dropped automatically once the node's head is past the deadline too. Before
 * the deadline, a hash nobody has seen can still be mined (a wallet holding it
 * behind an earlier transaction, a slow relay), and ending the record then would
 * re-enable the button for a deposit or withdrawal that still goes through.
 */
export function isLiquidityTransactionStuck(row: LiquidityTransaction, now: number): boolean {
  return (
    now - row.submittedAt >= LIQUIDITY_STUCK_AFTER_MS &&
    now >= liquidityDeadlineMs(row) + LIQUIDITY_DEADLINE_MARGIN_MS
  );
}

const prefix = "nest:liquidity:transaction:";
export const LIQUIDITY_TRANSACTION_EVENT = "nest:liquidity-transaction";
const memory = new Map<string, LiquidityTransaction>();

function parseStored(parsed: unknown, key: string): LiquidityTransaction | null {
  if (!parsed || typeof parsed !== "object") return null;
  const row = parsed as Partial<LiquidityTransaction>;
  if (row.owner !== key || row.chainId !== RH_CHAIN_ID) return null;
  if (!/^0x[a-fA-F0-9]{64}$/.test(row.hash ?? "")) return null;
  if (!Number.isFinite(row.submittedAt)) return null;
  if (!STATUSES.includes(row.status as LiquidityTransactionStatus)) return null;
  if (row.nonce !== undefined && !(Number.isSafeInteger(row.nonce) && row.nonce >= 0)) return null;
  if (row.deadline !== undefined && !(Number.isSafeInteger(row.deadline) && row.deadline > 0)) return null;
  return row as LiquidityTransaction;
}

export function readLiquidityTransaction(owner: string): LiquidityTransaction | null {
  const key = owner.toLowerCase();
  if (typeof window !== "undefined") {
    try {
      const row = parseStored(JSON.parse(window.localStorage.getItem(prefix + key) ?? "null"), key);
      if (row) {
        const cached = memory.get(key);
        if (!cached || row.submittedAt > cached.submittedAt ||
            (row.submittedAt === cached.submittedAt && row.hash === cached.hash &&
              isMoreSettled(row.status, cached.status))) {
          memory.set(key, row);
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

/**
 * The user's way out of a record that is stuck with no verdict (see
 * isLiquidityTransactionStuck). Refuses one that is not stuck yet, anything not
 * pending, and any hash other than the one the user was shown, so a stale click
 * cannot clear a newer send.
 */
export function clearStuckLiquidityTransaction(owner: string, hash: string, now = Date.now()): boolean {
  const row = readLiquidityTransaction(owner);
  if (!row || row.hash !== hash || row.status !== "pending") return false;
  if (!isLiquidityTransactionStuck(row, now)) return false;
  writeLiquidityTransaction({ ...row, status: "cleared" });
  return true;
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

/**
 * A second send refused while the first is still open in the wallet. A wallet
 * request that never settles (seen with some WalletConnect sessions) holds the
 * reservation until the page that made it reloads, so the message says so.
 */
export const LIQUIDITY_BUSY_MESSAGE =
  "A liquidity transaction is already open in your wallet. Finish it, or reload the page if it is stuck.";

/** Reserve before opening the wallet; queued concurrent calls must not broadcast twice. */
export async function withLiquiditySubmissionLock<T>(owner: string, submit: () => Promise<T>): Promise<T> {
  const key = `${RH_CHAIN_ID}:${owner.toLowerCase()}`;
  const busy = () => new Error(LIQUIDITY_BUSY_MESSAGE);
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

/** Forgets every record and reservation this module holds in memory. Tests only. */
export function resetLiquidityTransactionsForTests(): void {
  memory.clear();
  submissions.clear();
}
