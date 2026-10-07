import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Pool } from "pg";
import { Database } from "../database/Database";
import type { PgDatabase } from "../database/PgDatabase";
import { urlRedactor } from "../shared/redact";
import { NoopLogger } from "../test/kit";
import {
  LOCK_TIMEOUT_MS,
  MONITOR_LOGIN_CHECK_SQL,
  PG_LIST_TABLES_SQL,
  PG_OUTPUT_BUDGET_BYTES,
  SqlConsole,
  consoleSessionSetupSql,
} from "./SqlConsole";

/**
 * The SQL console's Postgres sidebar once Explorer Plan A partitions the
 * history tables (design §4.5): parents, not their leaves, with the leaves'
 * estimates summed, from catalog rows only (amendment A2).
 */
describe("SqlConsole.listTables on Postgres", () => {
  it("one catalog query: plain tables and partitioned parents, never partitions, no partition opened", async () => {
    const seen: string[] = [];
    const pg = {
      query: async (sql: string) => {
        seen.push(sql);
        return [
          { table_name: "blocks", row_count: "51234401" },
          { table_name: "logs", row_count: 118_689_256 },
          { table_name: "fresh_table", row_count: null },
        ];
      },
    } as unknown as PgDatabase;
    const tables = await new SqlConsole({} as never, undefined, pg).listTables("explorer-pg");
    expect(seen).toEqual([PG_LIST_TABLES_SQL]);
    expect(tables).toEqual([
      { name: "blocks", rowCount: 51_234_401 },
      { name: "logs", rowCount: 118_689_256 },
      { name: "fresh_table", rowCount: null },
    ]);
    expect(PG_LIST_TABLES_SQL).toMatch(/c\.relkind IN \('r', 'p'\) AND NOT c\.relispartition/);
    expect(PG_LIST_TABLES_SQL).toMatch(/NOT i\.inhdetachpending/);
    expect(PG_LIST_TABLES_SQL).not.toMatch(/pg_get_expr|_size\(/);
  });
});

/** One statement as the fake Postgres session received it. */
interface SeenStatement {
  readonly text: string;
  /** Sent over the extended protocol (queryMode "extended"). */
  readonly extended: boolean;
  /** The client-side deadline it carried, ms. */
  readonly queryTimeout: number | undefined;
}

interface Answer {
  rows: Array<Record<string, unknown>>;
  fields?: Array<{ name: string }>;
}

/**
 * A fake pg session behind a fake pool. `answer` sees each statement and
 * returns its result or throws its error; a statement it leaves unanswered
 * gets no rows. Nothing here can tell a COMMIT from a ROLLBACK for the caller,
 * so the tests read the statements back.
 */
function fakeSession(answer: (statement: SeenStatement) => Answer | Promise<Answer> | undefined = () => undefined) {
  const seen: SeenStatement[] = [];
  const client = {
    release: vi.fn(),
    end: vi.fn(async () => undefined),
    // What the console meters a session's answers on; a fake never sends a byte.
    connection: { stream: new EventEmitter() },
    query: vi.fn(async (q: string | { text: string; queryMode?: string; query_timeout?: number }) => {
      const statement: SeenStatement =
        typeof q === "string"
          ? { text: q, extended: false, queryTimeout: undefined }
          : { text: q.text, extended: q.queryMode === "extended", queryTimeout: q.query_timeout };
      seen.push(statement);
      return (await answer(statement)) ?? { rows: [] };
    }),
  };
  const pool = { connect: vi.fn(async () => client) };
  return { client, pool, seen };
}

/** What the operator's statement answers with: `n` rows of one `value` column. */
function rows(n: number): Answer {
  return { rows: Array.from({ length: n }, (_, i) => ({ value: i + 1 })), fields: [{ name: "value" }] };
}

/** A writer store whose pool is `session`'s and whose login is `login`. */
function writerOf(session: ReturnType<typeof fakeSession>, login = "nest") {
  return { pool: session.pool, query: vi.fn(async () => [{ name: login }]) };
}

function pgError(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

/** Writes and side effects the console refuses before it opens any session. */
const REFUSED_BEFORE_ANY_SESSION = [
  "INSERT INTO pairs (address) VALUES ('0xabc')",
  "UPDATE pairs SET reserve0 = '0'",
  "DELETE FROM swaps",
  "CREATE TABLE scratch (x int)",
  "DROP TABLE swaps",
  "ALTER TABLE pairs ADD COLUMN x int",
  "TRUNCATE swaps",
  "COMMIT; DELETE FROM pairs",
  "SET TRANSACTION READ WRITE",
  "SELECT 1; SELECT 2",
  "WITH x AS (DELETE FROM pairs RETURNING *) SELECT * FROM x",
  "SELECT * FROM pairs FOR UPDATE",
  "SELECT * INTO TEMP scratch FROM pairs",
  "SELECT set_config('transaction_read_only', 'off', true)",
  "SELECT set_config('search_path','other',false)",
  "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE pid <> pg_backend_pid()",
  "SELECT pg_cancel_backend(1)",
  "SELECT pg_catalog.pg_read_file('/proc/self/environ')",
  "SELECT pg_create_physical_replication_slot('keep_wal', true)",
  "SELECT pg_stat_statements_reset()",
  "SELECT dblink_exec('dbname=nest', 'DELETE FROM pairs')",
  "SELECT query_to_xml('SELECT pg_te' || 'rminate_backend(1)', true, false, '')",
  "SELECT rolname, rolpassword FROM pg_authid",
  `SELECT U&"pg_terminate_backen\\0064"(pid) FROM pg_stat_activity`,
  // A session advisory lock outlives the ROLLBACK, and this key is the one
  // every role's schema apply waits on with no timeout.
  "SELECT pg_advisory_lock(hashtext('nest:schema:' || current_database())), pg_sleep(4)",
  "SELECT pg_catalog.pg_advisory_xact_lock(1)",
  "SELECT pg_try_advisory_lock_shared(hashtext('nest:explorer:partmaint'))",
];

describe("SqlConsole on Postgres without a monitor login (a session from the writer's pool)", () => {
  it("runs one read-only statement over the extended protocol, past an inner LIMIT, then rolls back and destroys the session", async () => {
    const session = fakeSession((s) => (s.extended ? rows(3) : undefined));
    const writer = writerOf(session);
    const result = await new SqlConsole({} as never, writer as never).query("dex-pg", "SELECT * FROM swaps LIMIT 999999", 2);

    expect(session.pool.connect).toHaveBeenCalledTimes(1);
    expect(session.seen.map((s) => s.text)).toEqual([
      consoleSessionSetupSql(5000),
      "SELECT * FROM (SELECT * FROM swaps LIMIT 999999\n) AS nest_console_result LIMIT 3",
      "ROLLBACK",
    ]);
    expect(session.seen[0].text).toBe(
      "BEGIN READ ONLY; SET LOCAL statement_timeout = 5000; SET LOCAL lock_timeout = 1000; " +
        "SET LOCAL idle_in_transaction_session_timeout = 30000; SET LOCAL application_name = 'nest-monitor-sql'",
    );
    // Only the operator's statement rides the extended protocol, where the
    // server itself refuses a second statement; every one carries a deadline.
    expect(session.seen.map((s) => s.extended)).toEqual([false, true, false]);
    expect(session.seen.map((s) => s.queryTimeout)).toEqual([10_000, 10_000, 10_000]);
    expect(session.client.release).toHaveBeenCalledTimes(1);
    expect(session.client.release).toHaveBeenCalledWith(true);
    // No identity check on the writer's own session.
    expect(writer.query).not.toHaveBeenCalled();
    expect(result.rows).toEqual([{ value: 1 }, { value: 2 }]);
    expect(result.truncated).toBe(true);
  });

  it.each([
    ["a LIMIT inside a string", "SELECT 'LIMIT 999999' AS value"],
    ["a LIMIT inside a subquery", "SELECT * FROM (SELECT * FROM swaps LIMIT 5000) AS s"],
    ["a WITH query", "WITH x AS (SELECT * FROM swaps LIMIT 5000) SELECT * FROM x"],
  ])("caps %s with the outer LIMIT", async (_label, sql) => {
    const session = fakeSession((s) => (s.extended ? rows(2) : undefined));
    const result = await new SqlConsole({} as never, writerOf(session) as never).query("dex-pg", sql, 1);
    expect(session.seen[1].text).toBe(`SELECT * FROM (${sql}\n) AS nest_console_result LIMIT 2`);
    expect(result.sql).toBe(session.seen[1].text);
    expect(result.rows).toEqual([{ value: 1 }]);
    expect(result.truncated).toBe(true);
  });

  it.each(REFUSED_BEFORE_ANY_SESSION)("refuses %s before opening a session", async (sql) => {
    const session = fakeSession();
    await expect(new SqlConsole({} as never, writerOf(session) as never).query("dex-pg", sql)).rejects.toThrow(
      /not allowed|only SELECT|must start/,
    );
    expect(session.pool.connect).not.toHaveBeenCalled();
  });

  it.each([
    "SELECT pid, state, query FROM pg_stat_activity",
    "SELECT * FROM pg_locks WHERE NOT granted",
    "SELECT locktype, objid, pid, granted FROM pg_locks WHERE locktype = 'advisory'",
    "SELECT * FROM pg_replication_slots",
    "SELECT relname FROM pg_stat_user_tables ORDER BY n_dead_tup DESC",
  ])("lets the ops read %s through", async (sql) => {
    const session = fakeSession((s) => (s.extended ? rows(1) : undefined));
    await expect(new SqlConsole({} as never, writerOf(session) as never).query("dex-pg", sql)).resolves.toMatchObject({
      rowCount: 1,
    });
    expect(session.seen[1].text).toBe(`SELECT * FROM (${sql}\n) AS nest_console_result LIMIT 201`);
  });

  it("runs EXPLAIN as written, on the same read-only session, still cut at the cap", async () => {
    const session = fakeSession((s) => (s.extended ? rows(5) : undefined));
    const result = await new SqlConsole({} as never, writerOf(session) as never).query(
      "dex-pg",
      "EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM swaps WHERE block_number > 1",
      3,
    );
    expect(session.seen.map((s) => s.text)).toEqual([
      consoleSessionSetupSql(5000),
      "EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM swaps WHERE block_number > 1",
      "ROLLBACK",
    ]);
    expect(result.rowCount).toBe(3);
    expect(result.truncated).toBe(true);
    expect(session.client.release).toHaveBeenCalledWith(true);
  });

  it("refuses a write the keyword check misses: the server's read-only refusal comes back, rolled back, session destroyed", async () => {
    const session = fakeSession((s) => {
      if (s.extended) throw pgError("cannot execute setval() in a read-only transaction", "25006");
      return undefined;
    });
    await expect(
      new SqlConsole({} as never, writerOf(session) as never).query("dex-pg", "SELECT setval('pairs_id_seq', 1)"),
    ).rejects.toThrow("writes are not allowed: cannot execute setval() in a read-only transaction");
    expect(session.seen.at(-1)?.text).toBe("ROLLBACK");
    expect(session.seen.some((s) => /COMMIT/i.test(s.text))).toBe(false);
    expect(session.client.release).toHaveBeenCalledWith(true);
  });

  it("enforces the statement timeout it sets, and destroys the session it cancelled", async () => {
    const session = fakeSession((s) => {
      if (s.extended) throw pgError("canceling statement due to statement timeout", "57014");
      return undefined;
    });
    const console = new SqlConsole({} as never, writerOf(session) as never, undefined, { timeoutMs: 250 });
    await expect(console.query("dex-pg", "SELECT pg_sleep(60)")).rejects.toThrow("query timed out after 250ms");
    expect(session.seen[0].text).toContain("SET LOCAL statement_timeout = 250;");
    expect(session.seen[1].queryTimeout).toBe(5_250);
    expect(session.seen.at(-1)?.text).toBe("ROLLBACK");
    expect(session.client.release).toHaveBeenCalledWith(true);
  });

  it.each([
    ["a lock wait", pgError("canceling statement due to lock timeout", "55P03"), `query timed out after ${LOCK_TIMEOUT_MS}ms waiting for a lock`],
    ["a connection gone silent", new Error("Query read timeout"), "query timed out after 5000ms (the database stopped answering)"],
  ])("reports %s as a timeout and still destroys the session", async (_label, error, message) => {
    const session = fakeSession((s) => {
      if (s.extended) throw error;
      return undefined;
    });
    await expect(new SqlConsole({} as never, writerOf(session) as never).query("dex-pg", "SELECT 1")).rejects.toThrow(message);
    expect(session.client.release).toHaveBeenCalledWith(true);
  });

  it("destroys the session when the setup fails, without ever sending the statement", async () => {
    const session = fakeSession((s) => {
      if (s.text.startsWith("BEGIN READ ONLY")) throw new Error("Connection terminated unexpectedly");
      return undefined;
    });
    await expect(new SqlConsole({} as never, writerOf(session) as never).query("dex-pg", "SELECT 1")).rejects.toThrow(
      "Connection terminated unexpectedly",
    );
    expect(session.seen.some((s) => s.extended)).toBe(false);
    expect(session.client.release).toHaveBeenCalledWith(true);
  });

  it("still answers and destroys the session when its rollback fails", async () => {
    const session = fakeSession((s) => {
      if (s.extended) return rows(1);
      if (s.text === "ROLLBACK") throw new Error("Connection terminated");
      return undefined;
    });
    const result = await new SqlConsole({} as never, writerOf(session) as never).query("dex-pg", "SELECT 1");
    expect(result.rows).toEqual([{ value: 1 }]);
    expect(session.client.release).toHaveBeenCalledWith(true);
  });

  it("refuses to run anything on a session whose answers it cannot meter", async () => {
    const session = fakeSession((s) => (s.extended ? rows(1) : undefined));
    Reflect.deleteProperty(session.client, "connection");
    await expect(new SqlConsole({} as never, writerOf(session) as never).query("dex-pg", "SELECT 1")).rejects.toThrow(
      "the SQL console cannot meter this Postgres session's output, so it does not run the query",
    );
    expect(session.seen.some((s) => s.extended || s.text.startsWith("BEGIN"))).toBe(false);
    expect(session.client.release).toHaveBeenCalledWith(true);
  });

  it("runs one query per source at a time and frees the source when it ends", async () => {
    let release: ((answer: Answer) => void) | undefined;
    let statements = 0;
    const dex = fakeSession((s) => {
      if (!s.extended) return undefined;
      statements += 1;
      return statements === 1 ? new Promise<Answer>((resolve) => (release = resolve)) : rows(1);
    });
    const explorer = fakeSession((s) => (s.extended ? rows(1) : undefined));
    const console = new SqlConsole({} as never, writerOf(dex) as never, writerOf(explorer) as never);

    const first = console.query("dex-pg", "SELECT 1");
    await vi.waitFor(() => expect(release).toBeDefined());
    await expect(console.query("dex-pg", "SELECT 2")).rejects.toThrow(/still running/);
    expect(dex.pool.connect).toHaveBeenCalledTimes(1);
    // Another source is not held up.
    await expect(console.query("explorer-pg", "SELECT 3")).resolves.toMatchObject({ rowCount: 1 });

    release?.(rows(1));
    await expect(first).resolves.toMatchObject({ rowCount: 1 });
    await expect(console.query("dex-pg", "SELECT 4")).resolves.toMatchObject({ rowCount: 1 });
    expect(dex.client.release).toHaveBeenCalledTimes(2);
    expect(dex.client.release).toHaveBeenNthCalledWith(1, true);
    expect(dex.client.release).toHaveBeenNthCalledWith(2, true);
  });
});

describe("SqlConsole on Postgres with a MONITOR_*_PG_URL login", () => {
  it("runs there, checks the login inside the read-only transaction on every query, and never opens the writer's pool", async () => {
    const monitor = fakeSession((s) => {
      if (s.text === MONITOR_LOGIN_CHECK_SQL) return { rows: [{ name: "nest_monitor_ro", privileged: false }] };
      return s.extended ? rows(1) : undefined;
    });
    const writerSession = fakeSession();
    const writer = writerOf(writerSession);
    const console = new SqlConsole({} as never, writer as never, undefined, { dexMonitorDb: { pool: monitor.pool } as never });

    const result = await console.query("dex-pg", "SELECT 1 AS value");
    expect(monitor.seen.map((s) => s.text)).toEqual([
      consoleSessionSetupSql(5000),
      MONITOR_LOGIN_CHECK_SQL,
      "SELECT * FROM (SELECT 1 AS value\n) AS nest_console_result LIMIT 201",
      "ROLLBACK",
    ]);
    expect(writerSession.pool.connect).not.toHaveBeenCalled();
    expect(writer.query).toHaveBeenCalledWith("SELECT current_user AS name");
    expect(monitor.client.release).toHaveBeenCalledWith(true);
    expect(result.rows).toEqual([{ value: 1 }]);

    await console.query("dex-pg", "SELECT 2 AS value");
    expect(monitor.seen.filter((s) => s.text === MONITOR_LOGIN_CHECK_SQL)).toHaveLength(2);
  });

  it.each([
    ["a privileged login", [{ name: "nest_monitor_ro", privileged: true }]],
    ["the writer's own login", [{ name: "nest", privileged: false }]],
    ["a login with no role row", []],
  ])("refuses %s without running the statement or falling back to the writer", async (_label, roleRows) => {
    const monitor = fakeSession((s) => {
      if (s.text === MONITOR_LOGIN_CHECK_SQL) return { rows: roleRows };
      return s.extended ? rows(1) : undefined;
    });
    const writerSession = fakeSession();
    const console = new SqlConsole({} as never, undefined, writerOf(writerSession) as never, {
      explorerMonitorDb: { pool: monitor.pool } as never,
    });
    await expect(console.query("explorer-pg", "SELECT 1")).rejects.toThrow(
      "Monitor SQL login (MONITOR_EXPLORER_PG_URL) must be distinct from the writer and have only SELECT privileges",
    );
    expect(monitor.seen.some((s) => s.extended)).toBe(false);
    expect(monitor.seen.at(-1)?.text).toBe("ROLLBACK");
    expect(monitor.client.release).toHaveBeenCalledWith(true);
    expect(writerSession.pool.connect).not.toHaveBeenCalled();
  });

  it("scrubs the monitor URL out of a connection error", async () => {
    const url = "postgres://nest_monitor_ro:s3cret-monitor-pass@db.internal:5432/nest";
    const pool = {
      connect: vi.fn(async () => {
        throw new Error(`could not connect with ${url} (s3cret-monitor-pass rejected)`);
      }),
    };
    const console = new SqlConsole({} as never, writerOf(fakeSession()) as never, undefined, {
      dexMonitorDb: { pool } as never,
      redact: urlRedactor(url),
    });
    const err = await console.query("dex-pg", "SELECT 1").then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toContain("s3cret-monitor-pass");
    expect((err as Error).message).toContain("db.internal");
    expect((err as Error).cause).toBeUndefined();
  });
});

function int32(n: number): Buffer {
  const out = Buffer.alloc(4);
  out.writeInt32BE(n);
  return out;
}

function cstring(text: string): Buffer {
  return Buffer.from(`${text}\0`, "utf8");
}

/** One backend message: type byte, length, body. */
function wire(type: string, body: Buffer = Buffer.alloc(0)): Buffer {
  const head = Buffer.alloc(5);
  head.write(type, 0, "latin1");
  head.writeInt32BE(4 + body.length, 1);
  return Buffer.concat([head, body]);
}

/** RowDescription for one text column (type oid 25, text format). */
function rowDescription(name: string): Buffer {
  const count = Buffer.alloc(2);
  count.writeInt16BE(1);
  const field = Buffer.alloc(18);
  field.writeInt32BE(25, 6);
  field.writeInt16BE(-1, 10);
  field.writeInt32BE(-1, 12);
  return wire("T", Buffer.concat([count, cstring(name), field]));
}

/**
 * A stand-in Postgres server speaking just enough of the v3 wire protocol for
 * console sessions through a real pg Pool: trust auth, every simple query
 * answered with CommandComplete, and the extended statement answered with one
 * text row of `valueBytes` bytes, written piece by piece as the client drains
 * them. node-pg's own buffering is what is under test, which a fake client
 * cannot show.
 */
async function wireStub(valueBytes: number) {
  /** Every statement in arrival order: simple-protocol text, or the extended Parse text. */
  const statements: Array<{ text: string; extended: boolean }> = [];
  const sent = { valueBytes: 0 };
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    let closed = false;
    socket.on("error", () => {
      closed = true;
    });
    socket.on("close", () => {
      closed = true;
      sockets.delete(socket);
    });
    const sendRow = async (): Promise<void> => {
      const dataRow = Buffer.alloc(11);
      dataRow.write("D", 0, "latin1");
      dataRow.writeInt32BE(10 + valueBytes, 1);
      dataRow.writeInt16BE(1, 5);
      dataRow.writeInt32BE(valueBytes, 7);
      socket.write(Buffer.concat([wire("1"), wire("2"), rowDescription("value"), dataRow]));
      const piece = Buffer.alloc(256 * 1024, "x");
      while (sent.valueBytes < valueBytes && !closed) {
        const n = Math.min(piece.length, valueBytes - sent.valueBytes);
        sent.valueBytes += n;
        if (!socket.write(piece.subarray(0, n))) {
          await new Promise<void>((resolve) => {
            socket.once("drain", resolve);
            socket.once("close", resolve);
          });
        }
      }
      if (!closed) socket.write(Buffer.concat([wire("C", cstring("SELECT 1")), wire("Z", Buffer.from("T"))]));
    };
    let pending = Buffer.alloc(0);
    let started = false;
    let parsed = "";
    socket.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      for (;;) {
        if (!started) {
          // StartupMessage: no type byte, only its length.
          if (pending.length < 4 || pending.length < pending.readInt32BE(0)) return;
          pending = pending.subarray(pending.readInt32BE(0));
          started = true;
          socket.write(Buffer.concat([wire("R", int32(0)), wire("K", Buffer.concat([int32(1), int32(2)])), wire("Z", Buffer.from("I"))]));
          continue;
        }
        if (pending.length < 5 || pending.length < 1 + pending.readInt32BE(1)) return;
        const type = String.fromCharCode(pending[0]);
        const body = pending.subarray(5, 1 + pending.readInt32BE(1));
        pending = pending.subarray(1 + pending.readInt32BE(1));
        if (type === "Q") {
          const text = body.toString("utf8", 0, body.length - 1);
          statements.push({ text, extended: false });
          const rollback = text === "ROLLBACK";
          socket.write(Buffer.concat([wire("C", cstring(rollback ? "ROLLBACK" : "SET")), wire("Z", Buffer.from(rollback ? "I" : "T"))]));
        } else if (type === "P") {
          // Parse: the statement name, then the query text.
          const nameEnd = body.indexOf(0);
          parsed = body.toString("utf8", nameEnd + 1, body.indexOf(0, nameEnd + 1));
        } else if (type === "S") {
          statements.push({ text: parsed, extended: true });
          void sendRow();
        } else if (type === "X") {
          socket.end();
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const pool = new Pool({ host: "127.0.0.1", port, user: "nest", database: "nest", ssl: false, max: 1 });
  const clientErrors: Error[] = [];
  // PgDatabase's per-client listener logs every client error as a dropped connection.
  pool.on("connect", (client) => client.on("error", (err) => clientErrors.push(err)));
  const close = async (): Promise<void> => {
    await pool.end();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return { pool, statements, sent, clientErrors, close };
}

describe("SqlConsole on Postgres through a real pg client: the output budget", () => {
  let stub: Awaited<ReturnType<typeof wireStub>> | undefined;
  afterEach(async () => {
    await stub?.close();
    stub = undefined;
  });

  it("ends the session once a single wide row passes the budget, before node-pg has buffered it", async () => {
    const rowBytes = 8 * PG_OUTPUT_BUDGET_BYTES;
    stub = await wireStub(rowBytes);
    const console = new SqlConsole({} as never, { pool: stub.pool } as never);
    // One row, so the outer LIMIT has nothing to cut.
    await expect(console.query("dex-pg", "SELECT array_agg(g) FROM generate_series(1, 2000000) g")).rejects.toThrow(
      "query result exceeded the console's 8 MB output budget; select fewer or narrower columns",
    );
    // The session closed mid-row: most of it was never sent, let alone buffered.
    expect(stub.sent.valueBytes).toBeLessThan(rowBytes / 2);
    // The server's transaction ends with the session; no ROLLBACK can follow it.
    expect(stub.statements.map((s) => s.extended)).toEqual([false, true]);
    expect(stub.pool.totalCount).toBe(0);
    // pg's own end path: no client error event, so no "connection dropped" error log.
    expect(stub.clientErrors).toEqual([]);
  });

  it("answers in full under the budget, over the real extended protocol, then rolls back and destroys the session", async () => {
    stub = await wireStub(1024 * 1024);
    const result = await new SqlConsole({} as never, { pool: stub.pool } as never).query("dex-pg", "SELECT 1");
    expect(result.rowCount).toBe(1);
    expect(String(result.rows[0]?.value)).toHaveLength(1024 * 1024);
    expect(stub.statements).toEqual([
      { text: consoleSessionSetupSql(5000), extended: false },
      { text: "SELECT * FROM (SELECT 1\n) AS nest_console_result LIMIT 201", extended: true },
      { text: "ROLLBACK", extended: false },
    ]);
    expect(stub.pool.totalCount).toBe(0);
    expect(stub.clientErrors).toEqual([]);
  });
});

let directory: string | undefined;
let db: Database | undefined;
afterEach(() => { db?.close(); db = undefined; if (directory) rmSync(directory, { recursive: true }); directory = undefined; });
function sqlite(timeoutMs = 5000) {
  directory = mkdtempSync(join(tmpdir(), "nest-console-test-"));
  db = new Database(join(directory, "local.sqlite"), new NoopLogger());
  db.db.exec("CREATE TABLE local_rows (value INTEGER); INSERT INTO local_rows VALUES (1),(2),(3)");
  return new SqlConsole(db, undefined, undefined, { timeoutMs });
}
describe("SQLite console process isolation", () => {
  it("reads local test data through a separate read-only connection with an outer cap", async () => {
    const result = await sqlite().query("sqlite", "SELECT * FROM local_rows LIMIT 999999", 2);
    expect(result.rows).toEqual([{ value: 1 }, { value: 2 }]);
    expect(result.truncated).toBe(true);
  });
  it("kills long native work while the indexer event loop remains responsive", async () => {
    let responsive = false;
    const timer = setTimeout(() => { responsive = true; }, 10);
    const console = sqlite(200);
    const started = Date.now();
    const runaway = console.query("sqlite", `WITH RECURSIVE n(x) AS
      (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x < 1000000000) SELECT sum(x) FROM n`);
    // While it runs, the source takes no second query.
    await expect(console.query("sqlite", "SELECT 1")).rejects.toThrow(/still running/);
    await expect(runaway).rejects.toThrow("query timed out after 200ms");
    clearTimeout(timer);
    expect(responsive).toBe(true);
    expect(Date.now() - started).toBeLessThan(10_000);
    // The source is free again once the child is gone.
    await expect(console.query("sqlite", "SELECT count(*) AS n FROM local_rows")).resolves.toMatchObject({ rows: [{ n: 3 }] });
  });
  it("refuses a write in the child itself, past the keyword check, and leaves the file untouched", async () => {
    const console = sqlite() as unknown as {
      querySqlite(sql: string, limit: number, started: number): Promise<unknown>;
    };
    await expect(console.querySqlite("INSERT INTO local_rows VALUES (9)", 10, Date.now())).rejects.toThrow(
      "only read-only statements are allowed",
    );
    expect(db?.db.prepare("SELECT count(*) AS n FROM local_rows").get()).toEqual({ n: 3 });
  });
  it("answers blobs as their length and SQLite's own error text as written", async () => {
    const console = sqlite();
    await expect(console.query("sqlite", "SELECT x'00ff10' AS b, 'ok' AS s")).resolves.toMatchObject({
      rows: [{ b: "[blob 3 bytes]", s: "ok" }],
    });
    await expect(console.query("sqlite", "SELECT * FROM missing_table")).rejects.toThrow("no such table: missing_table");
  });
  it("runs EXPLAIN QUERY PLAN as written", async () => {
    const result = await sqlite().query("sqlite", "EXPLAIN QUERY PLAN SELECT * FROM local_rows WHERE value = 2");
    expect(result.sql).toBe("EXPLAIN QUERY PLAN SELECT * FROM local_rows WHERE value = 2");
    expect(result.rowCount).toBeGreaterThan(0);
    expect(result.columns).toContain("detail");
  });
  it("refuses an in-memory database, which a child process cannot open", async () => {
    const memory = new Database(":memory:", new NoopLogger());
    try {
      await expect(new SqlConsole(memory).query("sqlite", "SELECT 1")).rejects.toThrow(/file-backed/);
    } finally {
      memory.close();
    }
  });
});
