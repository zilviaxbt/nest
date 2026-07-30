import type { Database as SqliteDatabase, Statement } from "better-sqlite3";

import type { EntityLabel } from "../../../types";

interface LabelRow {
  id: number;
  chain_id: number;
  address: string;
  name: string;
  category: string;
  source: string;
  confidence: number;
  is_public: number;
  origin: string;
  evidence: string | null;
  created_at: number;
  updated_at: number;
}

function toLabel(r: LabelRow): EntityLabel {
  return {
    id: r.id,
    chainId: r.chain_id,
    address: r.address,
    name: r.name,
    category: r.category,
    source: r.source,
    confidence: r.confidence,
    isPublic: r.is_public,
    origin: r.origin as "manual" | "automatic",
    evidence: r.evidence,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/** Multi-label store per address with source + confidence + provenance. */
export class LabelRepository {
  private readonly upsertStmt: Statement;
  private readonly forAddressStmt: Statement;

  constructor(db: SqliteDatabase) {
    this.upsertStmt = db.prepare(`
      INSERT INTO entity_labels
        (chain_id, address, name, category, source, confidence, is_public, origin, evidence, created_at, updated_at)
      VALUES
        (@chainId, @address, @name, @category, @source, @confidence, @isPublic, @origin, @evidence, @createdAt, @updatedAt)
      ON CONFLICT(address, name, source) DO UPDATE SET
        category=excluded.category, confidence=excluded.confidence, is_public=excluded.is_public,
        origin=excluded.origin, evidence=excluded.evidence, updated_at=excluded.updated_at
    `);
    this.forAddressStmt = db.prepare(
      `SELECT * FROM entity_labels WHERE address = ? AND is_public = 1 ORDER BY confidence DESC`,
    );
  }

  public upsert(label: EntityLabel): void {
    this.upsertStmt.run({ ...label, address: label.address.toLowerCase() });
  }

  public forAddress(address: string): EntityLabel[] {
    return (this.forAddressStmt.all(address.toLowerCase()) as LabelRow[]).map(toLabel);
  }

  public forAddresses(addresses: string[]): Map<string, EntityLabel[]> {
    const out = new Map<string, EntityLabel[]>();
    for (const a of addresses) {
      const labels = this.forAddress(a);
      if (labels.length) out.set(a.toLowerCase(), labels);
    }
    return out;
  }
}
