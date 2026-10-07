import { describe, expect, it } from "vitest";

import type { IExplorerMeta } from "../database/repositories/explorer";
import { NoopLogger } from "../test/kit";
import {
  EXPLORER_STORAGE_CAPABILITY,
  ROLE_CAPABILITIES,
  ROLE_ROSTER_KEY_PREFIX,
  RoleRosterReporter,
  type RoleRosterRecord,
} from "./RoleRosterReporter";

/**
 * Every role running this build advertises `explorer-storage/2` in its
 * roster record (Explorer Plan A, amendment A4): the cutover refuses to
 * partition a table until the explorer, api and indexer records all carry it,
 * because an older build on any role would scan or misread a partitioned
 * explorer table.
 */
describe("RoleRosterReporter capabilities", () => {
  it("every role's record carries explorer-storage/2", async () => {
    for (const role of ["explorer", "api", "indexer", "all"]) {
      const store = new Map<string, string>();
      const meta = {
        set: async (k: string, v: string) => void store.set(k, v),
      } as unknown as IExplorerMeta;
      const reporter = new RoleRosterReporter(role, "box B", () => [], meta, new NoopLogger());
      await reporter.start();
      await reporter.stop();
      const rec = JSON.parse(store.get(`${ROLE_ROSTER_KEY_PREFIX}${role}`) ?? "{}") as RoleRosterRecord;
      expect(rec.role).toBe(role);
      expect(rec.capabilities).toEqual([EXPLORER_STORAGE_CAPABILITY]);
    }
    expect(EXPLORER_STORAGE_CAPABILITY).toBe("explorer-storage/2");
    expect(ROLE_CAPABILITIES).toContain("explorer-storage/2");
  });
});
