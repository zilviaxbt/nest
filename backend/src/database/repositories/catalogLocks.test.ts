import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, relative } from "node:path";

import { describe, expect, it } from "vitest";

/**
 * Repo-wide guard for Explorer Plan A amendment A2: no serving, writing or
 * polling path may open a partition just to read about it.
 *
 * pg_get_expr(expr, <relation oid>) opens that relation, and so does every
 * size function (pg_relation_size, pg_total_relation_size, pg_table_size,
 * pg_indexes_size, ...). Opening takes AccessShareLock, which queues behind
 * DETACH ... CONCURRENTLY (phase 2) and DETACH ... FINALIZE: they hold or
 * request ACCESS EXCLUSIVE on the departing partition for as long as they
 * wait, so a dashboard count or a window's routing read would stall with
 * them. Reproduced on PostgreSQL 16.4 with a prepared transaction holding
 * ACCESS EXCLUSIVE on a leaf: both kinds of call blocked past 30 s, while
 * pg_get_expr(relpartbound, 0) answered in milliseconds.
 *
 * Rules, checked over the source text:
 *   1. every pg_get_expr( call in backend/src, backend/scripts and backend/db
 *      passes the literal 0 as its second argument;
 *   2. no pg_*_size( call appears in backend/src outside PgPartitionAdmin,
 *      the partition manager's own session (Plan A PR-3);
 *   3. inside PgPartitionAdmin, a size call appears only in a statement that
 *      skips detach-pending leaves (NOT i.inhdetachpending), the status
 *      record's sizes (amendment A2);
 *   4. every SQL string in backend/src that reads pg_inherits, outside
 *      PgPartitionAdmin, also reads inhdetachpending: serving and writing
 *      paths list children without the pending ones (amendment A2; the
 *      manager may list them, with relid-0 bounds);
 *   5. ExplorerPartitionManager holds no SQL at all: its DDL and catalog reads
 *      live in PgPartitionAdmin (design §5.1).
 * Rules 1 and 2 had no occurrence when they landed; 3 to 5 came with PR-3.
 */

const BACKEND = join(__dirname, "..", "..", "..");
const SELF = basename(__filename);
const SCANNED = /\.(ts|tsx|js|mjs|cjs|sql)$/;

/**
 * Source files under `dir`, this file excepted (its fixtures spell out the
 * forbidden calls). Comments are scanned too: describe a forbidden call in
 * words rather than in call syntax, so it can never be copied from one.
 */
function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist" || name.startsWith(".")) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else if (SCANNED.test(name) && name !== SELF) out.push(path);
  }
  return out;
}

/** The argument list of the call whose "(" is at `open`, split at top-level commas. */
function callArguments(text: string, open: number): string[] | null {
  const args: string[] = [];
  let depth = 0;
  let current = "";
  let quote: string | null = null;
  for (let i = open + 1; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "(") depth += 1;
    if (ch === ")") {
      if (depth === 0) {
        args.push(current);
        return args;
      }
      depth -= 1;
    }
    if (ch === "," && depth === 0) {
      args.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  return null;
}

const lineOf = (text: string, index: number) => text.slice(0, index).split("\n").length;

/** Each pg_get_expr( call whose second argument is not the literal 0, as "line: call". */
function getExprViolations(text: string): string[] {
  const out: string[] = [];
  const re = /\bpg_get_expr\s*\(/gi;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const open = m.index + m[0].length - 1;
    const args = callArguments(text, open);
    if (!args || args.length < 2 || args[1].trim() !== "0") {
      out.push(`${lineOf(text, m.index)}: ${text.slice(m.index, m.index + 80).split("\n").join(" ")}`);
    }
  }
  return out;
}

/** Each pg_*_size( call, as "line: call". */
function sizeCallViolations(text: string): string[] {
  const out: string[] = [];
  const re = /\bpg_[a-z0-9_]*_size\s*\(/gi;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    out.push(`${lineOf(text, m.index)}: ${m[0]}`);
  }
  return out;
}

describe("the A2 scanners themselves", () => {
  it("pg_get_expr: accept relid 0 in any spacing, flag anything else, across lines and nesting", () => {
    expect(getExprViolations("pg_get_expr(c.relpartbound, 0)")).toEqual([]);
    expect(getExprViolations("pg_get_expr( ch.relpartbound ,0 ) AS bound")).toEqual([]);
    expect(getExprViolations("pg_get_expr(coalesce(a, b), 0)")).toEqual([]);
    expect(getExprViolations("pg_get_expr(c.relpartbound, c.oid)")).toHaveLength(1);
    expect(getExprViolations("pg_get_expr(c.relpartbound, ${oid})")).toHaveLength(1);
    expect(getExprViolations("PG_GET_EXPR(x, 'public.t'::regclass)")).toHaveLength(1);
    expect(getExprViolations("pg_get_expr(x)")).toHaveLength(1);
    const multiLine = getExprViolations("SELECT\n  pg_get_expr(\n    c.relpartbound,\n    c.oid\n  )");
    expect(multiLine).toHaveLength(1);
    expect(multiLine[0]).toMatch(/^2: pg_get_expr\(\s+c\.relpartbound,\s+c\.oid\s+\)$/);
    expect(getExprViolations("a pg_get_expr(x, 0) b pg_get_expr(y, i.inhrelid)")).toHaveLength(1);
  });

  it("pg_*_size: flag every relation size function, not pg_size_pretty", () => {
    expect(sizeCallViolations("SELECT pg_total_relation_size('x'), pg_relation_size (x)")).toHaveLength(2);
    expect(sizeCallViolations("PG_TABLE_SIZE(x) + pg_indexes_size(x)")).toHaveLength(2);
    expect(sizeCallViolations("pg_size_pretty(123) || pg_size_bytes('1 GB')")).toEqual([]);
  });
});

describe("no serving path opens a partition to read about it (Plan A A2)", () => {
  it("every pg_get_expr( in backend/src, backend/scripts and backend/db passes relid 0", () => {
    const files = ["src", "scripts", "db"].flatMap((d) => walk(join(BACKEND, d)));
    expect(files.length).toBeGreaterThan(100); // the walk really reached the tree
    const found = files.flatMap((f) =>
      getExprViolations(readFileSync(f, "utf8")).map((v) => `${relative(BACKEND, f)}:${v}`),
    );
    expect(found).toEqual([]);
  });

  it("no pg_*_size( in backend/src outside PgPartitionAdmin", () => {
    const files = walk(join(BACKEND, "src")).filter((f) => !basename(f).startsWith("PgPartitionAdmin"));
    const found = files.flatMap((f) =>
      sizeCallViolations(readFileSync(f, "utf8")).map((v) => `${relative(BACKEND, f)}:${v}`),
    );
    expect(found).toEqual([]);
  });
});

/** Source text without comments: block comments, then line comments (a URL's // inside a string may be cut; harmless here). */
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

/** Every string literal of a TypeScript source: single- and double-quoted on one line, template literals across lines. */
function literals(text: string): string[] {
  const out: string[] = [];
  const re = /`(?:[^`\\]|\\.)*`|'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"/g;
  for (let m = re.exec(text); m; m = re.exec(text)) out.push(m[0]);
  return out;
}

const SRC_FILES = () =>
  walk(join(BACKEND, "src")).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));

describe("the PR-3 rules (Explorer Plan A partition manager, amendment A2)", () => {
  it("the literal scanner sees SQL in every quoting style, comments excluded", () => {
    const sample = stripComments("const a = `SELECT 1\n FROM pg_inherits`; // 'pg_inherits' in a comment\nconst b = \"x\";");
    expect(literals(sample)).toEqual(["`SELECT 1\n FROM pg_inherits`", '"x"']);
  });

  it("inside PgPartitionAdmin, a size call appears only in a statement that skips detach-pending leaves", () => {
    const files = SRC_FILES().filter((f) => basename(f).startsWith("PgPartitionAdmin"));
    expect(files.map((f) => basename(f))).toEqual(["PgPartitionAdmin.ts"]);
    const text = stripComments(readFileSync(files[0], "utf8"));
    const sized = literals(text).filter((l) => /\bpg_[a-z0-9_]*_size\s*\(/i.test(l));
    expect(sized.length).toBe(1);
    expect(sizeCallViolations(text).length).toBe(1); // no size call outside a literal either
    for (const l of sized) expect(l).toMatch(/NOT i\.inhdetachpending/);
  });

  it("every SQL string reading pg_inherits outside PgPartitionAdmin also reads inhdetachpending", () => {
    const found: string[] = [];
    let reads = 0;
    for (const f of SRC_FILES().filter((x) => !basename(x).startsWith("PgPartitionAdmin"))) {
      for (const l of literals(stripComments(readFileSync(f, "utf8")))) {
        if (!/\bpg_inherits\b/i.test(l)) continue;
        reads += 1;
        if (!/\binhdetachpending\b/i.test(l)) found.push(`${relative(BACKEND, f)}: ${l.slice(0, 120).replace(/\s+/g, " ")}`);
      }
    }
    expect(reads).toBeGreaterThanOrEqual(3); // pgCatalog's listing, countMissingReceipts, the SQL console sidebar
    expect(found).toEqual([]);
  });

  it("ExplorerPartitionManager holds no SQL", () => {
    const f = SRC_FILES().find((x) => basename(x) === "ExplorerPartitionManager.ts")!;
    const sql = literals(stripComments(readFileSync(f, "utf8"))).filter((l) =>
      /\b(SELECT\s[\s\S]*\sFROM|ALTER\s+TABLE|CREATE\s+(TABLE|INDEX)|DROP\s+(TABLE|CONSTRAINT)|INSERT\s+INTO|DELETE\s+FROM|LOCK\s+TABLE)\b/i.test(l),
    );
    expect(sql).toEqual([]);
  });
});
