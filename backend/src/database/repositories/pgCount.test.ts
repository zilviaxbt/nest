import { describe, expect, it } from "vitest";

import { LIVE_CHILDREN_SQL } from "./pgCatalog";
import { approxPgCount } from "./pgCount";

/**
 * approxPgCount on both table shapes (Explorer Plan A PR-1). A plain table
 * keeps today's rule; a partitioned parent, whose own reltuples autovacuum
 * never sets, must never fall through to the exact COUNT(*) over every
 * partition.
 */

function catalog(answer: (text: string, params: unknown[]) => unknown[]) {
  const statements: Array<{ text: string; params: unknown[] }> = [];
  const exec = {
    query: async <T>(text: string, params?: readonly unknown[]) => {
      const p = [...(params ?? [])];
      statements.push({ text, params: p });
      return { rows: answer(text, p) as T[] };
    },
  };
  let exactCalls = 0;
  const exact = async () => {
    exactCalls += 1;
    return 4242;
  };
  return { exec, statements, exact, exactCalls: () => exactCalls };
}

const RELKIND_AND_TUPLES = "SELECT relkind::text AS kind, reltuples::bigint AS c FROM pg_class WHERE oid = to_regclass($1)";

describe("approxPgCount", () => {
  it("plain table, analyzed: one catalog row, reltuples as is, no exact count", async () => {
    const c = catalog(() => [{ kind: "r", c: "118689256" }]);
    expect(await approxPgCount(c.exec, "logs", c.exact)).toBe(118_689_256);
    expect(c.statements).toEqual([{ text: RELKIND_AND_TUPLES, params: ["public.logs"] }]);
    expect(c.exactCalls()).toBe(0);
  });

  it("plain table never analyzed (reltuples -1): the exact count, cheap precisely then", async () => {
    const c = catalog(() => [{ kind: "r", c: -1 }]);
    expect(await approxPgCount(c.exec, "swaps", c.exact)).toBe(4242);
    expect(c.statements).toHaveLength(1);
    expect(c.exactCalls()).toBe(1);
  });

  it("a missing relation keeps today's behaviour: the exact count (which then reports the error)", async () => {
    const c = catalog(() => []);
    expect(await approxPgCount(c.exec, "nope", c.exact)).toBe(4242);
    expect(c.exactCalls()).toBe(1);
  });

  it("partitioned parent: the children's estimates summed from the catalog, never the exact count", async () => {
    // The parent's own reltuples is -1 forever (or stale after a manual ANALYZE);
    // today's rule would COUNT(*) every partition, legacy included.
    const c = catalog((text) => {
      if (text === RELKIND_AND_TUPLES) return [{ kind: "p", c: -1 }];
      if (text === LIVE_CHILDREN_SQL) {
        return [
          { relation: "public.transactions_legacy", relkind: "r", tuples: "96142400", bound: "FOR VALUES FROM (MINVALUE) TO ('84000000')" },
          { relation: "public.transactions_p0084", relkind: "r", tuples: "6800000", bound: "FOR VALUES FROM ('84000000') TO ('85000000')" },
          { relation: "public.transactions_p0085", relkind: "r", tuples: -1, bound: "FOR VALUES FROM ('85000000') TO ('86000000')" },
        ];
      }
      throw new Error(`unexpected statement: ${text}`);
    });

    expect(await approxPgCount(c.exec, "transactions", c.exact)).toBe(96_142_400 + 6_800_000);
    expect(c.exactCalls()).toBe(0);
    expect(c.statements.map((s) => s.text)).toEqual([RELKIND_AND_TUPLES, LIVE_CHILDREN_SQL]);
    expect(c.statements[1].params).toEqual(["public.transactions"]);
    // A2: the listing never opens a child (relid 0) and skips detach-pending ones.
    expect(c.statements[1].text).toContain("relpartbound, 0)");
    expect(c.statements[1].text).toContain("NOT i.inhdetachpending");
  });

  it("a partitioned parent with no attached children counts 0, still without an exact count", async () => {
    const c = catalog((text) => (text === RELKIND_AND_TUPLES ? [{ kind: "p", c: 1002 }] : []));
    expect(await approxPgCount(c.exec, "logs", c.exact)).toBe(0);
    expect(c.exactCalls()).toBe(0);
  });
});
