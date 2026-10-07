import { describe, expect, it } from "vitest";

import type { PgExecutor } from "../../PgDatabase";
import type { IPartitionMaintenanceSession } from "./IExplorerRepositories";
import {
  CATALOG_CHILDREN_SQL,
  CATALOG_LEAF_NAMED_SQL,
  CATALOG_TABLES_SQL,
  DEFAULT_PARTITION_TIMEOUTS,
  LEAF_SIZES_SQL,
  OLD_LOCK_HOLDERS_SQL,
  OLD_TRANSACTIONS_SQL,
  PARTITION_LOCK_SQL,
  PARTITION_UNLOCK_SQL,
  PgPartitionAdmin,
} from "./PgPartitionAdmin";
import { LEAF_NAME_SQL_RE } from "./partitionLayout";

/**
 * The partition manager's SQL, pinned against a fake session (design §1.3,
 * §5.4, amendments A1 and A2). Real-server behaviour (locks, waits, error
 * fields) is the rehearsal's job; this pins the statements, their order and
 * their timeouts, and that every refusal rolls back.
 */

type Responder = (text: string, params: unknown[]) => unknown[] | Error | undefined;

function fakeSession(respond: Responder = () => undefined, opts: { lock?: boolean } = {}) {
  const statements: Array<{ text: string; params: unknown[] }> = [];
  const exec: PgExecutor = {
    query: async <T>(text: string, params?: readonly unknown[]) => {
      const p = [...(params ?? [])];
      statements.push({ text, params: p });
      if (text === PARTITION_LOCK_SQL) return { rows: [{ ok: opts.lock ?? true }] as T[], rowCount: 1 };
      const r = respond(text, p);
      if (r instanceof Error) throw r;
      const rows = (r ?? []) as T[];
      return { rows, rowCount: rows.length };
    },
  };
  const admin = new PgPartitionAdmin((fn) => fn(exec));
  const texts = () => statements.map((s) => s.text);
  return { admin, statements, texts };
}

async function inSession<T>(admin: PgPartitionAdmin, fn: (s: IPartitionMaintenanceSession) => Promise<T>): Promise<T> {
  const out = await admin.withMaintenance(fn);
  if (!out.ran) throw new Error("did not run");
  return out.value;
}

const pgError = (code: string, message = code) => Object.assign(new Error(message), { code });

describe("the maintenance session", () => {
  it("takes the single-instance advisory lock first, sets catalog defaults, and unlocks after", async () => {
    const { admin, texts } = fakeSession();
    await inSession(admin, async () => "x");
    expect(texts()).toEqual([PARTITION_LOCK_SQL, "SET statement_timeout = 30000", "SET lock_timeout = 2000", PARTITION_UNLOCK_SQL]);
    expect(PARTITION_LOCK_SQL).toContain("hashtext('nest:explorer:partmaint')");
    expect(PARTITION_LOCK_SQL).not.toContain("nest:schema:");
  });

  it("does nothing when another session holds the lock", async () => {
    const { admin, texts } = fakeSession(() => undefined, { lock: false });
    let ran = false;
    expect(await admin.withMaintenance(async () => (ran = true))).toEqual({ ran: false });
    expect(ran).toBe(false);
    expect(texts()).toEqual([PARTITION_LOCK_SQL]);
  });
});

describe("readCatalog", () => {
  it("today's plain store: two catalog SELECTs, no children read, nothing else", async () => {
    const { admin, statements } = fakeSession((text) => {
      if (text === CATALOG_TABLES_SQL) {
        return ["logs", "token_transfers", "native_transfers", "transactions"].map((t, i) => ({
          table_name: t, oid: 100 + i, relkind: "r", is_partition: false, check_oid: null, check_validated: null, tail_exists: false,
        }));
      }
      return [];
    });
    const cat = await inSession(admin, (s) => s.readCatalog());
    const sql = statements.slice(3, -1);
    expect(sql.map((s) => s.text)).toEqual([CATALOG_TABLES_SQL, CATALOG_LEAF_NAMED_SQL]);
    expect(sql[0].params).toEqual([["logs", "token_transfers", "native_transfers", "transactions"]]);
    expect(sql[1].params).toEqual([LEAF_NAME_SQL_RE]);
    expect(Object.values(cat.tables).map((t) => [t.relkind, t.legacyRange, t.children.length])).toEqual([
      ["r", null, 0], ["r", null, 0], ["r", null, 0], ["r", null, 0],
    ]);
    expect(cat.others).toEqual([]);
  });

  it("lists the children of partitioned parents only, bounds via relid 0, pending included; strays apart from own children", async () => {
    const { admin, statements } = fakeSession((text) => {
      if (text === CATALOG_TABLES_SQL) {
        return [
          { table_name: "logs", oid: 1, relkind: "p", is_partition: false, check_oid: null, check_validated: null, tail_exists: false },
          { table_name: "token_transfers", oid: 2, relkind: "r", is_partition: false, check_oid: 77, check_validated: true, tail_exists: false },
          { table_name: "native_transfers", oid: 3, relkind: "r", is_partition: false, check_oid: null, check_validated: null, tail_exists: true },
        ];
      }
      if (text === CATALOG_CHILDREN_SQL) {
        return [
          { parent: "logs", oid: 10, name: "logs_legacy", relkind: "r", pending: true, bound: "FOR VALUES FROM (MINVALUE) TO ('84000000')", tuples: "-1", xid_age: "123", reloptions: null },
          { parent: "logs", oid: 11, name: "logs_p0084", relkind: "r", pending: false, bound: "FOR VALUES FROM ('84000000') TO ('85000000')", tuples: 5, xid_age: 9, reloptions: ["a=1"] },
        ];
      }
      if (text === CATALOG_LEAF_NAMED_SQL) {
        return [
          { oid: 10, name: "logs_legacy", relkind: "r", is_partition: true, parent: "logs" },
          { oid: 11, name: "logs_p0084", relkind: "r", is_partition: true, parent: "logs" },
          { oid: 20, name: "native_transfers_p0090", relkind: "r", is_partition: true, parent: "native_transfers_tail" },
          { oid: 21, name: "logs_p0099", relkind: "r", is_partition: false, parent: null },
        ];
      }
      return [];
    });
    const cat = await inSession(admin, (s) => s.readCatalog());
    expect(statements.find((s) => s.text === CATALOG_CHILDREN_SQL)?.params).toEqual([[1]]);
    expect(CATALOG_CHILDREN_SQL).toContain("pg_get_expr(ch.relpartbound, 0)");
    expect(cat.tables.logs.children).toEqual([
      { name: "logs_legacy", oid: 10, relkind: "r", pending: true, bound: { kind: "range", lo: -Infinity, hi: 84_000_000 }, tuples: 0, xidAge: 123, reloptions: null },
      { name: "logs_p0084", oid: 11, relkind: "r", pending: false, bound: { kind: "range", lo: 84_000_000, hi: 85_000_000 }, tuples: 5, xidAge: 9, reloptions: ["a=1"] },
    ]);
    expect(cat.tables.token_transfers.legacyRange).toEqual({ oid: 77, validated: true });
    expect(cat.tables.native_transfers.tailExists).toBe(true);
    expect(cat.tables.transactions.relkind).toBeNull();
    expect(cat.others.map((o) => o.name)).toEqual(["native_transfers_p0090", "logs_p0099"]);
  });
});

describe("leaf creation (design §1.3)", () => {
  it("one transaction: BEGIN, LOCAL 3 s lock / 60 s statement timeouts, the four statements, COMMIT", async () => {
    const { admin, texts } = fakeSession();
    await inSession(admin, (s) => s.createLeaf({ table: "native_transfers", name: "native_transfers_p0085", lo: 85e6, hi: 86e6 }));
    expect(texts().slice(3, -1)).toEqual([
      "BEGIN",
      "SET LOCAL lock_timeout = 3000",
      "SET LOCAL statement_timeout = 60000",
      "CREATE TABLE public.native_transfers_p0085 (LIKE public.native_transfers INCLUDING DEFAULTS INCLUDING STORAGE INCLUDING COMPRESSION) WITH (autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_cost_delay = 10, autovacuum_analyze_scale_factor = 0.1, autovacuum_analyze_threshold = 500000)",
      "ALTER TABLE public.native_transfers_p0085 ADD CONSTRAINT native_transfers_p0085_pkey PRIMARY KEY (block_number, tx_hash)",
      "ALTER TABLE public.native_transfers ATTACH PARTITION public.native_transfers_p0085 FOR VALUES FROM (85000000) TO (86000000)",
      "COMMIT",
    ]);
  });

  it("a failure rolls the whole leaf back and surfaces", async () => {
    const { admin, texts } = fakeSession((t) => (t.includes("ATTACH") ? pgError("55P03", "lock timeout") : undefined));
    await expect(
      inSession(admin, (s) => s.createLeaf({ table: "logs", name: "logs_p0085", lo: 85e6, hi: 86e6 })),
    ).rejects.toMatchObject({ code: "55P03" });
    expect(texts()).toContain("ROLLBACK");
    expect(texts()).not.toContain("COMMIT");
  });
});

describe("retirement statements (design §5.4, amendment A2)", () => {
  it("DETACH ... CONCURRENTLY: each statement on its own, statement_timeout 10 min, lock_timeout 0, then verified", async () => {
    const { admin, texts } = fakeSession((t) => (t.startsWith("SELECT c.oid") ? [{ oid: 5, relkind: "r", is_partition: false, inherits: false }] : undefined));
    expect(await inSession(admin, (s) => s.detachConcurrently("logs", "logs_p0084"))).toBe("detached");
    const sql = texts().slice(3, -1);
    expect(sql.slice(0, 3)).toEqual([
      `SET statement_timeout = ${DEFAULT_PARTITION_TIMEOUTS.detachStatementMs}`,
      "SET lock_timeout = 0",
      "ALTER TABLE public.logs DETACH PARTITION public.logs_p0084 CONCURRENTLY",
    ]);
    expect(DEFAULT_PARTITION_TIMEOUTS.detachStatementMs).toBe(600_000);
    expect(sql).not.toContain("BEGIN");
    expect(sql).toContain("SET statement_timeout = 30000"); // defaults restored after
  });

  it("a DETACH cut short after phase 1 reports the leaf pending; otherwise the error surfaces", async () => {
    const pending = fakeSession((t) =>
      t.includes("CONCURRENTLY") ? pgError("57014", "canceling statement due to statement timeout") : t.includes("inhdetachpending AS pending") ? [{ pending: true }] : undefined,
    );
    expect(await inSession(pending.admin, (s) => s.detachConcurrently("logs", "logs_p0084"))).toBe("pending");
    const before = fakeSession((t) => (t.includes("CONCURRENTLY") ? pgError("57014") : t.includes("inhdetachpending AS pending") ? [] : undefined));
    await expect(inSession(before.admin, (s) => s.detachConcurrently("logs", "logs_p0084"))).rejects.toMatchObject({ code: "57014" });
    const other = fakeSession((t) => (t.includes("CONCURRENTLY") ? pgError("55000", "already pending detach") : undefined));
    await expect(inSession(other.admin, (s) => s.detachConcurrently("logs", "logs_p0084"))).rejects.toMatchObject({ code: "55000" });
  });

  it("FINALIZE runs under lock_timeout 30 s and statement_timeout 60 s; a timeout is reported, not thrown", async () => {
    const { admin, texts } = fakeSession();
    expect(await inSession(admin, (s) => s.finalizeDetach("transactions", "transactions_legacy"))).toBe("detached");
    expect(texts().slice(3, 6)).toEqual([
      "SET lock_timeout = 30000",
      "SET statement_timeout = 60000",
      "ALTER TABLE public.transactions DETACH PARTITION public.transactions_legacy FINALIZE",
    ]);
    const slow = fakeSession((t) => (t.includes("FINALIZE") ? pgError("55P03") : undefined));
    expect(await inSession(slow.admin, (s) => s.finalizeDetach("logs", "logs_p0084"))).toBe("timeout");
  });

  it("the A2 pre-checks: old lock holders on parent and leaf, old transactions, anti-wraparound vacuum", async () => {
    const { admin, statements } = fakeSession((t) => (t === OLD_TRANSACTIONS_SQL ? [{ old: true }] : [{ held: false, running: false }]));
    await inSession(admin, async (s) => {
      expect(await s.oldLockHolders(["public.logs", "public.logs_p0084"], 30)).toBe(false);
      expect(await s.oldTransactions(30)).toBe(true);
      expect(await s.wraparoundVacuumRunning("logs_p0084")).toBe(false);
    });
    expect(statements.find((s) => s.text === OLD_LOCK_HOLDERS_SQL)?.params).toEqual([["public.logs", "public.logs_p0084"], 30]);
    expect(OLD_LOCK_HOLDERS_SQL).toMatch(/l\.pid IS NULL AND EXISTS \(\s*SELECT 1 FROM pg_prepared_xacts/); // an old prepared transaction counts
    expect(OLD_TRANSACTIONS_SQL).toMatch(/backend_type = 'client backend'/);
    expect(OLD_TRANSACTIONS_SQL).toMatch(/pg_prepared_xacts/);
    await expect(inSession(admin, (s) => s.oldLockHolders(["public.blocks"], 30))).rejects.toThrow(/not a history leaf/);
  });

  it("DROP of a detached leaf: one transaction, its own lock (2 s), re-verified under it, then DROP", async () => {
    const facts = { oid: 9, relkind: "r", is_partition: false, inherits: false };
    const checks = [{ def: "CHECK (((block_number IS NOT NULL) AND (block_number >= '84000000'::bigint) AND (block_number < '85000000'::bigint)))" }];
    const ok = fakeSession((t) => (t.startsWith("SELECT c.oid") ? [facts] : t.includes("pg_get_constraintdef") ? checks : undefined));
    expect(await inSession(ok.admin, (s) => s.dropDetachedLeaf("logs_p0084", 85_000_000))).toBe("dropped");
    expect(ok.texts().slice(3, -1)).toEqual([
      "BEGIN",
      "SET LOCAL lock_timeout = 2000",
      "SET LOCAL statement_timeout = 30000",
      "LOCK TABLE ONLY public.logs_p0084 IN ACCESS EXCLUSIVE MODE",
      expect.stringContaining("SELECT c.oid"),
      expect.stringContaining("pg_get_constraintdef"),
      "DROP TABLE public.logs_p0084",
      "COMMIT",
    ]);
    // Refused under the lock: above the storage floor, still a partition, no CHECK, not plain.
    for (const [label, f, c, max] of [
      ["above the floor", facts, checks, 84_999_999],
      ["still a partition", { ...facts, is_partition: true }, checks, 85_000_000],
      ["inherits", { ...facts, inherits: true }, checks, 85_000_000],
      ["no CHECK", facts, [], 85_000_000],
      ["not plain", { ...facts, relkind: "p" }, checks, 85_000_000],
    ] as const) {
      const r = fakeSession((t) => (t.startsWith("SELECT c.oid") ? [f] : t.includes("pg_get_constraintdef") ? [...c] : undefined));
      expect([label, await inSession(r.admin, (s) => s.dropDetachedLeaf("logs_p0084", max))]).toEqual([label, "refused"]);
      expect(r.texts()).toContain("ROLLBACK");
      expect(r.texts().some((x) => x.startsWith("DROP TABLE"))).toBe(false);
    }
    const busy = fakeSession((t) => (t.startsWith("LOCK TABLE") ? pgError("55P03") : undefined));
    expect(await inSession(busy.admin, (s) => s.dropDetachedLeaf("logs_p0084", 85e6))).toBe("timeout");
    await expect(inSession(ok.admin, (s) => s.dropDetachedLeaf("blocks", 85e6))).rejects.toThrow();
  });
});

describe("the stale-CHECK drop (amendment A1)", () => {
  it("LOCK TABLE ONLY (4 s), re-check on the locked relation, ALTER TABLE ONLY ... DROP CONSTRAINT", async () => {
    const { admin, texts } = fakeSession((t) =>
      t.includes("has_check") ? [{ oid: 42, relkind: "r", is_partition: false, has_check: true }] : undefined,
    );
    expect(await inSession(admin, (s) => s.dropLegacyRange("logs", 42))).toBe("dropped");
    expect(texts().slice(3, -1)).toEqual([
      "BEGIN",
      "SET LOCAL lock_timeout = 4000",
      "SET LOCAL statement_timeout = 30000",
      "LOCK TABLE ONLY public.logs IN ACCESS EXCLUSIVE MODE",
      expect.stringContaining("has_check"),
      "ALTER TABLE ONLY public.logs DROP CONSTRAINT logs_legacy_range",
      "COMMIT",
    ]);
  });

  it("rolls back when the locked relation changed: another oid, partitioned, a partition, or no CHECK", async () => {
    for (const r of [
      { oid: 43, relkind: "r", is_partition: false, has_check: true },
      { oid: 42, relkind: "p", is_partition: false, has_check: true },
      { oid: 42, relkind: "r", is_partition: true, has_check: true },
      { oid: 42, relkind: "r", is_partition: false, has_check: false },
    ]) {
      const s = fakeSession((t) => (t.includes("has_check") ? [r] : undefined));
      expect(await inSession(s.admin, (x) => x.dropLegacyRange("logs", 42))).toBe("changed");
      expect(s.texts()).toContain("ROLLBACK");
      expect(s.texts().some((x) => x.includes("DROP CONSTRAINT"))).toBe(false);
    }
  });
});

describe("strays and sizes", () => {
  it("an unattached leaf-named table is dropped only when empty, re-checked under its lock", async () => {
    const plain = { oid: 3, relkind: "r", is_partition: false, inherits: false };
    const empty = fakeSession((t) => (t.startsWith("SELECT c.oid") ? [plain] : t.includes("has_rows") ? [{ has_rows: false }] : undefined));
    expect(await inSession(empty.admin, (s) => s.dropStrayLeaf("logs_p0090"))).toBe("dropped");
    expect(empty.texts()).toContain("DROP TABLE public.logs_p0090");
    const full = fakeSession((t) => (t.startsWith("SELECT c.oid") ? [plain] : t.includes("has_rows") ? [{ has_rows: true }] : undefined));
    expect(await inSession(full.admin, (s) => s.dropStrayLeaf("logs_p0090"))).toBe("not-empty");
    expect(full.texts().some((t) => t.startsWith("DROP"))).toBe(false);
    const attached = fakeSession((t) => (t.startsWith("SELECT c.oid") ? [{ ...plain, is_partition: true }] : undefined));
    expect(await inSession(attached.admin, (s) => s.dropStrayLeaf("logs_p0090"))).toBe("changed");
    const gone = fakeSession((t) => (t.startsWith("LOCK") ? pgError("42P01") : undefined));
    expect(await inSession(gone.admin, (s) => s.dropStrayLeaf("logs_p0090"))).toBe("changed");
  });

  it("sizes: the attached, not detach-pending leaves of the given tables only (A2), nothing for none", async () => {
    const { admin, statements } = fakeSession((t) => (t === LEAF_SIZES_SQL ? [{ parent: "logs", name: "logs_p0084", bytes: "8192" }] : undefined));
    expect([...(await inSession(admin, (s) => s.leafSizes(["logs"])))]).toEqual([["logs_p0084", 8192]]);
    expect(LEAF_SIZES_SQL).toContain("NOT i.inhdetachpending");
    expect(statements.find((s) => s.text === LEAF_SIZES_SQL)?.params).toEqual([["logs"]]);
    const none = fakeSession();
    await inSession(none.admin, (s) => s.leafSizes([]));
    expect(none.texts()).not.toContain(LEAF_SIZES_SQL);
  });
});
