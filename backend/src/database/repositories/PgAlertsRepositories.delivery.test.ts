import { readFileSync } from "node:fs";
import { join } from "node:path";

import BetterSqlite3 from "better-sqlite3";
import { describe, expect, it } from "vitest";

import type { AlertContactLink } from "../../types";
import type { PgExecutor } from "../PgDatabase";
import {
  CONTACT_DELIVERED_GRANULARITY_SEC,
  OUTBOX_CLAIM_LEASE_SEC,
  createPgAlertsRepositories,
} from "./PgAlertsRepositories";

/**
 * The delivery half of the alerts storage contract: contacts, link codes and
 * the outbox. Same method as PgAlertsRepositories.test.ts — a fake executor
 * records every statement (no Postgres runs here) — plus, wherever the
 * contract is WHICH ROWS a statement touches, the statement the repository
 * actually emitted is replayed over fixture rows in in-memory SQLite. Nothing
 * is restated: parameters are inlined and, for the claim, the two Postgres-only
 * spellings are rewritten mechanically (see `sqliteClaim`), so the predicate
 * under test is production's own.
 *
 * What SQLite cannot show is pinned as text: FOR UPDATE SKIP LOCKED (SQLite
 * has no row locks) and array_remove (no arrays).
 */

interface Scripted {
  rows?: unknown[];
  rowCount?: number;
}

function fakeRepos() {
  const statements: Array<{ text: string; params: unknown[] }> = [];
  const results: Scripted[] = [];
  let transactions = 0;
  const exec: PgExecutor = {
    query: async <T>(text: string, params?: readonly unknown[]) => {
      statements.push({ text, params: [...(params ?? [])] });
      const next = results.shift() ?? {};
      const rows = (next.rows ?? []) as T[];
      return { rows, rowCount: next.rowCount ?? rows.length };
    },
  };
  const pg = {
    exec,
    withTransaction: (fn: (e: PgExecutor) => Promise<unknown>) => {
      transactions += 1;
      return fn(exec);
    },
  };
  const repos = createPgAlertsRepositories(pg as never, 10);
  return { statements, results, repos, transactions: () => transactions };
}

const OWNER = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
const OTHER = "0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359";

const contactRow = {
  owner: OWNER,
  channel: "DISCORD",
  destination: "enc:v1:AAAA",
  destination_hash: "h1",
  verified: false,
  created_at: 100,
  label: "nest-alerts",
  enabled: true,
  suspended_at: null,
  suspend_reason: null,
  last_delivered_at: null,
  fail_streak: 0,
  verify_code_hash: "c1",
  verify_expires_at: 1000,
  verify_attempts: 0,
  meta: { webhookId: "123456789012344821" },
};

const link: AlertContactLink = {
  owner: OWNER,
  channel: "DISCORD",
  destination: "enc:v1:BBBB",
  destinationHash: "h2",
  label: "alerts",
  meta: { webhookId: "123456789012340001" },
  verified: false,
  verifyCodeHash: "c2",
  verifyExpiresAt: 2000,
  linkedAt: 500,
};

// ------------------------------ SQLite replay kit ------------------------------

/** Inline `$N` placeholders as SQL literals, highest N first so $1 never eats $10. */
function inline(text: string, params: readonly unknown[]): string {
  let sql = text;
  for (let i = params.length; i >= 1; i -= 1) {
    const value = params[i - 1];
    let literal: string;
    if (value === null || value === undefined) literal = "NULL";
    else if (typeof value === "number") literal = String(value);
    else if (typeof value === "boolean") literal = value ? "1" : "0";
    else if (typeof value === "string") literal = `'${value.replace(/'/g, "''")}'`;
    else literal = `'${JSON.stringify(value).replace(/'/g, "''")}'`;
    sql = sql.split(`$${i}`).join(literal);
  }
  return sql;
}

const SQLITE_CONTACTS = `
  CREATE TABLE alert_contacts (
    owner TEXT NOT NULL, channel TEXT NOT NULL, destination TEXT NOT NULL,
    verified INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL DEFAULT 0,
    label TEXT, enabled INTEGER NOT NULL DEFAULT 1, suspended_at INTEGER, suspend_reason TEXT,
    last_delivered_at INTEGER, fail_streak INTEGER NOT NULL DEFAULT 0,
    verify_code_hash TEXT, verify_expires_at INTEGER, verify_attempts INTEGER NOT NULL DEFAULT 0,
    meta TEXT NOT NULL DEFAULT '{}', destination_hash TEXT,
    PRIMARY KEY (owner, channel, destination)
  );`;
const SQLITE_UNIQUE = `CREATE UNIQUE INDEX ux_alert_contacts_owner_channel ON alert_contacts (owner, channel);`;

/** Seed one live, suspended, mid-streak DISCORD contact for OWNER. */
function seedContact(db: BetterSqlite3.Database): void {
  db.exec(`INSERT INTO alert_contacts
    (owner, channel, destination, destination_hash, verified, created_at, label, enabled,
     suspended_at, suspend_reason, last_delivered_at, fail_streak, verify_code_hash,
     verify_expires_at, verify_attempts, meta)
    VALUES ('${OWNER}', 'DISCORD', 'enc:v1:AAAA', 'h1', 1, 100, 'old', 0,
            300, 'revoked', 250, 7, NULL, NULL, 2, '{"webhookId":"1"}')`);
}

async function capturedUpsert(replace: boolean, over: Partial<AlertContactLink> = {}) {
  const { statements, results, repos } = fakeRepos();
  // replace: [SELECT ... FOR UPDATE, INSERT ... DO UPDATE]; else [INSERT ... DO NOTHING, SELECT].
  results.push({ rows: replace ? [{ hit: 1 }] : [] }, { rows: replace ? [contactRow] : [] });
  await repos.contacts.upsertLinked({ ...link, ...over }, { replace });
  const insert = statements.find((s) => s.text.includes("INSERT INTO alert_contacts"));
  if (!insert) throw new Error("no insert captured");
  return inline(insert.text, insert.params);
}

// ---------------------------------- contacts ----------------------------------

describe("PgAlertContactsRepository reads", () => {
  it("findActive is one probe behind the deliverable predicate", async () => {
    const { statements, results, repos } = fakeRepos();
    results.push({ rows: [{ ...contactRow, verified: true }] });

    const found = await repos.contacts.findActive(OWNER, "DISCORD");

    expect(statements).toHaveLength(1);
    expect(statements[0].text).toContain("owner=$1 AND channel=$2 AND verified AND enabled AND suspended_at IS NULL");
    expect(statements[0].params).toEqual([OWNER, "DISCORD"]);
    expect(found).toMatchObject({ owner: OWNER, channel: "DISCORD", destinationHash: "h1", meta: contactRow.meta });
  });

  it("listActiveByOwners is ONE ANY probe over deduped owners, and no SQL for none", async () => {
    const { statements, results, repos } = fakeRepos();
    expect(await repos.contacts.listActiveByOwners([])).toEqual([]);
    expect(statements).toHaveLength(0);

    results.push({ rows: [contactRow] });
    await repos.contacts.listActiveByOwners([OWNER, OTHER, OWNER]);
    expect(statements).toHaveLength(1);
    expect(statements[0].text).toContain("owner = ANY($1) AND verified AND enabled AND suspended_at IS NULL");
    expect(statements[0].params).toEqual([[OWNER, OTHER]]);
  });

  it("maps every column, and an unknown stored suspend reason to null rather than a guess", async () => {
    const { results, repos } = fakeRepos();
    results.push({ rows: [{ ...contactRow, suspended_at: 9, suspend_reason: "mystery", fail_streak: 3 }] });
    const [c] = await repos.contacts.list(OWNER);
    expect(c).toEqual({
      owner: OWNER,
      channel: "DISCORD",
      destination: "enc:v1:AAAA",
      destinationHash: "h1",
      verified: false,
      createdAt: 100,
      label: "nest-alerts",
      enabled: true,
      suspendedAt: 9,
      suspendReason: null,
      lastDeliveredAt: null,
      failStreak: 3,
      verifyCodeHash: "c1",
      verifyExpiresAt: 1000,
      verifyAttempts: 0,
      meta: contactRow.meta,
    });
  });
});

describe("PgAlertContactsRepository.upsertLinked — the unique-index conflict path", () => {
  it("replace=false inserts with ON CONFLICT (owner, channel) DO NOTHING and reports created", async () => {
    const { statements, results, repos, transactions } = fakeRepos();
    results.push({ rows: [contactRow] });

    const out = await repos.contacts.upsertLinked(link, { replace: false });

    expect(out.outcome).toBe("created");
    expect(statements).toHaveLength(1);
    expect(transactions()).toBe(0);
    expect(statements[0].text).toContain("ON CONFLICT (owner, channel) DO NOTHING");
    expect(statements[0].params).toEqual([
      OWNER, "DISCORD", "enc:v1:BBBB", "h2", false, 500, "alerts", "c2", 2000, link.meta,
    ]);
  });

  it("replace=false on an existing contact writes nothing and returns the EXISTING row as a conflict", async () => {
    const { statements, results, repos } = fakeRepos();
    results.push({ rows: [] }, { rows: [contactRow] });

    const out = await repos.contacts.upsertLinked(link, { replace: false });

    expect(out.outcome).toBe("conflict");
    expect(out.contact?.destination).toBe("enc:v1:AAAA");
    expect(statements).toHaveLength(2);
    expect(statements[1].text).toContain("SELECT * FROM alert_contacts WHERE owner=$1 AND channel=$2");
    expect(statements.some((s) => s.text.includes("DO UPDATE"))).toBe(false);
  });

  it("replace=true locks the pair, then overwrites it wholesale in one transaction", async () => {
    const { statements, results, repos, transactions } = fakeRepos();
    results.push({ rows: [{ hit: 1 }] }, { rows: [contactRow] });

    const out = await repos.contacts.upsertLinked(link, { replace: true });

    expect(out.outcome).toBe("replaced");
    expect(transactions()).toBe(1);
    expect(statements[0].text).toContain("FOR UPDATE");
    expect(statements[1].text).toContain("ON CONFLICT (owner, channel) DO UPDATE SET");
    for (const reset of [
      "enabled = TRUE",
      "suspended_at = NULL",
      "suspend_reason = NULL",
      "fail_streak = 0",
      "verify_attempts = 0",
      "destination = excluded.destination",
      "destination_hash = excluded.destination_hash",
    ]) {
      expect(statements[1].text).toContain(reset);
    }
  });

  it("replace=true with no prior row reports created", async () => {
    const { results, repos } = fakeRepos();
    results.push({ rows: [] }, { rows: [contactRow] });
    expect((await repos.contacts.upsertLinked(link, { replace: true })).outcome).toBe("created");
  });

  it("the schema declares the arbiter index the ON CONFLICT clauses name", () => {
    // Without it Postgres refuses ON CONFLICT (owner, channel) outright (42P10).
    const ddl = readFileSync(join(__dirname, "..", "..", "..", "db", "postgres", "schema-alerts.sql"), "utf8");
    expect(ddl).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS ux_alert_contacts_owner_channel\s+ON alert_contacts \(owner, channel\);/,
    );
  });

  describe("replayed in SQLite over a real unique index", () => {
    it("a second destination for the same wallet+channel is refused, the first one kept", async () => {
      const sql = await capturedUpsert(false);
      const db = new BetterSqlite3(":memory:");
      try {
        db.exec(SQLITE_CONTACTS + SQLITE_UNIQUE);
        seedContact(db);
        expect(db.prepare(sql).all()).toEqual([]);
        expect(db.prepare("SELECT destination FROM alert_contacts").all()).toEqual([{ destination: "enc:v1:AAAA" }]);
      } finally {
        db.close();
      }
    });

    it("a different wallet, or a different channel, is not a conflict", async () => {
      const db = new BetterSqlite3(":memory:");
      try {
        db.exec(SQLITE_CONTACTS + SQLITE_UNIQUE);
        seedContact(db);
        expect(db.prepare(await capturedUpsert(false, { owner: OTHER })).all()).toHaveLength(1);
        expect(db.prepare(await capturedUpsert(false, { channel: "TELEGRAM", destination: "42" })).all()).toHaveLength(1);
        expect(db.prepare("SELECT COUNT(*) AS n FROM alert_contacts").get()).toEqual({ n: 3 });
      } finally {
        db.close();
      }
    });

    it("replace overwrites the one row and clears suspension, streak and attempts", async () => {
      const db = new BetterSqlite3(":memory:");
      try {
        db.exec(SQLITE_CONTACTS + SQLITE_UNIQUE);
        seedContact(db);
        db.prepare(await capturedUpsert(true)).all();
        expect(db.prepare("SELECT * FROM alert_contacts").all()).toEqual([
          {
            owner: OWNER,
            channel: "DISCORD",
            destination: "enc:v1:BBBB",
            destination_hash: "h2",
            verified: 0,
            created_at: 500,
            label: "alerts",
            enabled: 1,
            suspended_at: null,
            suspend_reason: null,
            last_delivered_at: null,
            fail_streak: 0,
            verify_code_hash: "c2",
            verify_expires_at: 2000,
            verify_attempts: 0,
            meta: JSON.stringify(link.meta),
          },
        ]);
      } finally {
        db.close();
      }
    });

    it("re-linking the SAME destination (a Telegram re-link from one chat) is a replace, not a PK error", async () => {
      const db = new BetterSqlite3(":memory:");
      try {
        db.exec(SQLITE_CONTACTS + SQLITE_UNIQUE);
        seedContact(db);
        db.prepare(await capturedUpsert(true, { destination: "enc:v1:AAAA", destinationHash: "h1" })).all();
        expect(db.prepare("SELECT COUNT(*) AS n, MAX(enabled) AS enabled FROM alert_contacts").get()).toEqual({
          n: 1,
          enabled: 1,
        });
      } finally {
        db.close();
      }
    });

    it("without the unique index the statement cannot even run — the index is load-bearing", async () => {
      const sql = await capturedUpsert(false);
      const db = new BetterSqlite3(":memory:");
      try {
        db.exec(SQLITE_CONTACTS); // the five-column era: PK (owner, channel, destination) only
        expect(() => db.prepare(sql)).toThrow(/ON CONFLICT clause does not match/);
      } finally {
        db.close();
      }
    });
  });
});

describe("PgAlertContactsRepository state writes", () => {
  it("setEnabled flips the owner's switch and returns the row (null when absent)", async () => {
    const { statements, results, repos } = fakeRepos();
    results.push({ rows: [{ ...contactRow, enabled: false }] }, { rows: [] });
    expect((await repos.contacts.setEnabled(OWNER, "DISCORD", false))?.enabled).toBe(false);
    expect(statements[0].text).toContain("SET enabled=$3 WHERE owner=$1 AND channel=$2");
    expect(statements[0].text).not.toContain("suspended_at");
    expect(await repos.contacts.setEnabled(OWNER, "DISCORD", true)).toBeNull();
  });

  it("suspend keeps the first reason and drops queued sends only when it changed something", async () => {
    const { statements, results, repos, transactions } = fakeRepos();
    results.push({ rowCount: 1 }, { rowCount: 3 });
    expect(await repos.contacts.suspend(OWNER, "DISCORD", "revoked", 700)).toBe(true);
    expect(transactions()).toBe(1);
    expect(statements[0].text).toContain("AND suspended_at IS NULL");
    expect(statements[0].params).toEqual([OWNER, "DISCORD", "revoked", 700]);
    expect(statements[1].text).toContain("UPDATE alert_outbox SET status='dropped'");
    expect(statements[1].params).toEqual([OWNER, "DISCORD", "contact suspended: revoked"]);

    results.push({ rowCount: 0 });
    expect(await repos.contacts.suspend(OWNER, "DISCORD", "blocked", 800)).toBe(false);
    expect(statements).toHaveLength(3);
  });

  it("suspendByDestination suspends every wallet behind one chat and drops each one's queue", async () => {
    const { statements, results, repos } = fakeRepos();
    results.push({ rows: [{ owner: OWNER, channel: "TELEGRAM" }, { owner: OTHER, channel: "TELEGRAM" }] });

    const hit = await repos.contacts.suspendByDestination("hash", "blocked", 900);

    expect(hit).toEqual([
      { owner: OWNER, channel: "TELEGRAM" },
      { owner: OTHER, channel: "TELEGRAM" },
    ]);
    expect(statements[0].text).toContain("WHERE destination_hash=$1 AND suspended_at IS NULL");
    expect(statements[0].params).toEqual(["hash", "blocked", 900]);
    expect(statements.slice(1).map((s) => s.params[0])).toEqual([OWNER, OTHER]);
  });

  it("recordDelivered is change-gated to one write per contact per granularity window", async () => {
    const { statements, repos } = fakeRepos();
    await repos.contacts.recordDelivered(OWNER, "TELEGRAM", 10_000);
    expect(statements[0].params).toEqual([OWNER, "TELEGRAM", 10_000, 10_000 - CONTACT_DELIVERED_GRANULARITY_SEC]);

    // Which rows it writes, replayed: a clean streak with a fresh stamp is left alone.
    const db = new BetterSqlite3(":memory:");
    try {
      db.exec(SQLITE_CONTACTS);
      db.exec(`INSERT INTO alert_contacts (owner, channel, destination, fail_streak, last_delivered_at) VALUES
        ('fresh', 'TELEGRAM', '1', 0, 9990),
        ('stale', 'TELEGRAM', '2', 0, 9900),
        ('never', 'TELEGRAM', '3', 0, NULL),
        ('failing', 'TELEGRAM', '4', 5, 9995)`);
      for (const owner of ["fresh", "stale", "never", "failing"]) {
        const { statements: s, repos: r } = fakeRepos();
        await r.contacts.recordDelivered(owner, "TELEGRAM", 10_000);
        db.exec(inline(s[0].text, s[0].params));
      }
      expect(db.prepare("SELECT owner, fail_streak, last_delivered_at FROM alert_contacts ORDER BY owner").all()).toEqual([
        { owner: "failing", fail_streak: 0, last_delivered_at: 10_000 },
        { owner: "fresh", fail_streak: 0, last_delivered_at: 9990 },
        { owner: "never", fail_streak: 0, last_delivered_at: 10_000 },
        { owner: "stale", fail_streak: 0, last_delivered_at: 10_000 },
      ]);
    } finally {
      db.close();
    }
  });

  it("bumpFailStreak suspends as unreachable exactly at the threshold, replayed", async () => {
    const db = new BetterSqlite3(":memory:");
    try {
      db.exec(SQLITE_CONTACTS);
      db.exec(`INSERT INTO alert_contacts (owner, channel, destination, fail_streak, suspended_at, suspend_reason) VALUES
        ('a', 'DISCORD', 'x', 22, NULL, NULL),
        ('b', 'DISCORD', 'y', 23, NULL, NULL),
        ('c', 'DISCORD', 'z', 23, 50, 'revoked')`);
      const replay = async (owner: string) => {
        const capture = fakeRepos();
        await capture.repos.contacts.bumpFailStreak(owner, "DISCORD", 777, 24);
        return db.prepare(inline(capture.statements[0].text, capture.statements[0].params)).all();
      };
      expect(await replay("a")).toEqual([{ fail_streak: 23, suspended_at: null }]);
      expect(await replay("b")).toEqual([{ fail_streak: 24, suspended_at: 777 }]);
      // Already suspended: untouched, keeps its first reason.
      expect(await replay("c")).toEqual([]);
      expect(db.prepare("SELECT owner, suspend_reason FROM alert_contacts ORDER BY owner").all()).toEqual([
        { owner: "a", suspend_reason: null },
        { owner: "b", suspend_reason: "unreachable" },
        { owner: "c", suspend_reason: "revoked" },
      ]);
    } finally {
      db.close();
    }
  });

  it("bumpFailStreak drops the queue only when it suspended, and clamps the threshold to 1", async () => {
    const { statements, results, repos } = fakeRepos();
    results.push({ rows: [{ fail_streak: 3, suspended_at: null }] });
    expect(await repos.contacts.bumpFailStreak(OWNER, "DISCORD", 1, 24)).toEqual({ failStreak: 3, suspended: false });
    expect(statements).toHaveLength(1);

    results.push({ rows: [{ fail_streak: 1, suspended_at: 2 }] }, { rowCount: 4 });
    expect(await repos.contacts.bumpFailStreak(OWNER, "DISCORD", 2, 0)).toEqual({ failStreak: 1, suspended: true });
    expect(statements[1].params[3]).toBe(1);
    expect(statements[2].text).toContain("UPDATE alert_outbox SET status='dropped'");

    results.push({ rows: [] });
    expect(await repos.contacts.bumpFailStreak(OWNER, "DISCORD", 3, 24)).toBeNull();
  });

  it("delete strips the channel from the owner's rules and drops its queue, in one transaction", async () => {
    const { statements, results, repos, transactions } = fakeRepos();
    results.push({ rowCount: 1 }, { rowCount: 2 }, { rowCount: 1 });

    expect(await repos.contacts.delete(OWNER, "DISCORD")).toBe(true);

    expect(transactions()).toBe(1);
    expect(statements[0].text).toContain("DELETE FROM alert_contacts WHERE owner=$1 AND channel=$2");
    expect(statements[1].text).toContain("SET channels = array_remove(channels, $2)");
    // Change-gated: rules that never named the channel are not rewritten.
    expect(statements[1].text).toContain("WHERE owner=$1 AND $2 = ANY(channels)");
    expect(statements[2].text).toContain("UPDATE alert_outbox SET status='dropped'");
    expect(statements[2].params).toEqual([OWNER, "DISCORD", "contact removed"]);
  });

  it("countByChannel is one GROUP BY that returns counts, never a destination", async () => {
    const { statements, results, repos } = fakeRepos();
    results.push({ rows: [{ channel: "TELEGRAM", c: "3" }, { channel: "DISCORD", c: 1 }] });
    expect(await repos.contacts.countByChannel()).toEqual({ TELEGRAM: 3, DISCORD: 1 });
    expect(statements[0].text).toContain("SELECT channel, COUNT(*)::bigint AS c FROM alert_contacts GROUP BY channel");
    expect(statements[0].text).not.toContain("destination");
  });

  it("delete of an absent contact touches nothing else", async () => {
    const { statements, results, repos } = fakeRepos();
    results.push({ rowCount: 0 });
    expect(await repos.contacts.delete(OWNER, "TELEGRAM")).toBe(false);
    expect(statements).toHaveLength(1);
  });
});

// --------------------------------- link codes ---------------------------------

describe("PgAlertLinkCodeRepository", () => {
  const CODE = "A".repeat(43);

  it("create stores the code with its TTL", async () => {
    const { statements, results, repos } = fakeRepos();
    results.push({
      rows: [{ code: CODE, owner: OWNER, channel: "TELEGRAM", created_at: 100, expires_at: 700, consumed_at: null }],
    });
    const created = await repos.linkCodes.create({
      code: CODE,
      owner: OWNER,
      channel: "TELEGRAM",
      createdAt: 100,
      expiresAt: 700,
    });
    expect(created).toEqual({ code: CODE, owner: OWNER, channel: "TELEGRAM", createdAt: 100, expiresAt: 700, consumedAt: null });
    expect(statements[0].params).toEqual([CODE, OWNER, "TELEGRAM", 100, 700]);
  });

  it("consume is single use and TTL-bound — replayed over real rows", async () => {
    const db = new BetterSqlite3(":memory:");
    try {
      db.exec(`CREATE TABLE alert_link_codes (code TEXT PRIMARY KEY, owner TEXT NOT NULL, channel TEXT NOT NULL,
                 created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, consumed_at INTEGER);
               INSERT INTO alert_link_codes VALUES ('live', 'w1', 'TELEGRAM', 0, 600, NULL),
                                                   ('old', 'w2', 'TELEGRAM', 0, 600, NULL);`);
      const gate = async (code: string, now: number) => {
        const { statements, repos } = fakeRepos();
        await repos.linkCodes.consume(code, "TELEGRAM", now);
        return db.prepare(inline(statements[0].text, statements[0].params)).all();
      };
      expect(await gate("live", 599)).toEqual([{ owner: "w1" }]);
      expect(await gate("live", 599)).toEqual([]); // spent
      expect(await gate("old", 600)).toEqual([]); // expires_at is exclusive
      expect(db.prepare("SELECT code, consumed_at FROM alert_link_codes ORDER BY code").all()).toEqual([
        { code: "live", consumed_at: 599 },
        { code: "old", consumed_at: null },
      ]);
    } finally {
      db.close();
    }
  });

  it("consume with a link writes the contact as a REPLACE inside the same transaction", async () => {
    const { statements, results, repos, transactions } = fakeRepos();
    results.push({ rows: [{ owner: OWNER }] }, { rows: [] }, { rows: [{ ...contactRow, channel: "TELEGRAM" }] });

    const out = await repos.linkCodes.consume(CODE, "TELEGRAM", 300, {
      destination: "987654321",
      destinationHash: "th",
      label: "@nestfan",
      verified: true,
      linkedAt: 300,
    });

    expect(transactions()).toBe(1);
    expect(out).toMatchObject({ ok: true, owner: OWNER, link: { outcome: "created" } });
    expect(statements[0].text).toContain("consumed_at IS NULL AND expires_at > $3");
    expect(statements[1].text).toContain("FOR UPDATE");
    expect(statements[2].text).toContain("ON CONFLICT (owner, channel) DO UPDATE SET");
    // The owner comes from the code, never from the caller.
    expect(statements[2].params.slice(0, 3)).toEqual([OWNER, "TELEGRAM", "987654321"]);
  });

  it("tells unknown, used and expired codes apart, and links nothing for any of them", async () => {
    const { statements, results, repos } = fakeRepos();
    results.push({ rows: [] }, { rows: [] });
    expect(await repos.linkCodes.consume(CODE, "TELEGRAM", 1)).toEqual({ ok: false, reason: "unknown" });

    results.push({ rows: [] }, { rows: [{ owner: OWNER, consumed_at: 5 }] });
    expect(await repos.linkCodes.consume(CODE, "TELEGRAM", 9)).toEqual({ ok: false, reason: "used", owner: OWNER });

    results.push({ rows: [] }, { rows: [{ owner: OWNER, consumed_at: null }] });
    expect(
      await repos.linkCodes.consume(CODE, "TELEGRAM", 9, {
        destination: "1",
        destinationHash: "x",
        label: null,
        verified: true,
        linkedAt: 9,
      }),
    ).toEqual({ ok: false, reason: "expired", owner: OWNER });
    expect(statements.some((s) => s.text.includes("INSERT INTO alert_contacts"))).toBe(false);
  });

  it("prunes expired codes in bounded chunks", async () => {
    const { statements, results, repos } = fakeRepos();
    results.push({ rowCount: 12 });
    expect(await repos.linkCodes.pruneExpiredChunk(1000, 500)).toBe(12);
    expect(statements[0].text).toContain("WHERE expires_at < $1 OR consumed_at < $1");
    expect(statements[0].text).toContain("LIMIT $2");
    expect(statements[0].params).toEqual([1000, 500]);
  });

  it("prunes codes that expired OR were consumed before the cutoff, nothing live — replayed", async () => {
    const db = new BetterSqlite3(":memory:");
    try {
      db.exec(`CREATE TABLE alert_link_codes (code TEXT PRIMARY KEY, owner TEXT NOT NULL, channel TEXT NOT NULL,
                 created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, consumed_at INTEGER);
               INSERT INTO alert_link_codes VALUES
                 ('expired',  'w', 'TELEGRAM', 0, 900, NULL),
                 ('consumed', 'w', 'TELEGRAM', 0, 5000, 950),
                 ('fresh',    'w', 'TELEGRAM', 0, 5000, NULL),
                 ('justused', 'w', 'TELEGRAM', 0, 5000, 1000);`);
      const { statements, repos } = fakeRepos();
      await repos.linkCodes.pruneExpiredChunk(1000, 10);
      db.prepare(inline(statements[0].text, statements[0].params)).run();
      expect(db.prepare("SELECT code FROM alert_link_codes ORDER BY code").all()).toEqual([
        { code: "fresh" },
        { code: "justused" },
      ]);
    } finally {
      db.close();
    }
  });
});

// ----------------------------------- outbox -----------------------------------

describe("PgAlertOutboxRepository", () => {
  /**
   * The claim's two Postgres-only spellings, rewritten for SQLite: the
   * ARRAY(...) InitPlan becomes the equivalent IN (...) subquery, and the
   * row-lock clause goes (SQLite has no row locks). Everything else — the
   * due predicate, the order, the limit, the lease — runs as emitted.
   */
  function sqliteClaim(text: string, params: readonly unknown[]): string {
    const pg = inline(text, params);
    const sql = pg.replace("= ANY(ARRAY(", "IN (").replace(/\s*FOR UPDATE SKIP LOCKED\)\)/, ")");
    if (sql === pg) throw new Error("claim statement changed shape — update the rewrite");
    return sql;
  }

  const OUTBOX_DDL = `CREATE TABLE alert_outbox (
      id INTEGER PRIMARY KEY, notification_id INTEGER, owner TEXT NOT NULL, channel TEXT NOT NULL,
      kind TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued', attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER NOT NULL, created_at INTEGER NOT NULL, last_error TEXT);`;

  it("enqueue queues a send that is due now unless told otherwise", async () => {
    const { statements, results, repos } = fakeRepos();
    results.push({ rows: [{ id: 41 }] }, { rows: [{ id: 42 }] });
    expect(await repos.outbox.enqueue({ notificationId: 9, owner: OWNER, channel: "DISCORD", kind: "fire", now: 100 })).toBe(41);
    expect(statements[0].text).toContain("'queued',0");
    expect(statements[0].params).toEqual([9, OWNER, "DISCORD", "fire", 100, 100]);
    await repos.outbox.enqueue({ owner: OWNER, channel: "TELEGRAM", kind: "test", now: 100, nextAttemptAt: 130 });
    expect(statements[1].params).toEqual([null, OWNER, "TELEGRAM", "test", 130, 100]);
  });

  it("claimDue is one FOR UPDATE SKIP LOCKED statement that leases what it claims", async () => {
    const { statements, results, repos } = fakeRepos();
    results.push({ rows: [] });
    expect(await repos.outbox.claimDue(0, 100)).toEqual([]);
    expect(statements).toHaveLength(0);

    await repos.outbox.claimDue(25, 1000);
    expect(statements).toHaveLength(1);
    const text = statements[0].text;
    expect(text).toContain("FOR UPDATE SKIP LOCKED");
    expect(text).toContain("id = ANY(ARRAY(");
    expect(text).toContain("WHERE status = 'queued' AND next_attempt_at <= $1");
    expect(text).toContain("SET attempts = attempts + 1, next_attempt_at = $3");
    expect(statements[0].params).toEqual([1000, 25, 1000 + OUTBOX_CLAIM_LEASE_SEC]);
  });

  it("claims only due queued rows, oldest first, up to the limit — and a lease hides them — replayed", async () => {
    const db = new BetterSqlite3(":memory:");
    try {
      db.exec(OUTBOX_DDL);
      db.exec(`INSERT INTO alert_outbox (id, owner, channel, kind, status, attempts, next_attempt_at, created_at) VALUES
        (1, 'w', 'DISCORD', 'fire', 'queued', 0, 950, 900),
        (2, 'w', 'DISCORD', 'fire', 'queued', 0, 900, 900),
        (3, 'w', 'DISCORD', 'fire', 'queued', 0, 1500, 900),
        (4, 'w', 'DISCORD', 'fire', 'sent', 1, 100, 900),
        (5, 'w', 'DISCORD', 'fire', 'dropped', 3, 100, 900),
        (6, 'w', 'TELEGRAM', 'test', 'queued', 2, 990, 900)`);
      const claim = async (limit: number, now: number) => {
        const { statements, repos } = fakeRepos();
        await repos.outbox.claimDue(limit, now);
        return (db.prepare(sqliteClaim(statements[0].text, statements[0].params)).all() as Array<{ id: number }>)
          .map((r) => r.id)
          .sort((a, b) => a - b);
      };

      // Due at 1000: 2 (900), 1 (950), 6 (990); 3 is future, 4/5 are settled.
      expect(await claim(2, 1000)).toEqual([1, 2]);
      // The two leased rows are invisible to the next claim; 6 is next.
      expect(await claim(10, 1000)).toEqual([6]);
      expect(await claim(10, 1000)).toEqual([]);
      expect(db.prepare("SELECT id, attempts, next_attempt_at FROM alert_outbox WHERE id IN (1,2,6) ORDER BY id").all()).toEqual([
        { id: 1, attempts: 1, next_attempt_at: 1000 + OUTBOX_CLAIM_LEASE_SEC },
        { id: 2, attempts: 1, next_attempt_at: 1000 + OUTBOX_CLAIM_LEASE_SEC },
        { id: 6, attempts: 3, next_attempt_at: 1000 + OUTBOX_CLAIM_LEASE_SEC },
      ]);
      // A worker that died mid-send: once the lease runs out the rows are due again (at-least-once).
      expect(await claim(10, 1000 + OUTBOX_CLAIM_LEASE_SEC)).toEqual([1, 2, 6]);
      // Settled rows never come back, however late.
      expect(await claim(10, 1_000_000)).not.toContain(4);
    } finally {
      db.close();
    }
  });

  it("returns claimed rows in id order, mapped", async () => {
    const { results, repos } = fakeRepos();
    const row = (id: number) => ({
      id,
      notification_id: null,
      owner: OWNER,
      channel: "DISCORD",
      kind: "verify",
      status: "queued",
      attempts: 1,
      failures: 2,
      next_attempt_at: 60,
      created_at: 1,
      last_error: null,
    });
    results.push({ rows: [row(9), row(3)] });
    const claimed = await repos.outbox.claimDue(5, 0);
    expect(claimed.map((c) => c.id)).toEqual([3, 9]);
    expect(claimed[0]).toEqual({
      id: 3,
      notificationId: null,
      owner: OWNER,
      channel: "DISCORD",
      kind: "verify",
      status: "queued",
      attempts: 1,
      failures: 2,
      nextAttemptAt: 60,
      createdAt: 1,
      lastError: null,
    });
  });

  it("a row read before `failures` existed maps to zero failures", async () => {
    const { results, repos } = fakeRepos();
    results.push({
      rows: [
        {
          id: 1,
          notification_id: 5,
          owner: OWNER,
          channel: "TELEGRAM",
          kind: "fire",
          status: "queued",
          attempts: 1,
          next_attempt_at: 60,
          created_at: 1,
          last_error: null,
        },
      ],
    });
    expect((await repos.outbox.claimDue(5, 0))[0].failures).toBe(0);
  });

  it("settles only queued rows, and caps the stored error", async () => {
    const { statements, results, repos } = fakeRepos();
    results.push({ rowCount: 1 }, { rowCount: 0 }, { rowCount: 1 }, { rowCount: 1 }, { rowCount: 1 });
    expect(await repos.outbox.markSent(1)).toBe(true);
    expect(await repos.outbox.markDropped(2, "x".repeat(2000))).toBe(false);
    expect(await repos.outbox.markRetry(3, 1234, "http 503")).toBe(true);
    expect(await repos.outbox.markRetry(4, 1234, "http 503", true)).toBe(true);
    expect(await repos.outbox.markSent(5, "dry run — not sent")).toBe(true);
    for (const s of statements) expect(s.text).toContain("AND status='queued'");
    expect(statements[0].text).toContain("status='sent', last_error=$2");
    expect(statements[0].params).toEqual([1, null]);
    expect((statements[1].params[1] as string).length).toBeLessThanOrEqual(500);
    expect(statements[2].text).toContain("failures=failures + $4");
    // A wait spends nothing; a transient failure spends one unit of the retry budget.
    expect(statements[2].params).toEqual([3, 1234, "http 503", 0]);
    expect(statements[3].params).toEqual([4, 1234, "http 503", 1]);
    expect(statements[4].params).toEqual([5, "dry run — not sent"]);
  });

  it("markRetry moves the due time and counts only failed attempts — replayed", async () => {
    const db = new BetterSqlite3(":memory:");
    try {
      db.exec(`${OUTBOX_DDL.replace("attempts INTEGER NOT NULL DEFAULT 0,", "attempts INTEGER NOT NULL DEFAULT 0, failures INTEGER NOT NULL DEFAULT 0,")}
        INSERT INTO alert_outbox (id, owner, channel, kind, status, attempts, next_attempt_at, created_at) VALUES
          (1, 'w', 'DISCORD', 'fire', 'queued', 1, 60, 0),
          (2, 'w', 'DISCORD', 'fire', 'sent', 1, 60, 0);`);
      const apply = async (fn: (r: ReturnType<typeof fakeRepos>["repos"]) => Promise<unknown>) => {
        const { statements, repos } = fakeRepos();
        await fn(repos);
        db.prepare(inline(statements[0].text, statements[0].params)).run();
      };
      await apply((r) => r.outbox.markRetry(1, 100, "waiting", false));
      await apply((r) => r.outbox.markRetry(1, 104, "transient: http 502", true));
      await apply((r) => r.outbox.markRetry(2, 999, "x", true));
      expect(db.prepare("SELECT id, failures, next_attempt_at, last_error FROM alert_outbox ORDER BY id").all()).toEqual([
        { id: 1, failures: 1, next_attempt_at: 104, last_error: "transient: http 502" },
        { id: 2, failures: 0, next_attempt_at: 60, last_error: null },
      ]);
    } finally {
      db.close();
    }
  });

  it("hasDue is one EXISTS probe on the due predicate — replayed", async () => {
    const { statements, results, repos } = fakeRepos();
    results.push({ rows: [{ due: true }] }, { rows: [{ due: false }] });
    expect(await repos.outbox.hasDue(1000)).toBe(true);
    expect(await repos.outbox.hasDue(1000)).toBe(false);
    expect(statements[0].text).toContain("status = 'queued' AND next_attempt_at <= $1");
    expect(statements[0].params).toEqual([1000]);

    const db = new BetterSqlite3(":memory:");
    try {
      db.exec(`${OUTBOX_DDL}
        INSERT INTO alert_outbox (id, owner, channel, kind, status, attempts, next_attempt_at, created_at) VALUES
          (1, 'w', 'DISCORD', 'fire', 'queued', 0, 1500, 900),
          (2, 'w', 'DISCORD', 'fire', 'sent', 1, 100, 900);`);
      const probe = (now: number) =>
        (db.prepare(inline(statements[0].text, [now])).get() as { due: number }).due;
      expect(probe(1000)).toBe(0); // queued but not due; the sent row never counts
      expect(probe(1500)).toBe(1);
    } finally {
      db.close();
    }
  });

  it("countQueued counts queued rows only", async () => {
    const { statements, results, repos } = fakeRepos();
    results.push({ rows: [{ c: "4" }] });
    expect(await repos.outbox.countQueued()).toBe(4);
    expect(statements[0].text).toContain("WHERE status = 'queued'");
  });

  it("the outbox worker's render read: one ANY probe over deduped ids, no SQL for none", async () => {
    const { statements, results, repos } = fakeRepos();
    expect(await repos.notifications.getByIds([])).toEqual([]);
    expect(statements).toHaveLength(0);
    results.push({
      rows: [
        { id: 7, rule_id: 1, owner: OWNER, condition: "TOKEN_VOLUME", fired_at: 5, block_number: 9, payload: { value: 1 }, read: false },
      ],
    });
    const got = await repos.notifications.getByIds([7, 7, 8]);
    expect(statements[0].text).toContain("WHERE id = ANY($1)");
    expect(statements[0].params).toEqual([[7, 8]]);
    expect(got).toEqual([
      { id: 7, ruleId: 1, owner: OWNER, condition: "TOKEN_VOLUME", firedAt: 5, blockNumber: 9, payload: { value: 1 }, read: false },
    ]);
  });

  it("dropQueued and the finished-row prune are bounded and never touch queued sends", async () => {
    const { statements, results, repos } = fakeRepos();
    results.push({ rowCount: 2 }, { rowCount: 7 });
    expect(await repos.outbox.dropQueued(OWNER, "TELEGRAM", "contact removed")).toBe(2);
    expect(statements[0].text).toContain("WHERE owner=$1 AND channel=$2 AND status='queued'");
    expect(await repos.outbox.pruneFinishedChunk(5000, 1000)).toBe(7);
    expect(statements[1].text).toContain("status <> 'queued' AND created_at < $1");
    expect(statements[1].text).toContain("LIMIT $2");
    expect(statements[1].params).toEqual([5000, 1000]);
  });
});

// ------------------------------------ DDL -------------------------------------

describe("schema-alerts.sql stays re-runnable", () => {
  const ddl = readFileSync(join(__dirname, "..", "..", "..", "db", "postgres", "schema-alerts.sql"), "utf8");
  const statements = ddl
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n")
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);

  it("guards every CREATE and every ADD COLUMN with IF NOT EXISTS", () => {
    expect(statements.length).toBeGreaterThan(10);
    for (const s of statements) {
      if (/^CREATE\b/i.test(s)) expect(s).toMatch(/^CREATE (UNIQUE )?(TABLE|INDEX) IF NOT EXISTS/i);
      expect(s).not.toMatch(/ADD COLUMN(?! IF NOT EXISTS)/i);
    }
  });

  it("never builds an index CONCURRENTLY — the boot apply is one implicit transaction", () => {
    expect(ddl).not.toMatch(/CONCURRENTLY/i);
  });

  it("creates the three delivery objects and the outbox's partial claim index", () => {
    expect(ddl).toMatch(/CREATE TABLE IF NOT EXISTS alert_link_codes/);
    expect(ddl).toMatch(/CREATE TABLE IF NOT EXISTS alert_outbox/);
    expect(ddl).toMatch(/notification_id\s+BIGINT REFERENCES alert_notifications\(id\) ON DELETE CASCADE/);
    expect(ddl).toMatch(
      /CREATE INDEX IF NOT EXISTS idx_alert_outbox_due\s+ON alert_outbox \(status, next_attempt_at\) WHERE status = 'queued';/,
    );
    // The retry budget column, in the CREATE and as an upgrade for an older table.
    expect(ddl).toMatch(/failures\s+INTEGER NOT NULL DEFAULT 0,/);
    expect(ddl).toMatch(/ALTER TABLE alert_outbox ADD COLUMN IF NOT EXISTS failures INTEGER NOT NULL DEFAULT 0;/);
    for (const column of [
      "label",
      "enabled",
      "suspended_at",
      "suspend_reason",
      "last_delivered_at",
      "fail_streak",
      "verify_code_hash",
      "verify_expires_at",
      "verify_attempts",
      "meta",
      "destination_hash",
    ]) {
      expect(ddl).toMatch(new RegExp(`ADD COLUMN IF NOT EXISTS ${column} `));
    }
  });
});
