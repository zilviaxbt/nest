/**
 * PARITY TABLE, web side. backend/src/alerts/render.test.ts runs the SAME rows
 * through the backend renderer that writes Telegram/Discord messages; every
 * row states what the Fired row prints for one notification, so the message a
 * phone receives and the row the Alerts Center shows say the same words.
 */

import { describe, expect, it } from "vitest";

import fixtures from "@/lib/alerts-shared/render-parity-fixtures.json";
import type { AlertNotificationDto } from "@/lib/alerts-shared/types";

import {
  ALERT_KINDS,
  CONDITION_BY_KIND,
  alertKindOf,
  alertTargetName,
  alertValueText,
  describeAlertCondition,
  firedAlertCta,
  toFiredView,
} from "./display";

interface FireRow {
  readonly note: string;
  readonly condition: string;
  readonly payload: Record<string, unknown>;
  readonly name: string;
  readonly sentence: string;
  readonly value: string | null;
  readonly path: string | null;
}

const rows = fixtures.fires as FireRow[];

function notification(row: FireRow, id: number): AlertNotificationDto {
  return {
    id,
    ruleId: 1,
    owner: "0x0000000000000000000000000000000000000001",
    condition: row.condition,
    firedAt: 1_790_000_000,
    blockNumber: 1,
    payload: row.payload,
    read: false,
  };
}

describe("fired-alert wording — shared parity table (web side)", () => {
  it("covers every condition the Alerts Center has words for, plus the ones it has none for", () => {
    const covered = new Set(rows.map((r) => r.condition));
    for (const kind of ALERT_KINDS) expect(covered, kind).toContain(CONDITION_BY_KIND[kind]);
    expect(covered).toContain("NFT_TOKEN_SALE");
    // No vocabulary: the row prints the raw key, never an invented sentence.
    for (const raw of ["WALLET_ANY_TX", "TOKEN_WHALE_TRADE"]) {
      expect(alertKindOf(raw)).toBeNull();
      expect(covered).toContain(raw);
    }
  });

  rows.forEach((row, i) => {
    it(`${row.condition}: ${row.note}`, () => {
      const view = toFiredView(notification(row, i + 1));
      expect(alertTargetName(view.label, view.target)).toBe(row.name);
      expect(describeAlertCondition(view)).toBe(row.sentence);
      expect(view.kind != null && view.value != null ? alertValueText(view.kind, view.value) : null).toBe(
        row.value,
      );
      expect(firedAlertCta(view.kind, row.payload)[0]?.href ?? null).toBe(row.path);
    });
  });
});
