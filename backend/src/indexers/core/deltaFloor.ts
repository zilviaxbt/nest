import type { IExplorerRepositories } from "../../database/repositories/explorer";
import {
  META_BALANCES_COVERED_FROM,
  META_EXPLORER_DELTA_FLOOR_BLOCK,
  parseDeltaFloor,
} from "../../database/repositories/explorer";

/**
 * The ERC-20 delta floor D (Explorer Plan A PR-0, design §3.5).
 *
 * Balance deltas are applied for exactly the blocks whose `blocks` row a
 * persist transaction newly inserts, at or above D. D is seeded once and never
 * moves, so a late heal of any owed block keeps its deltas whenever it lands —
 * the old covered_from gate dropped them once the block's ts fell below the
 * pruner's line. Below D a novel block applies no delta, as the old gate did.
 */

/**
 * Lowest floor a pruned store can get. fill-explorer-gap.mjs (deleted with
 * this floor, PR-0) applied deltas WITHOUT inserting blocks rows, and block
 * novelty would apply those blocks' deltas a second time if anything ever
 * ingested them. Its runs never left 36.7M–42.0M (the laptop logs reach
 * 41,736,341; the only on-box run covered 41,645,414–41,982,286 and finished
 * 2026-08-22), so a floor of 50M stays clear of all of them.
 *
 * That holds only while no checkout that still carries the script (each one
 * until it pulls PR-0) runs it with --write: a run on an owed range would land
 * above D. Deploy precondition: no --write run since 2026-08-22 and none
 * before PR-0 is live. The seed refuses rather than freeze D under such a run
 * (findStrayTransferBlock).
 */
export const DELTA_FLOOR_MIN_BLOCK = 50_000_000;

export interface DeltaFloorInputs {
  /** meta balances:covered_from as stored; undefined when the pruner never completed a pass. */
  coveredFrom: string | undefined;
  /** First indexed block at or after covered_from (blocks.minNumberSince). */
  firstBlockAtCoverage: number | null;
  /** Lowest block still owed by explorer_gaps (gaps.summary().oldestFrom). */
  oldestOwedBlock: number | null;
  /** Lowest unhealed explorer_blocked_blocks block (gaps.blockedSummary().oldest). */
  oldestBlockedBlock: number | null;
}

/**
 * D = 0 when covered_from is absent (nothing was ever pruned: every novel
 * block is genuinely unapplied). Otherwise
 * D = max(50,000,000, min(first block at/after covered_from, lowest owed gap
 * block, lowest unhealed blocked block)), the min taken over the terms that
 * exist; with none of them, the 50M floor alone.
 */
export function computeDeltaFloor(inputs: DeltaFloorInputs): number {
  if (inputs.coveredFrom === undefined) return 0;
  const terms = [inputs.firstBlockAtCoverage, inputs.oldestOwedBlock, inputs.oldestBlockedBlock].filter(
    (n): n is number => n !== null && Number.isFinite(n),
  );
  const lowest = terms.length > 0 ? Math.min(...terms) : DELTA_FLOOR_MIN_BLOCK;
  return Math.max(DELTA_FLOOR_MIN_BLOCK, lowest);
}

type FloorRepos = Pick<IExplorerRepositories, "meta" | "blocks" | "gaps" | "tokenTransfers">;

/** The stored floor, or undefined when none was seeded; throws on an unreadable value. */
export async function readDeltaFloor(repos: Pick<IExplorerRepositories, "meta">): Promise<number | undefined> {
  return parseDeltaFloor(await repos.meta.get(META_EXPLORER_DELTA_FLOOR_BLOCK));
}

/** Read the seed's inputs. Each is one indexed read; nothing is read when nothing was pruned. */
export async function readDeltaFloorInputs(repos: FloorRepos): Promise<DeltaFloorInputs> {
  const coveredFrom = await repos.meta.get(META_BALANCES_COVERED_FROM);
  if (coveredFrom === undefined) {
    return { coveredFrom, firstBlockAtCoverage: null, oldestOwedBlock: null, oldestBlockedBlock: null };
  }
  // An unparseable line contributes no block term; the floor and the owed
  // terms still bound D, which is the safe direction (never below 50M).
  const ts = Number(coveredFrom);
  const firstBlockAtCoverage = Number.isFinite(ts) ? await repos.blocks.minNumberSince(ts) : null;
  const owed = await repos.gaps.summary();
  const blocked = await repos.gaps.blockedSummary();
  return {
    coveredFrom,
    firstBlockAtCoverage,
    oldestOwedBlock: owed.oldestFrom,
    oldestBlockedBlock: blocked.oldest,
  };
}

export interface DeltaFloorSeed {
  /** The floor in force. */
  block: number;
  /** True when this call stored it; false when it was already stored (or a concurrent seeder won). */
  seeded: boolean;
  /** The inputs this call computed from; null when a floor was already stored. */
  inputs: DeltaFloorInputs | null;
}

/**
 * The lowest block at or above `floor` that is still owed (inside an
 * explorer_gaps range, or an unhealed explorer_blocked_blocks block) yet
 * already holds token_transfers rows with no blocks row; null when there is
 * none. That is the mark fill-explorer-gap.mjs leaves: transfer rows and their
 * deltas but no blocks row, so the block's heal would be novel and apply the
 * deltas again. The healer's own chunks have blocks rows (one it committed
 * before its separate gaps.advance included), as do AddressBackfiller's sparse
 * blocks, so neither counts. Each step is one idx_tt_block seek and one blocks
 * primary-key read, and only a block that holds transfer rows costs a step:
 * an untouched owed range costs a single seek, and the walk grows only with
 * the already-indexed blocks that sit inside owed ranges. It runs only while
 * no floor is stored.
 */
export async function findStrayTransferBlock(repos: FloorRepos, floor: number): Promise<number | null> {
  const found: number[] = [];
  for (const range of await repos.gaps.list()) {
    let from = Math.max(range.fromBlock, floor);
    while (from <= range.toBlock) {
      const n = await repos.tokenTransfers.firstBlockInRange(from, range.toBlock);
      if (n === null) break;
      if ((await repos.blocks.getByNumber(n)) === undefined) {
        found.push(n);
        break;
      }
      from = n + 1;
    }
  }
  const blocked = await repos.gaps.blockedSummary();
  if (blocked.blocks > 0) {
    for (const { blockNumber: n } of await repos.gaps.listBlocked(blocked.blocks)) {
      if (n < floor || (await repos.tokenTransfers.firstBlockInRange(n, n)) === null) continue;
      if ((await repos.blocks.getByNumber(n)) === undefined) found.push(n);
    }
  }
  return found.length > 0 ? Math.min(...found) : null;
}

/**
 * Seed D when it is absent and return the floor in force. Never re-seeds: a
 * stored floor is returned untouched, and the write is insert-if-absent, so
 * two seeders racing store one value and both return it. Called at explorer
 * boot, and by CoreIndexer inside a window transaction if the boot seed did
 * not happen (which also covers stores that never went through boot).
 *
 * Refuses (throws, storing nothing) while an owed block at or above the
 * computed floor carries the fill script's mark (findStrayTransferBlock):
 * frozen under it, D would let the heal apply those deltas a second time.
 * Without a floor no window whose new blocks carry transfers commits, so the
 * explorer stops loudly instead of corrupting balances quietly.
 */
export async function ensureDeltaFloor(repos: FloorRepos): Promise<DeltaFloorSeed> {
  const current = await readDeltaFloor(repos);
  if (current !== undefined) return { block: current, seeded: false, inputs: null };
  const inputs = await readDeltaFloorInputs(repos);
  const floor = computeDeltaFloor(inputs);
  const stray = await findStrayTransferBlock(repos, floor);
  if (stray !== null) {
    throw new Error(
      `refusing to seed explorer:delta_floor_block=${floor}: owed block ${stray} already holds token_transfers ` +
        `rows but no blocks row, the mark of fill-explorer-gap.mjs, which applied their deltas; healing it would ` +
        `apply them again. Windows that carry new transfers stay stopped until a floor is stored by hand`,
    );
  }
  const stored = await repos.tokenTransfers.seedDeltaFloor(floor);
  return { block: stored.block, seeded: stored.seeded, inputs };
}

/**
 * Whether the boot-time token_balances reseed (tokenTransfers.backfillBalances:
 * DELETE everything, then sum the stored transfer rows) must be refused.
 * Returns the reason, or null when it may run. Postgres only, as the design
 * scopes it; EXPLORER_ALLOW_BALANCE_RESEED=1 overrides both reasons.
 */
export function balanceReseedRefusal(opts: {
  dbBackend: "sqlite" | "postgres";
  deltaFloorSet: boolean;
  retentionDays: number;
  allowReseed: boolean;
}): string | null {
  if (opts.dbBackend !== "postgres" || opts.allowReseed) return null;
  if (opts.deltaFloorSet) {
    return "ERC-20 deltas follow block novelty (explorer:delta_floor_block is set); a reseed would replace them with the sum of the surviving transfer rows";
  }
  if (opts.retentionDays > 0) {
    return "EXPLORER_RETENTION_DAYS > 0 prunes token_transfers; a reseed from the surviving rows would shrink every balance";
  }
  return null;
}
