import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  ALERT_LINK_CODE_RE,
  generateAlertLinkCode,
  isAlertLinkCode,
  validateAlertExternalChannel,
  validateAlertVerifyCode,
  validateDiscordWebhookUrl,
} from "./params";

/**
 * PARITY TABLE, backend side. lib/alerts-shared/contactParity.test.ts runs the
 * SAME JSON through the BFF's zod schemas; every row states one outcome both
 * sides must produce. The file is read from the repo rather than imported —
 * it sits outside this package's rootDir, and CI checks out the whole tree.
 */

interface Fixture {
  readonly note?: string;
  readonly input?: unknown;
  readonly absent?: boolean;
  readonly ok: boolean;
  readonly output?: string;
}

interface FixtureFile {
  readonly channel: Fixture[];
  readonly verifyCode: Fixture[];
  readonly discordWebhookUrl: Fixture[];
}

const fixtures = JSON.parse(
  readFileSync(join(__dirname, "..", "..", "..", "lib", "alerts-shared", "contact-parity-fixtures.json"), "utf8"),
) as FixtureFile;

type Outcome = { ok: true; value: string } | { ok: false };

const VALIDATORS: ReadonlyArray<readonly [keyof FixtureFile, (raw: unknown) => Outcome]> = [
  [
    "channel",
    (raw) => {
      const r = validateAlertExternalChannel(raw);
      return r.ok ? { ok: true, value: r.channel } : { ok: false };
    },
  ],
  [
    "verifyCode",
    (raw) => {
      const r = validateAlertVerifyCode(raw);
      return r.ok ? { ok: true, value: r.code } : { ok: false };
    },
  ],
  [
    "discordWebhookUrl",
    (raw) => {
      const r = validateDiscordWebhookUrl(raw);
      return r.ok ? { ok: true, value: r.url } : { ok: false };
    },
  ],
];

function label(row: Fixture): string {
  const shown = row.absent ? "<absent>" : JSON.stringify(row.input);
  return `${shown.length > 90 ? `${shown.slice(0, 87)}...` : shown}${row.note ? ` (${row.note})` : ""}`;
}

describe("contact validators — shared parity table (backend side)", () => {
  for (const [name, validate] of VALIDATORS) {
    describe(name, () => {
      const rows = fixtures[name];

      it("has both accepted and refused rows", () => {
        expect(rows.some((r) => r.ok)).toBe(true);
        expect(rows.some((r) => !r.ok)).toBe(true);
      });

      for (const row of rows) {
        it(`${row.ok ? "accepts" : "refuses"} ${label(row)}`, () => {
          const out = validate(row.absent ? undefined : row.input);
          expect(out.ok).toBe(row.ok);
          if (row.ok && out.ok) expect(out.value).toBe(row.output);
        });
      }
    });
  }

  it("never echoes a refused webhook URL into the error", () => {
    for (const row of fixtures.discordWebhookUrl.filter((r) => !r.ok && typeof r.input === "string")) {
      const out = validateDiscordWebhookUrl(row.input);
      expect(out.ok).toBe(false);
      if (!out.ok) expect(out.error).not.toContain("webhooks/");
    }
  });

  it("returns the webhook id with the canonical URL", () => {
    const first = fixtures.discordWebhookUrl.find((r) => r.ok);
    const out = validateDiscordWebhookUrl(first?.input);
    expect(out).toMatchObject({ ok: true, webhookId: "123456789012345678" });
  });
});

describe("Telegram link codes", () => {
  it("are 43 base64url chars — inside Telegram's 64-char start-parameter alphabet", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 50; i += 1) {
      const code = generateAlertLinkCode();
      expect(code).toMatch(ALERT_LINK_CODE_RE);
      expect(code).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
      expect(isAlertLinkCode(code)).toBe(true);
      seen.add(code);
    }
    expect(seen.size).toBe(50);
  });

  it("refuses anything else", () => {
    for (const bad of ["", "a".repeat(42), "a".repeat(44), `${"a".repeat(42)}=`, `${"a".repeat(42)}+`, 43, null]) {
      expect(isAlertLinkCode(bad)).toBe(false);
    }
  });
});
