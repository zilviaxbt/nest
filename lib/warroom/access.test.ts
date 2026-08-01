import { describe, expect, it } from "vitest";

import { isWarroomEnabled } from "./access";

describe("isWarroomEnabled", () => {
  it("is on by default outside production", () => {
    expect(isWarroomEnabled("development", undefined)).toBe(true);
    expect(isWarroomEnabled("test", undefined)).toBe(true);
    expect(isWarroomEnabled(undefined, undefined)).toBe(true);
    expect(isWarroomEnabled("development", "")).toBe(true);
  });

  it("is off by default in production and requires an explicit true", () => {
    expect(isWarroomEnabled("production", undefined)).toBe(false);
    expect(isWarroomEnabled("production", "")).toBe(false);
    expect(isWarroomEnabled("production", "yes")).toBe(false);
    expect(isWarroomEnabled("production", "true")).toBe(true);
    expect(isWarroomEnabled("production", "TRUE")).toBe(true);
    expect(isWarroomEnabled("production", "1")).toBe(true);
  });

  it("honours an explicit false everywhere", () => {
    expect(isWarroomEnabled("development", "false")).toBe(false);
    expect(isWarroomEnabled("development", "0")).toBe(false);
  });
});
