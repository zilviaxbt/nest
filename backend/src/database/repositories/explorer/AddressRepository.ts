import type { Database as SqliteDatabase, Statement } from "better-sqlite3";

import type { AddressEntity, AddressStat, EntityType } from "../../../types";

interface StatRow {
  address: string;
  first_seen_ts: number;
  last_seen_ts: number;
  first_seen_block: number;
  last_seen_block: number;
  sent_count: number;
  recv_count: number;
  is_contract: number;
  created_contracts: number;
}

interface EntityRow {
  address: string;
  chain_id: number;
  entity_type: string;
  entity_subtype: string | null;
  display_name: string | null;
  confidence: number;
  source: string;
  created_at: number;
  updated_at: number;
}

export interface AddressTouch {
  address: string;
  /** First-seen timestamp for this touch (also the last-seen ts unless `lastTs` is given). */
  ts: number;
  /** First-seen block for this touch (also the last-seen block unless `lastBlock` is given). */
  block: number;
  /** Last-seen ts when a single touch spans a range (window aggregation). Defaults to `ts`. */
  lastTs?: number;
  /** Last-seen block when a single touch spans a range. Defaults to `block`. */
  lastBlock?: number;
  sent?: number;
  recv?: number;
  isContract?: boolean;
  createdContracts?: number;
}

/** Per-address activity stats + canonical entity classification. */
export class AddressRepository {
  private readonly touchStmt: Statement;
  private readonly getStmt: Statement;
  private readonly upsertEntityStmt: Statement;
  private readonly getEntityStmt: Statement;
  private readonly applyTx: (touches: AddressTouch[]) => void;

  constructor(db: SqliteDatabase) {
    this.touchStmt = db.prepare(`
      INSERT INTO address_stats
        (address, first_seen_ts, last_seen_ts, first_seen_block, last_seen_block,
         sent_count, recv_count, is_contract, created_contracts)
      VALUES
        (@address, @ts, @lastTs, @block, @lastBlock, @sent, @recv, @isContract, @createdContracts)
      ON CONFLICT(address) DO UPDATE SET
        first_seen_ts=MIN(first_seen_ts, @ts),
        last_seen_ts=MAX(last_seen_ts, @lastTs),
        first_seen_block=MIN(first_seen_block, @block),
        last_seen_block=MAX(last_seen_block, @lastBlock),
        sent_count=sent_count + @sent,
        recv_count=recv_count + @recv,
        is_contract=MAX(is_contract, @isContract),
        created_contracts=created_contracts + @createdContracts
    `);
    this.getStmt = db.prepare(`SELECT * FROM address_stats WHERE address = ?`);
    this.upsertEntityStmt = db.prepare(`
      INSERT INTO address_entities
        (address, chain_id, entity_type, entity_subtype, display_name, confidence, source, created_at, updated_at)
      VALUES
        (@address, @chainId, @entityType, @entitySubtype, @displayName, @confidence, @source, @createdAt, @updatedAt)
      ON CONFLICT(address) DO UPDATE SET
        entity_type=excluded.entity_type, entity_subtype=excluded.entity_subtype,
        display_name=COALESCE(excluded.display_name, address_entities.display_name),
        confidence=excluded.confidence, source=excluded.source, updated_at=excluded.updated_at
    `);
    this.getEntityStmt = db.prepare(`SELECT * FROM address_entities WHERE address = ?`);
    this.applyTx = db.transaction((touches: AddressTouch[]) => {
      for (const t of touches) {
        this.touchStmt.run({
          address: t.address.toLowerCase(),
          ts: t.ts,
          lastTs: t.lastTs ?? t.ts,
          block: t.block,
          lastBlock: t.lastBlock ?? t.block,
          sent: t.sent ?? 0,
          recv: t.recv ?? 0,
          isContract: t.isContract ? 1 : 0,
          createdContracts: t.createdContracts ?? 0,
        });
      }
    });
  }

  public touchMany(touches: AddressTouch[]): void {
    if (touches.length) this.applyTx(touches);
  }

  public get(address: string): AddressStat | undefined {
    const r = this.getStmt.get(address.toLowerCase()) as StatRow | undefined;
    if (!r) return undefined;
    return {
      address: r.address,
      firstSeenTs: r.first_seen_ts,
      lastSeenTs: r.last_seen_ts,
      firstSeenBlock: r.first_seen_block,
      lastSeenBlock: r.last_seen_block,
      sentCount: r.sent_count,
      recvCount: r.recv_count,
      isContract: r.is_contract,
      createdContracts: r.created_contracts,
    };
  }

  public upsertEntity(entity: AddressEntity): void {
    this.upsertEntityStmt.run({
      ...entity,
      address: entity.address.toLowerCase(),
    });
  }

  public getEntity(address: string): AddressEntity | undefined {
    const r = this.getEntityStmt.get(address.toLowerCase()) as EntityRow | undefined;
    if (!r) return undefined;
    return {
      address: r.address,
      chainId: r.chain_id,
      entityType: r.entity_type as EntityType,
      entitySubtype: r.entity_subtype,
      displayName: r.display_name,
      confidence: r.confidence,
      source: r.source,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }
}
