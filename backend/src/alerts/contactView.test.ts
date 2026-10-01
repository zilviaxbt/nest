import { randomBytes } from "node:crypto";

import { describe, expect, it } from "vitest";

import type { AlertContact } from "../types";
import { resolveContactCrypto } from "./contactCrypto";
import { toAlertContactView } from "./contactView";

const OWNER = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
const TOKEN = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdEfGhIjKlMnOpQrStUvWxYz0123";
const WEBHOOK_ID = "123456789012344821";
const WEBHOOK = `https://discord.com/api/webhooks/${WEBHOOK_ID}/${TOKEN}`;
const crypto = resolveContactCrypto({ key: randomBytes(32).toString("base64") }).crypto;

function contact(over: Partial<AlertContact>): AlertContact {
  return {
    owner: OWNER,
    channel: "TELEGRAM",
    destination: "987654321",
    destinationHash: "h",
    verified: true,
    createdAt: 100,
    label: null,
    enabled: true,
    suspendedAt: null,
    suspendReason: null,
    lastDeliveredAt: null,
    failStreak: 0,
    verifyCodeHash: null,
    verifyExpiresAt: null,
    verifyAttempts: 0,
    meta: {},
    ...over,
  };
}

function discordContact(over: Partial<AlertContact> = {}): AlertContact {
  const encoded = crypto.encodeDestination(OWNER, "DISCORD", WEBHOOK);
  return contact({
    channel: "DISCORD",
    destination: encoded.destination,
    destinationHash: encoded.destinationHash,
    label: "nest-alerts",
    meta: { webhookId: WEBHOOK_ID, guildId: "111111111111111111", channelId: "222222222222222222", name: "nest-alerts" },
    ...over,
  });
}

describe("toAlertContactView", () => {
  it("Telegram reads @username when the chat has one", () => {
    expect(toAlertContactView(contact({ label: "@nestfan" }))).toMatchObject({
      channel: "TELEGRAM",
      name: "@nestfan",
      hint: null,
    });
  });

  it("Telegram falls back to the chat id (an identifier, not a credential)", () => {
    expect(toAlertContactView(contact({}))?.name).toBe("987654321");
    expect(toAlertContactView(contact({ destination: "-1001234567890" }))?.name).toBe("-1001234567890");
  });

  it("Discord reads the webhook name plus #… and the last 4 of the webhook id", () => {
    expect(toAlertContactView(discordContact())).toMatchObject({
      channel: "DISCORD",
      name: "nest-alerts",
      hint: "#…4821",
    });
    expect(toAlertContactView(discordContact({ label: null, meta: {} }))).toMatchObject({ name: null, hint: null });
  });

  it("never carries the destination, sealed or plain, nor the token — whatever the row holds", () => {
    const row = discordContact({ verifyCodeHash: "deadbeef".repeat(8), destinationHash: "cafe".repeat(16) });
    const serialised = JSON.stringify(toAlertContactView(row));
    expect(serialised).not.toContain(row.destination);
    expect(serialised).not.toContain(row.destination.slice(7, 40));
    expect(serialised).not.toContain(TOKEN.slice(0, 8));
    expect(serialised).not.toContain("webhooks");
    expect(serialised).not.toContain(row.destinationHash ?? "");
    expect(serialised).not.toContain("deadbeef");
    expect(serialised).not.toContain("111111111111111111");
    expect(Object.keys(toAlertContactView(row) ?? {}).sort()).toEqual(
      [
        "channel",
        "createdAt",
        "enabled",
        "hint",
        "lastDeliveredAt",
        "name",
        "suspendReason",
        "suspendedAt",
        "verified",
        "verifyExpiresAt",
      ].sort(),
    );
  });

  it("never shows a sealed value as a Telegram chat id", () => {
    const sealed = discordContact().destination;
    expect(toAlertContactView(contact({ destination: sealed }))?.name).toBeNull();
  });

  it("scrubs platform-supplied names before display", () => {
    const rtl = String.fromCharCode(0x202e);
    expect(toAlertContactView(contact({ label: `${rtl}@evil\nname  x` }))?.name).toBe("@evilname x");
  });

  it("reports suspension and pending verification", () => {
    expect(
      toAlertContactView(contact({ suspendedAt: 500, suspendReason: "blocked" })),
    ).toMatchObject({ suspendedAt: 500, suspendReason: "blocked" });
    expect(toAlertContactView(contact({ suspendReason: "blocked" }))?.suspendReason).toBeNull();
    expect(toAlertContactView(discordContact({ verified: false, verifyExpiresAt: 900 }))?.verifyExpiresAt).toBe(900);
    expect(toAlertContactView(discordContact({ verified: true, verifyExpiresAt: 900 }))?.verifyExpiresAt).toBeNull();
  });

  it("has no view for the provider-stub channels", () => {
    expect(toAlertContactView(contact({ channel: "EMAIL", destination: "a@b.test" }))).toBeNull();
  });
});
