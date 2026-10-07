import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

/**
 * The boot DDL is partition-safe (Explorer Plan A PR-3, design §1.2, §8.1).
 *
 * schema-explorer.sql and schema-alerts.sql run at every explorer boot whose
 * fingerprint changed, as one implicit transaction. Once the cutover has
 * partitioned logs, token_transfers, native_transfers and transactions:
 *   - a CREATE INDEX naming one of them SHARE-locks the parent and every
 *     partition for the whole file's transaction, stalling every insert;
 *   - an ALTER TABLE ... SET on a partitioned parent fails (42809) and the
 *     boot crash-loops (the file retries only 55P03);
 *   - an ALTER TABLE ... ADD COLUMN IF NOT EXISTS requests ACCESS EXCLUSIVE on
 *     the parent and every partition, even as a no-op.
 * So neither file may name those four tables outside their own CREATE TABLE
 * IF NOT EXISTS, which is a lock-free no-op over an existing table of either
 * shape (verified on PostgreSQL 16.14). The parents carry no key, and their
 * columns, NOT NULLs, defaults and pglz pins match production's DDL
 * (prod-facts, 2026-10-06), so the cutover's `LIKE <t>_legacy` and a fresh
 * store produce the same parents. The cutover precondition (design §2.3 #4)
 * runs the same check on the deployed checkout.
 */

const DIR = join(__dirname, "..", "..", "db", "postgres");
const raw = (f: string) => readFileSync(join(DIR, f), "utf8");
/** `--` comments removed (neither file has `--` inside a string literal). */
const sqlOf = (f: string) => raw(f).replace(/--[^\n]*/g, "");
const FILES = ["schema-explorer.sql", "schema-alerts.sql"] as const;
const TABLES = ["logs", "token_transfers", "native_transfers", "transactions"] as const;
const NAME = String.raw`(?:public\.)?(?:"?)(logs|token_transfers|native_transfers|transactions)(?:"?)`;

/** CREATE [UNIQUE] INDEX ... ON [ONLY] <one of the four> (the statement up to its ON). */
const INDEX_ON_HISTORY_RE = new RegExp(
  String.raw`\bCREATE\s+(?:UNIQUE\s+)?INDEX\b[^;]*?\bON\s+(?:ONLY\s+)?${NAME}\s*(?:USING\s+\w+\s*)?\(`,
  "i",
);
/** ALTER TABLE [IF EXISTS] [ONLY] <one of the four> (followed by anything). */
const ALTER_HISTORY_RE = new RegExp(String.raw`\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?${NAME}\b(?!_)`, "i");

/** One column as `name type [pglz] [not null] [default x]`, lower-cased. */
function columnsOf(body: string): string[] {
  return body
    .split(",")
    .map((c) => c.trim().replace(/\s+/g, " ").toLowerCase())
    .filter(Boolean)
    .map((c) => {
      const [name, type] = c.split(" ");
      const pglz = /\bcompression pglz\b/.test(c) ? " pglz" : "";
      const notNull = /\bnot null\b/.test(c) ? " not null" : "";
      const def = /\bdefault ('[^']*'|\S+)/.exec(c);
      return `${name} ${type}${pglz}${notNull}${def ? ` default ${def[1]}` : ""}`;
    });
}

/** Production's columns (prod-facts DDL, 2026-10-06), in table order. */
const PRODUCTION: Record<(typeof TABLES)[number], string[]> = {
  transactions: [
    "hash text not null", "block_number bigint not null", "block_hash text", "ts bigint not null",
    "tx_index integer not null default 0", "from_addr text not null", "to_addr text", "created_contract text",
    "nonce bigint", "value text not null default '0'", "gas text", "gas_price text", "max_fee text",
    "max_priority_fee text", "tx_type integer", "input text pglz not null default '0x'", "method_selector text",
    "method_name text", "status integer", "gas_used text", "effective_gas_price text", "fee text",
    "log_count bigint not null default 0", "token_transfer_count bigint not null default 0", "category text",
    "error text",
  ],
  logs: [
    "tx_hash text not null", "log_index integer not null", "block_number bigint not null", "ts bigint not null",
    "address text not null", "topic0 text", "topic1 text", "topic2 text", "topic3 text",
    "data text pglz not null default '0x'", "event_name text", "decoded text pglz", "decoder text",
  ],
  token_transfers: [
    "chain_id integer not null default 0", "tx_hash text not null", "log_index integer not null",
    "block_number bigint not null", "ts bigint not null", "token text not null", "from_addr text not null",
    "to_addr text not null", "amount text not null default '0'", "decimals integer", "symbol text", "name text",
    "is_mint smallint not null default 0", "is_burn smallint not null default 0",
  ],
  native_transfers: [
    "tx_hash text not null", "block_number bigint not null", "ts bigint not null", "from_addr text not null",
    "to_addr text not null", "value text not null default '0'", "is_internal smallint not null default 0",
  ],
};

describe("the guards themselves", () => {
  it("flag an index or an ALTER on any of the four names, in every spelling, and nothing else", () => {
    expect(INDEX_ON_HISTORY_RE.test("CREATE INDEX IF NOT EXISTS idx_tx_ts ON transactions(ts DESC)")).toBe(true);
    expect(INDEX_ON_HISTORY_RE.test("create unique index x on public.logs using btree (a)")).toBe(true);
    expect(INDEX_ON_HISTORY_RE.test('CREATE INDEX x ON ONLY "native_transfers" (a)')).toBe(true);
    expect(INDEX_ON_HISTORY_RE.test("CREATE INDEX IF NOT EXISTS idx_tt_block ON token_transfers(block_number)")).toBe(true);
    expect(INDEX_ON_HISTORY_RE.test("CREATE INDEX idx_nft_tr_to ON nft_transfers(to_addr)")).toBe(false);
    expect(INDEX_ON_HISTORY_RE.test("CREATE INDEX x ON logs_p0085 (a)")).toBe(false);
    expect(ALTER_HISTORY_RE.test("ALTER TABLE logs SET (autovacuum_vacuum_cost_delay = 10)")).toBe(true);
    expect(ALTER_HISTORY_RE.test("ALTER TABLE IF EXISTS ONLY public.transactions ADD COLUMN IF NOT EXISTS x INT")).toBe(true);
    expect(ALTER_HISTORY_RE.test("ALTER TABLE token_transfers       SET (x = 1)")).toBe(true);
    expect(ALTER_HISTORY_RE.test("ALTER TABLE address_relationships SET (autovacuum_vacuum_cost_delay = 10)")).toBe(false);
    expect(ALTER_HISTORY_RE.test("ALTER TABLE logs_legacy SET (x = 1)")).toBe(false);
  });
});

describe("partition-safe boot DDL (Explorer Plan A PR-3)", () => {
  it.each(FILES)("%s declares no index and no ALTER TABLE on the four history tables", (file) => {
    const sql = sqlOf(file);
    expect(sql).not.toMatch(INDEX_ON_HISTORY_RE);
    expect(sql).not.toMatch(ALTER_HISTORY_RE);
  });

  it.each(FILES)("%s has no PARTITION OF and no CONCURRENTLY outside comments", (file) => {
    const sql = sqlOf(file);
    expect(sql).not.toMatch(/\bPARTITION\s+OF\b/i);
    expect(sql).not.toMatch(/\bCONCURRENTLY\b/i);
  });

  it("names the four tables nowhere but in their own CREATE TABLE IF NOT EXISTS", () => {
    for (const file of FILES) {
      const statements = sqlOf(file).split(";");
      for (const t of TABLES) {
        const naming = statements.filter((s) => new RegExp(String.raw`\b${t}\b(?!_)`, "i").test(s));
        const allowed = naming.filter((s) => new RegExp(String.raw`^\s*CREATE TABLE IF NOT EXISTS ${t} \(`).test(s));
        expect({ file, t, others: naming.length - allowed.length }).toEqual({ file, t, others: 0 });
      }
    }
  });

  it.each(TABLES)("%s is a keyless parent RANGE-partitioned on block_number, with production's columns", (t) => {
    const sql = sqlOf("schema-explorer.sql");
    const m = new RegExp(String.raw`CREATE TABLE IF NOT EXISTS ${t} \(([^;]*)\)\s*PARTITION BY RANGE \(block_number\);`).exec(sql);
    expect(m, `${t} must end in PARTITION BY RANGE (block_number)`).not.toBeNull();
    const body = m![1];
    expect(body).not.toMatch(/\bPRIMARY\s+KEY\b/i);
    expect(body).not.toMatch(/\bUNIQUE\b/i);
    expect(body).not.toMatch(/\bREFERENCES\b|\bCHECK\b/i);
    expect(columnsOf(body)).toEqual(PRODUCTION[t]);
  });

  it("pins pglz on logs.data, logs.decoded and transactions.input, as production does", () => {
    const sql = sqlOf("schema-explorer.sql");
    expect(sql).toMatch(/\bdata\s+TEXT COMPRESSION pglz NOT NULL DEFAULT '0x'/);
    expect(sql).toMatch(/\bdecoded\s+TEXT COMPRESSION pglz,/);
    expect(sql).toMatch(/\binput\s+TEXT COMPRESSION pglz NOT NULL DEFAULT '0x'/);
    expect(sql.match(/COMPRESSION pglz/g)).toHaveLength(3);
  });

  it("keeps the autovacuum throttle for address_relationships, the one table it still applies to here", () => {
    expect(sqlOf("schema-explorer.sql")).toMatch(/ALTER TABLE address_relationships SET \(autovacuum_vacuum_cost_delay = 10\);/);
  });
});
