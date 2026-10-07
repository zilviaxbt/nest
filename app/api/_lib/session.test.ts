import { rmSync, writeFileSync } from "node:fs";

import { NextRequest } from "next/server";
import { afterEach, describe, expect, it } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import { requireWalletSession, SESSION_HEADER } from "@/app/api/_lib/session";
import { createChatSession, issueChatNonce, resetMemoryChatAuth } from "@/lib/chat/auth";
import { buildChatSessionSignMessage } from "@/lib/chat/sign-message";
import { nestDataFile } from "@/lib/moderation/store";

/** A room id in the shape the removed Guilds feature used (`guild:<uuid>`). */
const LEGACY_GUILD_ROOM = "guild:6f1c2b9e-3d4a-4c5b-8e7f-0a1b2c3d4e5f";

afterEach(() => {
  resetMemoryChatAuth();
  rmSync(nestDataFile("chat-messages.json"), { force: true });
});

async function mintSession(): Promise<{ token: string; address: string }> {
  const account = privateKeyToAccount(generatePrivateKey());
  const nonce = await issueChatNonce(account.address);
  const signature = await account.signMessage({
    message: buildChatSessionSignMessage({ address: account.address, nonce }),
  });
  const session = await createChatSession({ address: account.address, nonce, signature });
  return { token: session!.token, address: account.address };
}

function post(body: string, headers: Record<string, string> = {}): NextRequest {
  return new NextRequest("http://localhost/api/friends/request", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body,
  });
}

describe("requireWalletSession", () => {
  it("rejects a request with no session header", async () => {
    const result = await requireWalletSession(post("{}"));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.response.status).toBe(401);
  });

  it("rejects a forged token", async () => {
    const result = await requireWalletSession(post("{}", { [SESSION_HEADER]: "0".repeat(64) }));
    expect(result.ok).toBe(false);
  });

  it("derives the address from the session, not the body", async () => {
    const { token, address } = await mintSession();
    const result = await requireWalletSession(
      post(JSON.stringify({ address: "0x0000000000000000000000000000000000000009" }), {
        [SESSION_HEADER]: token,
      }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.address).toBe(address);
  });
});

describe("social route guards", () => {
  it("PUT /api/friends/settings without a session cannot flip DM privacy", async () => {
    const { PUT } = await import("@/app/api/friends/settings/route");
    const req = new NextRequest("http://localhost/api/friends/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        address: "0x0000000000000000000000000000000000000009",
        messagePrivacy: "everyone",
      }),
    });
    expect((await PUT(req)).status).toBe(401);
  });

  it("GET /api/friends without a session cannot read another wallet's friends", async () => {
    const { GET } = await import("@/app/api/friends/route");
    const req = new NextRequest(
      "http://localhost/api/friends?address=0x0000000000000000000000000000000000000009",
    );
    expect((await GET(req)).status).toBe(401);
  });

  it("GET a DM room refuses a claimed address", async () => {
    const { GET } = await import("@/app/api/chat/[roomId]/messages/route");
    const roomId =
      "dm:0x0000000000000000000000000000000000000001:0x0000000000000000000000000000000000000002";
    const req = new NextRequest(
      `http://localhost/api/chat/${roomId}/messages?address=0x0000000000000000000000000000000000000001`,
    );
    const res = await GET(req, { params: Promise.resolve({ roomId }) });
    expect(res.status).toBe(403);
  });

  it("GET a DM room refuses a session for a non-participant", async () => {
    const { GET } = await import("@/app/api/chat/[roomId]/messages/route");
    const { token } = await mintSession();
    const roomId =
      "dm:0x0000000000000000000000000000000000000001:0x0000000000000000000000000000000000000002";
    const req = new NextRequest(`http://localhost/api/chat/${roomId}/messages`, {
      headers: { [SESSION_HEADER]: token },
    });
    const res = await GET(req, { params: Promise.resolve({ roomId }) });
    expect(res.status).toBe(403);
  });

  // Guilds were removed (owner ruling 2026-10-06) and their chat history was
  // left in storage. It was members-only, so no session may read it back.
  it("GET a former guild room serves nothing, even to a live session", async () => {
    writeFileSync(
      nestDataFile("chat-messages.json"),
      JSON.stringify({
        messages: [
          {
            id: "00000000-0000-4000-8000-000000000001",
            roomId: LEGACY_GUILD_ROOM,
            address: "0x0000000000000000000000000000000000000001",
            body: "members only",
            createdAt: 1,
          },
        ],
      }),
    );
    const { GET } = await import("@/app/api/chat/[roomId]/messages/route");
    const { token } = await mintSession();
    const req = new NextRequest(`http://localhost/api/chat/${LEGACY_GUILD_ROOM}/messages`, {
      headers: { [SESSION_HEADER]: token },
    });
    const res = await GET(req, { params: Promise.resolve({ roomId: LEGACY_GUILD_ROOM }) });
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).not.toContain("members only");
  });

  it("POST to a former guild room is refused", async () => {
    const { POST } = await import("@/app/api/chat/[roomId]/messages/route");
    const { token, address } = await mintSession();
    const req = new NextRequest(`http://localhost/api/chat/${LEGACY_GUILD_ROOM}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ address, body: "hello", sessionToken: token }),
    });
    const res = await POST(req, { params: Promise.resolve({ roomId: LEGACY_GUILD_ROOM }) });
    expect(res.status).toBe(400);
  });

  it("GET /api/moderation/restrictions rejects a non-moderator session", async () => {
    const { GET } = await import("@/app/api/moderation/restrictions/route");
    const { token } = await mintSession();
    const req = new NextRequest("http://localhost/api/moderation/restrictions", {
      headers: { [SESSION_HEADER]: token },
    });
    expect((await GET(req)).status).toBe(403);
  });
});
