import type { ILifecycle, ILogger } from "../interfaces";
import type { IExplorerMeta } from "../database/repositories/explorer";
import { EXPLORER_HISTORY_TABLES } from "../database/repositories/explorer/retentionFloors";

/**
 * Meta key prefix the PR-4 cutover script writes during a copy-back
 * (amendment A3): `explorer:partitioning:copyback:<table>` = {"c":C,"s":S,
 * "phase":"swapped"|"suffix"|"copied"|"done",...}. A test pins the script's
 * copy of it.
 */
export const META_EXPLORER_COPYBACK_PREFIX = "explorer:partitioning:copyback:";
/** How often a holding gate reads the copy-back records again. */
export const COPYBACK_GATE_POLL_MS = 30_000;

/**
 * Tables whose copy-back record says "swapped": the table is plain again, but
 * the rows at or above S that the forward consumers read first still sit only
 * in `<table>_tail`. A record that does not parse counts too, so a damaged one
 * holds rather than releases.
 */
export async function copybackTablesMidSuffix(meta: IExplorerMeta): Promise<string[]> {
  const out: string[] = [];
  for (const table of EXPLORER_HISTORY_TABLES) {
    const raw = await meta.get(`${META_EXPLORER_COPYBACK_PREFIX}${table}`);
    if (raw === undefined) continue;
    let phase: unknown;
    try {
      phase = (JSON.parse(raw) as { phase?: unknown } | null)?.phase;
    } catch {
      phase = "unparseable";
    }
    if (phase === "swapped" || phase === "unparseable") out.push(table);
  }
  return out;
}

export interface CopybackConsumerGateDeps {
  readonly meta: IExplorerMeta;
  readonly logger: ILogger;
  /** The explorer role's forward consumers: RelationshipAggregator, NftSaleNormalizer, AlertsEvaluator. */
  readonly consumers: readonly ILifecycle[];
  readonly pollMs?: number;
}

/**
 * Keeps the explorer role's forward consumers from starting while a copy-back
 * is between its swap and the end of its suffix copy (amendment A3, review
 * book-9).
 *
 * The copy-back (runbook paste F2) stops the explorer, swaps each table back
 * to plain, and copies the rows at or above S, the lowest consumer watermark,
 * out of `<table>_tail`; only then does it start the explorer again. An
 * explorer that starts inside that window anyway, because a host power-cycle
 * resurrected it or a deploy restarted it, would have its consumers read
 * blocks whose rows are not in the plain table yet, find nothing, and advance
 * their watermarks past them for good: those blocks' relationships, NFT sales
 * and alert deliveries would never be derived. While any record says
 * "swapped" (or cannot be read) this gate leaves the consumers unstarted and
 * reads the records again every `pollMs`; once none does, it starts them. The
 * rest of the role starts as usual: the live tail and the healer only write,
 * into the plain table, above and inside the range the copy fills.
 *
 * On a store with no copy-back record, which is every store but one in the
 * middle of paste F, it costs four meta reads at boot and changes nothing.
 */
export class CopybackConsumerGate {
  private readonly logger: ILogger;
  private readonly consumers: ReadonlySet<ILifecycle>;
  private held = false;
  private stopped = false;
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly deps: CopybackConsumerGateDeps) {
    this.logger = deps.logger.child("copyback-gate");
    this.consumers = new Set(deps.consumers);
  }

  /** Read the records once, before the role's startables start. A holding gate then polls until it can start them. */
  public async prepare(): Promise<void> {
    if (this.consumers.size === 0 || this.stopped) return;
    const tables = await this.midSuffix();
    if (tables.length === 0) return;
    this.held = true;
    this.logger.error("Forward consumers held: a copy-back swapped tables back and has not copied their suffix yet; they start once it has", {
      tables,
      consumers: [...this.consumers].map((c) => c.constructor.name),
    });
    this.schedule();
  }

  /** Whether the role must leave this startable to the gate, which starts it once no copy-back is mid-suffix. */
  public holds(startable: ILifecycle): boolean {
    return this.held && this.consumers.has(startable);
  }

  /** Stops polling; consumers the gate never started are never started. */
  public stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private async midSuffix(): Promise<string[]> {
    try {
      return await copybackTablesMidSuffix(this.deps.meta);
    } catch (err) {
      this.logger.warn("Copy-back records not readable; the forward consumers stay held", {
        error: err instanceof Error ? err.message : String(err),
      });
      return ["(unreadable)"];
    }
  }

  private schedule(): void {
    this.timer = setTimeout(() => void this.poll(), this.deps.pollMs ?? COPYBACK_GATE_POLL_MS);
    this.timer.unref?.();
  }

  private async poll(): Promise<void> {
    this.timer = undefined;
    if (this.stopped) return;
    const tables = await this.midSuffix();
    if (this.stopped) return;
    if (tables.length > 0) {
      this.schedule();
      return;
    }
    this.held = false;
    this.logger.info("Copy-back suffix copied: starting the held forward consumers", {
      consumers: [...this.consumers].map((c) => c.constructor.name),
    });
    for (const consumer of this.consumers) {
      try {
        await consumer.start();
      } catch (err) {
        this.logger.error("A held forward consumer failed to start", {
          consumer: consumer.constructor.name,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
}
