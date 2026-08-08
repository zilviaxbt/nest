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
 *      below the floor cannot be stored, however it was submitted.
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
    // target lowercased; channels/enabled/one_shot/cooldown defaults applied.
    expect(statements[2].params).toEqual([
      OWNER, "TOKEN", "0xtoken", "TOKEN_WHALE_TRADE", { minUsd: 1000 }, ["INBOX"],
      true, false, 60, 100, 5,
    ]);
    expect(created).toMatchObject({ id: 7, owner: OWNER, target: "0xtoken", fireCount: 0 });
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

    // Param order: ..., one_shot ($8), cooldown_sec ($9), ...
    expect(statements[2].params[8]).toBe(COOLDOWN_FLOOR);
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
