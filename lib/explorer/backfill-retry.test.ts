import { describe, expect, it } from "vitest";

import {
  BACKFILL_RETRY_BASE_MS,
  BACKFILL_RETRY_MAX_MS,
  backfillRetryDelayMs,
} from "@/lib/explorer/backfill-retry";

const noJitter = () => 0;

describe("backfillRetryDelayMs", () => {
  it("doubles per refusal from the base up to the ceiling", () => {
    expect(backfillRetryDelayMs(1, null, noJitter)).toBe(BACKFILL_RETRY_BASE_MS);
    expect(backfillRetryDelayMs(2, null, noJitter)).toBe(2 * BACKFILL_RETRY_BASE_MS);
    expect(backfillRetryDelayMs(3, null, noJitter)).toBe(4 * BACKFILL_RETRY_BASE_MS);
    expect(backfillRetryDelayMs(10, null, noJitter)).toBe(BACKFILL_RETRY_MAX_MS);
    expect(backfillRetryDelayMs(10_000, null, noJitter)).toBe(BACKFILL_RETRY_MAX_MS);
  });

  it("never undercuts a Retry-After in seconds, but caps it", () => {
    expect(backfillRetryDelayMs(1, "60", noJitter)).toBe(60_000);
    expect(backfillRetryDelayMs(4, "60", noJitter)).toBe(8 * BACKFILL_RETRY_BASE_MS);
    expect(backfillRetryDelayMs(1, "86400", noJitter)).toBe(BACKFILL_RETRY_MAX_MS);
  });

  it("ignores a Retry-After it cannot read", () => {
    for (const header of ["", "soon", "-5", "Wed, 21 Oct 2026 07:28:00 GMT"]) {
      expect(backfillRetryDelayMs(1, header, noJitter), header).toBe(BACKFILL_RETRY_BASE_MS);
    }
  });

  it("spreads retries up to 20% later", () => {
    expect(backfillRetryDelayMs(1, null, () => 0.999)).toBeLessThanOrEqual(1.2 * BACKFILL_RETRY_BASE_MS);
    expect(backfillRetryDelayMs(1, null, () => 0.5)).toBe(16_500);
  });
});
