import { describe, expect, it } from "vitest";

import {
  childFor,
  LIVE_CHILDREN_SQL,
  type LiveChild,
  listLiveChildren,
  parsePartitionBound,
  relkindOf,
} from "./pgCatalog";

/**
 * The lock-free catalog reads Explorer Plan A's serving and writing paths
 * share (amendment A2). Bound strings are exactly what PostgreSQL 16 prints
 * for pg_get_expr(relpartbound, 0) on a bigint range key (checked on 16.4):
 * bigint values come back quoted.
 */

function recorder(rows: unknown[]) {
  const statements: Array<{ text: string; params: unknown[] }> = [];
  const exec = {
    query: async <T>(text: string, params?: readonly unknown[]) => {
      statements.push({ text, params: [...(params ?? [])] });
      return { rows: rows as T[] };
    },
  };
  return { exec, statements };
}

const flat = (s: string) => s.replace(/\s+/g, " ").trim();

describe("parsePartitionBound", () => {
  it("reads the range bounds Postgres prints for a bigint key, MINVALUE and MAXVALUE included", () => {
    expect(parsePartitionBound("FOR VALUES FROM (MINVALUE) TO ('84000000')")).toEqual({
      kind: "range",
      lo: -Infinity,
      hi: 84_000_000,
    });
    expect(parsePartitionBound("FOR VALUES FROM ('84000000') TO ('85000000')")).toEqual({
      kind: "range",
      lo: 84_000_000,
      hi: 85_000_000,
    });
    expect(parsePartitionBound("FOR VALUES FROM ('85000000') TO (MAXVALUE)")).toEqual({
      kind: "range",
      lo: 85_000_000,
      hi: Infinity,
    });
  });

  it("accepts the unquoted, negative and cast spellings of an integer bound", () => {
    expect(parsePartitionBound("FOR VALUES FROM (0) TO (1000000)")).toEqual({ kind: "range", lo: 0, hi: 1_000_000 });
    expect(parsePartitionBound("FOR VALUES FROM ('-5') TO ('5'::bigint)")).toEqual({ kind: "range", lo: -5, hi: 5 });
  });

  it("knows the DEFAULT partition", () => {
    expect(parsePartitionBound("DEFAULT")).toEqual({ kind: "default" });
  });

  it("returns null for anything it cannot route on", () => {
    for (const text of [
      null,
      undefined,
      "",
      "FOR VALUES IN ('a', 'b')",
      "FOR VALUES WITH (modulus 4, remainder 1)",
      "FOR VALUES FROM ('1', '2') TO ('3', '4')", // multi-column
      "FOR VALUES FROM ('abc') TO ('def')",
      "FOR VALUES FROM ('99999999999999999999') TO (MAXVALUE)", // not a safe integer
      "FOR VALUES FROM ('5') TO ('5')", // empty range
    ]) {
      expect(parsePartitionBound(text)).toBeNull();
    }
  });
});

describe("childFor", () => {
  const leaf = (relation: string, bound: string | null): LiveChild => ({
    relation,
    relkind: "r",
    tuples: 0,
    bound: parsePartitionBound(bound),
  });
  const children = [
    leaf("public.transactions_legacy", "FOR VALUES FROM (MINVALUE) TO ('84000000')"),
    leaf("public.transactions_p0084", "FOR VALUES FROM ('84000000') TO ('85000000')"),
    leaf("public.transactions_p0085", "FOR VALUES FROM ('85000000') TO ('86000000')"),
  ];

  it("routes a value to the range child with lo <= value < hi, as Postgres does", () => {
    expect(childFor(children, 0)?.relation).toBe("public.transactions_legacy");
    expect(childFor(children, 83_999_999)?.relation).toBe("public.transactions_legacy");
    expect(childFor(children, 84_000_000)?.relation).toBe("public.transactions_p0084");
    expect(childFor(children, 84_999_999)?.relation).toBe("public.transactions_p0084");
    expect(childFor(children, 85_999_999)?.relation).toBe("public.transactions_p0085");
  });

  it("falls back to the DEFAULT child only when no range covers the value, and otherwise to nothing", () => {
    expect(childFor(children, 86_000_000)).toBeUndefined();
    const withDefault = [...children, leaf("public.transactions_default", "DEFAULT")];
    expect(childFor(withDefault, 86_000_000)?.relation).toBe("public.transactions_default");
    expect(childFor(withDefault, 84_500_000)?.relation).toBe("public.transactions_p0084");
    // A child whose bound did not parse is never chosen.
    expect(childFor([leaf("public.odd", "FOR VALUES IN ('x')")], 1)).toBeUndefined();
  });
});

describe("relkindOf / listLiveChildren", () => {
  it("reads relkind from one pg_class row through to_regclass, which takes no lock", async () => {
    const { exec, statements } = recorder([{ kind: "p" }]);
    expect(await relkindOf(exec, "public.logs")).toBe("p");
    expect(flat(statements[0].text)).toBe("SELECT relkind::text AS kind FROM pg_class WHERE oid = to_regclass($1)");
    expect(statements[0].params).toEqual(["public.logs"]);
    const missing = recorder([]);
    expect(await relkindOf(missing.exec, "public.nope")).toBeUndefined();
  });

  it("lists attached children with their bound deparsed with relid 0 and detach-pending children left out", async () => {
    // A2: pg_get_expr given the child's oid opens the child, and so queues
    // behind DETACH ... CONCURRENTLY / FINALIZE, which hold ACCESS EXCLUSIVE on it.
    expect(LIVE_CHILDREN_SQL).toContain("pg_get_expr(ch.relpartbound, 0)");
    expect(LIVE_CHILDREN_SQL).toContain("NOT i.inhdetachpending");
    expect(LIVE_CHILDREN_SQL).not.toMatch(/_size\s*\(/);

    const { exec, statements } = recorder([
      { relation: "public.logs_legacy", relkind: "r", tuples: "1200", bound: "FOR VALUES FROM (MINVALUE) TO ('84000000')" },
      { relation: "public.logs_p0084", relkind: "r", tuples: -1, bound: "FOR VALUES FROM ('84000000') TO ('85000000')" },
      { relation: "public.logs_p0085", relkind: "r", tuples: null, bound: "FOR VALUES FROM ('85000000') TO ('86000000')" },
    ]);
    const children = await listLiveChildren(exec, "public.logs");

    expect(statements).toEqual([{ text: LIVE_CHILDREN_SQL, params: ["public.logs"] }]);
    expect(children.map((c) => [c.relation, c.tuples])).toEqual([
      ["public.logs_legacy", 1200],
      ["public.logs_p0084", 0], // never analyzed: reltuples -1 reads as 0, never as a count
      ["public.logs_p0085", 0],
    ]);
    expect(children[0].bound).toEqual({ kind: "range", lo: -Infinity, hi: 84_000_000 });
  });
});
