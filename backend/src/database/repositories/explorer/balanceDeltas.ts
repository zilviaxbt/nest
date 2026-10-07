/**
 * ERC-20 balance delta arithmetic, shared by CoreIndexer (which decides WHICH
 * transfers count) and both token_balances writers (which only add). Pure: no
 * I/O, no dialect.
 *
 * The rules are the ones PgTokenTransferRepository.upsertMany applied inline
 * until 2026-10-07 (Explorer Plan A PR-0), moved here unchanged so that the
 * decision about which transfers feed balances could leave the repository.
 */

/** One additive token_balances change: `delta` is a raw uint256-scale integer. */
export interface BalanceDelta {
  token: string;
  address: string;
  delta: bigint;
}

/** The fields of a stored or decoded ERC-20 transfer the arithmetic reads. */
export interface TransferAmount {
  token: string;
  from: string;
  to: string;
  amount: string;
}

/** The (token, address) conflict key of token_balances, as one sortable string. */
function balanceKey(token: string, address: string): string {
  return `${token}|${address}`;
}

/**
 * Parse a transfer amount the way the delta path always has: the integer part
 * of a decimal string, as a BigInt (raw uint256 values overflow a double).
 * Returns null for a value that is not an integer string; such a transfer
 * contributes nothing instead of failing the whole window.
 */
export function parseTransferAmount(amount: string | null | undefined): bigint | null {
  try {
    return BigInt(String(amount ?? "0").split(".")[0] || "0");
  } catch {
    return null;
  }
}

/**
 * Accumulates per-(token, address) deltas in BigInt: +amount to the
 * recipient, -amount from the sender. One entry per key, so the additive
 * upsert can never hit the same conflict target twice in one statement. A
 * zero amount adds nothing; a self-transfer nets to an entry of 0, exactly as
 * the inline path did.
 */
export class BalanceDeltaAccumulator {
  private readonly deltas = new Map<string, BalanceDelta>();

  public get size(): number {
    return this.deltas.size;
  }

  public addTransfer(t: TransferAmount): void {
    const amount = parseTransferAmount(t.amount);
    if (amount === null) return;
    this.add(t.token, t.to, amount);
    this.add(t.token, t.from, -amount);
  }

  /** Entries sorted by the (token, address) conflict key — see {@link mergeBalanceDeltas}. */
  public toSortedArray(): BalanceDelta[] {
    return mergeBalanceDeltas([...this.deltas.values()]);
  }

  private add(token: string, address: string, delta: bigint): void {
    if (delta === 0n) return;
    const key = balanceKey(token, address);
    const cur = this.deltas.get(key);
    if (cur) cur.delta += delta;
    else this.deltas.set(key, { token, address, delta });
  }
}

/**
 * Merge entries that share a (token, address) key and sort by that key with a
 * plain string compare. The sort is the deadlock guard every token_balances
 * writer shares (see sortByConflictKey in PgExplorerRepositories): two
 * transactions upserting overlapping keys must lock them in one total order,
 * and this is the order the inline path used. The merge makes the writer safe
 * for any caller: Postgres rejects an ON CONFLICT DO UPDATE statement that
 * reaches one row twice. Never mutates its input.
 */
export function mergeBalanceDeltas(deltas: readonly BalanceDelta[]): BalanceDelta[] {
  const merged = new Map<string, BalanceDelta>();
  for (const d of deltas) {
    const key = balanceKey(d.token, d.address);
    const cur = merged.get(key);
    if (cur) cur.delta += d.delta;
    else merged.set(key, { token: d.token, address: d.address, delta: d.delta });
  }
  return [...merged.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, d]) => d);
}

/**
 * Parse a stored delta floor (meta `explorer:delta_floor_block`). Absent is
 * undefined; anything other than a non-negative safe integer throws, because
 * a floor nobody can read must stop the balance path rather than guess.
 */
export function parseDeltaFloor(raw: string | null | undefined): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  const n = Number(raw);
  if (raw.trim() === "" || !Number.isSafeInteger(n) || n < 0) {
    throw new Error(`explorer:delta_floor_block holds ${JSON.stringify(raw)}, not a block number`);
  }
  return n;
}
