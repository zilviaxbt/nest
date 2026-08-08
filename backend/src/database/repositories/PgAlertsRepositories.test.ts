import BetterSqlite3 from "better-sqlite3";
import { describe, expect, it } from "vitest";

import type { NewAlertNotification, NewAlertRule } from "../../types";
import type { PgExecutor } from "../PgDatabase";
import { createPgAlertsRepositories } from "./PgAlertsRepositories";

/**
 * Characterization of the alerts storage contract against a fake executor — no
 * Postgres runs here (the PgDexRepositories.test.ts pattern). The pins are the
 * two invariants callers cannot see from the interface alone:
 *
 *   1. createWithCap is one transaction: advisory owner lock → count → insert,
 *      and a full owner NEVER reaches the INSERT;
 *   2. fire is one transaction in dedup → guarded-update → insert order, where
 *      a duplicate event or a cooldown/one-shot/disabled rule short-circuits
 *      BEFORE an inbox row can exist;
 *   3. cooldown_sec is clamped to the config floor on BOTH write paths — a rule
 *      below the floor cannot be stored, however it was submitted;
 *   4. the pruner's spent-one-shot sweep deletes ONLY rules nothing can reach
 *      any more — that one is a DELETE over rules, so it is replayed over real
 *      rows rather than asserted as text (see the block).
 */

interface Scripted {
  rows?: unknown[];
  rowCount?: number;
}

const COOLDOWN_FLOOR = 10;

function fakeRepos() {
  const statements: Array<{ text: string; params: unknown[] }> = [];
  const results: Scripted[] = [];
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
    withTransaction: (fn: (e: PgExecutor) => Promise<unknown>) => fn(exec),
  };
  const repos = createPgAlertsRepositories(pg as never, COOLDOWN_FLOOR);
  return { statements, results, repos };
}

const OWNER = "0xAbCd000000000000000000000000000000000001";

const ruleRow = {
  id: 7,
  owner: OWNER,
  target_type: "TOKEN",
  target: "0xtoken",
  condition: "TOKEN_WHALE_TRADE",
  params: { minUsd: 1000 },
  label: "CASHCAT / WETH",
  channels: ["INBOX"],
  enabled: true,
  one_shot: false,
  cooldown_sec: 60,
  created_at: 100,
  updated_at: 100,
  created_block: 5,
  last_fired_at: null,
  fire_count: 0,
};

const newRule: NewAlertRule = {
  owner: OWNER,
  targetType: "TOKEN",
  target: "0xTOKEN",
  condition: "TOKEN_WHALE_TRADE",
  params: { minUsd: 1000 },
  createdAt: 100,
  createdBlock: 5,
};

describe("PgAlertRuleRepository.createWithCap", () => {
  it("locks the owner, counts, then inserts with lowercased target and defaults", async () => {
    const { statements, results, repos } = fakeRepos();
    results.push({}, { rows: [{ c: 3 }] }, { rows: [ruleRow] });

    const created = await repos.rules.createWithCap(newRule, 30);

    expect(statements).toHaveLength(3);
    expect(statements[0].text).toContain("pg_advisory_xact_lock");
    expect(statements[0].params[0]).toBe(OWNER);
    expect(statements[1].text).toContain("COUNT(*)");
    expect(statements[2].text).toContain("INSERT INTO alert_rules");
    // target lowercased; label absent ⇒ NULL (never ''); channels/enabled/
    // one_shot/cooldown defaults applied.
    expect(statements[2].params).toEqual([
      OWNER, "TOKEN", "0xtoken", "TOKEN_WHALE_TRADE", { minUsd: 1000 }, null, ["INBOX"],
      true, false, 60, 100, 5,
    ]);
    expect(created).toMatchObject({ id: 7, owner: OWNER, target: "0xtoken", fireCount: 0 });
  });

  it("stores the display label and reads it back on the rule", async () => {
    const { statements, results, repos } = fakeRepos();
    results.push({}, { rows: [{ c: 0 }] }, { rows: [ruleRow] });

    const created = await repos.rules.createWithCap(
      { ...newRule, label: "CASHCAT / WETH" },
      30,
    );

    expect(statements[2].text).toContain("label");
    expect(statements[2].params[5]).toBe("CASHCAT / WETH");
    // Without it a row degrades to hex on any device that never cached the pool.
    expect(created?.label).toBe("CASHCAT / WETH");
  });

  it("maps a labelless row to null rather than an empty string", async () => {
    const { results, repos } = fakeRepos();
    results.push({}, { rows: [{ c: 0 }] }, { rows: [{ ...ruleRow, label: null }] });

    const created = await repos.rules.createWithCap(newRule, 30);
    expect(created?.label).toBeNull();
  });

  it("inserts the 30th rule when the owner holds 29 — the cap bounds at exactly 30", async () => {
    const { statements, results, repos } = fakeRepos();
    results.push({}, { rows: [{ c: 29 }] }, { rows: [ruleRow] });

    const created = await repos.rules.createWithCap(newRule, 30);

    expect(created).not.toBeNull();
    expect(statements[2].text).toContain("INSERT INTO alert_rules");
  });

  it("returns null at the cap without ever reaching the INSERT", async () => {
    const { statements, results, repos } = fakeRepos();
    results.push({}, { rows: [{ c: 30 }] });

    expect(await repos.rules.createWithCap(newRule, 30)).toBeNull();
    expect(statements).toHaveLength(2);
    expect(statements.some((s) => s.text.includes("INSERT"))).toBe(false);
  });

  it("stores the config floor when cooldownSec is below it — 0 becomes the floor", async () => {
    const { statements, results, repos } = fakeRepos();
    results.push({}, { rows: [{ c: 0 }] }, { rows: [ruleRow] });

    await repos.rules.createWithCap({ ...newRule, cooldownSec: 0 }, 30);

    // Param order: ..., one_shot ($9), cooldown_sec ($10), ...
    expect(statements[2].params[9]).toBe(COOLDOWN_FLOOR);
  });
});

describe("PgAlertRuleRepository.delete", () => {
  it("deletes any of the owner's rules — a SPENT one-shot included, or the cap bricks", async () => {
    // A fired one-shot disables itself, so an `enabled` predicate here would
    // make it undeletable: it would hold a slot of the 30-per-wallet cap
    // forever while showing up nowhere in the UI.
    const { statements, results, repos } = fakeRepos();
    results.push({ rowCount: 1 });

    expect(await repos.rules.delete(7, OWNER)).toBe(true);
    expect(statements[0].text).toContain("DELETE FROM alert_rules WHERE id=$1 AND owner=$2");
    expect(statements[0].text).not.toContain("enabled");
    expect(statements[0].params).toEqual([7, OWNER]);
  });

  it("reports false when the id is not the owner's", async () => {
    const { results, repos } = fakeRepos();
    results.push({ rowCount: 0 });
    expect(await repos.rules.delete(7, OWNER)).toBe(false);
  });
});

describe("PgAlertRuleRepository.patch", () => {
  it("stores the config floor when cooldownSec is patched below it — 0 becomes the floor", async () => {
    const { statements, results, repos } = fakeRepos();
    results.push({ rows: [{ ...ruleRow, cooldown_sec: COOLDOWN_FLOOR }] });

    const updated = await repos.rules.patch(7, OWNER, { cooldownSec: 0, updatedAt: 200 });

    expect(statements[0].text).toContain("cooldown_sec=$4");
    // Params: [id, owner, updatedAt, cooldown_sec] — the clamped value, not 0.
    expect(statements[0].params).toEqual([7, OWNER, 200, COOLDOWN_FLOOR]);
    expect(updated?.cooldownSec).toBe(COOLDOWN_FLOOR);
  });

  it("passes an above-floor cooldownSec through unchanged", async () => {
    const { statements, results, repos } = fakeRepos();
    results.push({ rows: [{ ...ruleRow, cooldown_sec: 120 }] });

    await repos.rules.patch(7, OWNER, { cooldownSec: 120, updatedAt: 200 });

    expect(statements[0].params).toEqual([7, OWNER, 200, 120]);
  });
});

describe("PgAlertRuleRepository.findEnabledByTargets", () => {
  it("is one ANY probe with lowercased, deduped targets", async () => {
    const { statements, results, repos } = fakeRepos();
    results.push({ rows: [ruleRow] });

    const rules = await repos.rules.findEnabledByTargets(
      ["0xTOKEN", "0xtoken", "0xOther"],
      ["TOKEN_WHALE_TRADE"],
    );

    expect(statements).toHaveLength(1);
    expect(statements[0].text).toContain("enabled AND target = ANY($1) AND condition = ANY($2)");
    expect(statements[0].params[0]).toEqual(["0xtoken", "0xother"]);
    expect(rules[0].targetType).toBe("TOKEN");
  });

  it("issues no SQL for an empty batch", async () => {
    const { statements, repos } = fakeRepos();
    expect(await repos.rules.findEnabledByTargets([], ["X"])).toEqual([]);
    expect(await repos.rules.findEnabledGlobal([])).toEqual([]);
    expect(statements).toHaveLength(0);
  });
});

describe("PgAlertRuleRepository.findEnabledByConditions", () => {
  it("is the snapshot watcher's inverse probe: enabled + condition, ordered and capped", async () => {
    const { statements, results, repos } = fakeRepos();
    results.push({ rows: [ruleRow] });

    const rules = await repos.rules.findEnabledByConditions(
      ["TOKEN_PCT_MOVE", "TOKEN_VOLUME"],
      500,
    );

    expect(statements).toHaveLength(1);
    // No target predicate — a snapshot pass has no rows to start from. ORDER BY
    // id keeps the cap deterministic instead of rotating an arbitrary slice.
    expect(statements[0].text).toContain("WHERE enabled AND condition = ANY($1)");
    expect(statements[0].text).toContain("ORDER BY id ASC LIMIT $2");
    expect(statements[0].params).toEqual([["TOKEN_PCT_MOVE", "TOKEN_VOLUME"], 500]);
    expect(rules[0].id).toBe(7);
  });

  it("issues no SQL for an empty condition list or a zero cap", async () => {
    const { statements, repos } = fakeRepos();
    expect(await repos.rules.findEnabledByConditions([], 500)).toEqual([]);
    expect(await repos.rules.findEnabledByConditions(["TOKEN_VOLUME"], 0)).toEqual([]);
    expect(statements).toHaveLength(0);
  });
});

const notification: NewAlertNotification = {
  ruleId: 7,
  owner: OWNER,
  condition: "TOKEN_WHALE_TRADE",
  firedAt: 200,
  blockNumber: 42,
  payload: { txHash: "0xAA" },
};

describe("PgAlertNotificationRepository.fire", () => {
  it("dedups, then guard-updates the rule, then inserts the inbox row", async () => {
    const { statements, results, repos } = fakeRepos();
    results.push({ rows: [{ rule_id: 7 }] }, { rowCount: 1 }, { rows: [{ id: 99 }] });

    const out = await repos.notifications.fire(7, notification, { txHash: "0xAA", logIndex: 3 });

    expect(out).toEqual({ fired: true, notificationId: 99 });
    expect(statements).toHaveLength(3);
    expect(statements[0].text).toContain("INSERT INTO alert_fires_dedup");
    expect(statements[0].text).toContain("ON CONFLICT(rule_id, tx_hash, log_index) DO NOTHING");
    expect(statements[0].params).toEqual([7, "0xaa", 3]);
    // The guarded update enforces enabled + cooldown and self-disables one-shots.
    expect(statements[1].text).toContain("fire_count=fire_count + 1");
    expect(statements[1].text).toContain("enabled=(NOT one_shot)");
    expect(statements[1].text).toContain("last_fired_at IS NULL OR last_fired_at + cooldown_sec <= $2");
    expect(statements[2].text).toContain("INSERT INTO alert_notifications");
  });

  it("a duplicate event stops before the rule or inbox are touched", async () => {
    const { statements, results, repos } = fakeRepos();
    results.push({ rows: [] }); // dedup insert conflicted — no row returned

    const out = await repos.notifications.fire(7, notification, { txHash: "0xaa", logIndex: 3 });

    expect(out).toEqual({ fired: false, reason: "duplicate" });
    expect(statements).toHaveLength(1);
  });

  it("a cooldown/one-shot/disabled rule suppresses before the inbox insert", async () => {
    const { statements, results, repos } = fakeRepos();
    results.push({ rowCount: 0 }); // guarded update matched nothing

    const out = await repos.notifications.fire(7, notification); // stream fire: no dedup row

    expect(out).toEqual({ fired: false, reason: "suppressed" });
    expect(statements).toHaveLength(1);
    expect(statements[0].text).toContain("UPDATE alert_rules");
  });
});

describe("PgAlertNotificationRepository pruning", () => {
  it("bounds both prune shapes to a chunk via id subqueries", async () => {
    const { statements, results, repos } = fakeRepos();
    results.push({ rowCount: 500 }, { rowCount: 12 });

    expect(await repos.notifications.pruneByAgeChunk(1000, 500)).toBe(500);
    expect(await repos.notifications.pruneByOwnerCapChunk(500, 1000)).toBe(12);
    expect(statements[0].text).toContain("fired_at < $1 LIMIT $2");
    expect(statements[1].text).toContain("PARTITION BY owner ORDER BY id DESC");
    expect(statements[1].text).toContain("rn > $1");
  });

  it("bounds the dedup age prune to a chunk keyed on created_at", async () => {
    const { statements, results, repos } = fakeRepos();
    results.push({ rowCount: 7 });

    expect(await repos.notifications.pruneDedupByAgeChunk(1000, 500)).toBe(7);
    expect(statements[0].text).toContain("DELETE FROM alert_fires_dedup");
    expect(statements[0].text).toContain("created_at < $1 LIMIT $2");
    expect(statements[0].params).toEqual([1000, 500]);
  });
});

describe("PgAlertNotificationRepository.pruneSpentOneShotRulesChunk", () => {
  /**
   * This one prune is a DELETE over rules, so which ROWS the predicate selects
   * is the whole contract — a text assertion could not tell a saved rule from a
   * destroyed one. So the statement the repository actually emits is captured
   * from the fake executor and replayed over fixture rows in in-memory SQLite
   * (the SqliteDexAdapter.test.ts idea, borrowed for one query): no SQL is
   * restated here, so the predicate under test can never drift from production.
   */
  async function selectSurvivors(chunkSize: number): Promise<number[]> {
    const { statements, results, repos } = fakeRepos();
    results.push({ rowCount: 0 });
    await repos.notifications.pruneSpentOneShotRulesChunk(chunkSize);
    // Only the chunk bound is a parameter; inline it, change nothing else.
    const sql = statements[0].text.replace("$1", String(chunkSize));

    const db = new BetterSqlite3(":memory:");
    try {
      db.exec(`
        CREATE TABLE alert_rules (
          id INTEGER PRIMARY KEY, one_shot INTEGER, enabled INTEGER, last_fired_at INTEGER
        );
        CREATE TABLE alert_notifications (id INTEGER PRIMARY KEY, rule_id INTEGER);
        INSERT INTO alert_rules (id, one_shot, enabled, last_fired_at) VALUES
          -- 1: SPENT one-shot, its last inbox row already pruned — the orphan.
          --    Unreachable from the UI and holding a cap slot forever.
          (1, 1, 0, 500),
          -- 2: SPENT one-shot that still HAS a fired row: the owner can still
          --    dismiss that row and reclaim the slot (deleteForOwner).
          (2, 1, 0, 500),
          -- 3: one-shot still armed — enabled, never fired.
          (3, 1, 1, NULL),
          -- 4: one-shot the owner MUTED before it ever fired. Disabled but
          --    LIVE, and visible in the Active list. Deleting it is data loss.
          (4, 1, 0, NULL),
          -- 5: recurring rule, fired, muted, no inbox rows left. Repeating
          --    rules are never spent — disabling one is always a mute.
          (5, 0, 0, 500),
          -- 6: recurring rule, enabled, fired, no inbox rows left.
          (6, 0, 1, 500);
        INSERT INTO alert_notifications (id, rule_id) VALUES (10, 2);
      `);
      db.exec(sql);
      const rows = db.prepare("SELECT id FROM alert_rules ORDER BY id").all() as { id: number }[];
      return rows.map((r) => r.id);
    } finally {
      db.close();
    }
  }

  it("deletes the stranded spent one-shot and nothing else", async () => {
    // Rule 1 goes; every other row is either still reachable (2), still
    // watching (3, 6), or paused-but-live (4, 5).
    expect(await selectSurvivors(5_000)).toEqual([2, 3, 4, 5, 6]);
  });

  it("is chunk-bounded and owner-agnostic — a global sweep, like the age prunes", async () => {
    const { statements, results, repos } = fakeRepos();
    results.push({ rowCount: 3 });

    expect(await repos.notifications.pruneSpentOneShotRulesChunk(5_000)).toBe(3);
    expect(statements).toHaveLength(1);
    expect(statements[0].text).toContain("DELETE FROM alert_rules");
    expect(statements[0].text).toContain("LIMIT $1");
    // No owner predicate and no owner param: the pruner sweeps what its own
    // retention deletes stranded, wherever they are.
    expect(statements[0].text).not.toContain("owner");
    expect(statements[0].params).toEqual([5_000]);
  });
});

describe("PgAlertNotificationRepository.deleteForOwner", () => {
  it("dismissing a SPENT one-shot's row deletes the RULE, freeing a cap slot", async () => {
    const { statements, results, repos } = fakeRepos();
    results.push({ rows: [{ id: 7 }] }); // the spent rule was found and deleted

    expect(await repos.notifications.deleteForOwner(OWNER, 42)).toEqual({
      deleted: true,
      ruleDeleted: true,
    });
    // One statement: the notification went with the rule by cascade.
    expect(statements).toHaveLength(1);
    expect(statements[0].text).toContain("DELETE FROM alert_rules");
    expect(statements[0].text).toContain("one_shot AND NOT enabled");
    // Owner-scoped on BOTH tables — a foreign id matches nothing at all.
    expect(statements[0].text).toContain("FROM alert_notifications WHERE id=$2 AND owner=$1");
    expect(statements[0].params).toEqual([OWNER, 42]);
  });

  it("leaves a LIVE rule watching and deletes only the inbox row", async () => {
    const { statements, results, repos } = fakeRepos();
    results.push({ rows: [] }, { rowCount: 1 });

    expect(await repos.notifications.deleteForOwner(OWNER, 42)).toEqual({
      deleted: true,
      ruleDeleted: false,
    });
    expect(statements[1].text).toContain("DELETE FROM alert_notifications WHERE id=$1 AND owner=$2");
    expect(statements[1].params).toEqual([42, OWNER]);
  });

  it("reports nothing deleted for another wallet's notification id", async () => {
    const { results, repos } = fakeRepos();
    results.push({ rows: [] }, { rowCount: 0 });

    expect(await repos.notifications.deleteForOwner(OWNER, 42)).toEqual({
      deleted: false,
      ruleDeleted: false,
    });
  });
});

describe("PgAlertNotificationRepository.clearForOwner", () => {
  it("clears the history and the spent one-shot rules behind it, counting both", async () => {
    const { statements, results, repos } = fakeRepos();
    results.push({ rowCount: 31 }, { rowCount: 12 });

    expect(await repos.notifications.clearForOwner(OWNER)).toEqual({
      notifications: 31,
      rules: 12,
    });
    // Notifications first: the rule delete would have cascaded them away and
    // made the reported count a lie about what the owner just cleared.
    expect(statements[0].text).toContain("DELETE FROM alert_notifications WHERE owner=$1");
    expect(statements[1].text).toContain("DELETE FROM alert_rules");
    expect(statements[1].text).toContain("owner=$1");
    // Live rules — enabled, or recurring — are never touched.
    expect(statements[1].text).toContain("one_shot AND NOT enabled");
    // ...and NEITHER is a one-shot the owner MUTED before it ever fired, which
    // `one_shot AND NOT enabled` also matches. Clearing HISTORY must never
    // destroy a rule that is still waiting to fire.
    expect(statements[1].text).toContain("last_fired_at IS NOT NULL");
    expect(statements[0].params).toEqual([OWNER]);
    expect(statements[1].params).toEqual([OWNER]);
  });
});

describe("PgAlertNotificationRepository.markRead", () => {
  it("scopes to the owner and skips SQL for an empty id list", async () => {
    const { statements, results, repos } = fakeRepos();
    expect(await repos.notifications.markRead(OWNER, [])).toBe(0);
    expect(statements).toHaveLength(0);

    results.push({ rowCount: 2 });
    expect(await repos.notifications.markRead(OWNER, [1, 2])).toBe(2);
    expect(statements[0].text).toContain("WHERE owner=$1 AND id = ANY($2) AND NOT read");
  });
});
