import { describe, expect, it } from "vitest";
import type { ZodTypeAny } from "zod";

import fixtures from "./contact-parity-fixtures.json";
import {
  alertDiscordWebhookUrlSchema,
  alertExternalChannelSchema,
  alertVerifyCodeSchema,
} from "./schemas";

/**
 * PARITY TABLE, zod side. backend/src/alerts/contactParity.test.ts runs the
 * SAME JSON through the backend's zod-free mirror (backend/src/alerts/params.ts);
 * every row states one outcome both sides must produce, so the two validators
 * agree exactly where the table says anything at all.
 */

interface Fixture {
  readonly note?: string;
  readonly input?: unknown;
  readonly absent?: boolean;
  readonly ok: boolean;
  readonly output?: string;
}

const TABLES: ReadonlyArray<readonly [string, ZodTypeAny, readonly Fixture[]]> = [
  ["channel", alertExternalChannelSchema, fixtures.channel as Fixture[]],
  ["verifyCode", alertVerifyCodeSchema, fixtures.verifyCode as Fixture[]],
  ["discordWebhookUrl", alertDiscordWebhookUrlSchema, fixtures.discordWebhookUrl as Fixture[]],
];

function label(row: Fixture): string {
  const shown = row.absent ? "<absent>" : JSON.stringify(row.input);
  return `${shown.length > 90 ? `${shown.slice(0, 87)}...` : shown}${row.note ? ` (${row.note})` : ""}`;
}

describe("contact schemas — shared parity table (zod side)", () => {
  for (const [name, schema, rows] of TABLES) {
    describe(name, () => {
      it("has both accepted and refused rows", () => {
        expect(rows.some((r) => r.ok)).toBe(true);
        expect(rows.some((r) => !r.ok)).toBe(true);
      });

      for (const row of rows) {
        it(`${row.ok ? "accepts" : "refuses"} ${label(row)}`, () => {
          const parsed = schema.safeParse(row.absent ? undefined : row.input);
          expect(parsed.success).toBe(row.ok);
          if (row.ok && parsed.success) expect(parsed.data).toBe(row.output);
        });
      }
    });
  }

  it("never echoes a refused webhook URL into the issue message", () => {
    const secretish = (fixtures.discordWebhookUrl as Fixture[]).filter(
      (r) => !r.ok && typeof r.input === "string" && r.input.length > 20,
    );
    expect(secretish.length).toBeGreaterThan(0);
    for (const row of secretish) {
      const parsed = alertDiscordWebhookUrlSchema.safeParse(row.input);
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        const text = JSON.stringify(parsed.error.issues);
        expect(text).not.toContain("AbCdEfGhIjKlMnOpQrStUvWxYz");
      }
    }
  });
});
