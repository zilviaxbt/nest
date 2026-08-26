import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";

import { GET as getThreads } from "@/app/api/chat/dm/threads/route";
import { POST as respond } from "@/app/api/chat/dm/requests/respond/route";
import { POST as postMessage } from "@/app/api/chat/[roomId]/messages/route";
import { SESSION_HEADER } from "@/app/api/_lib/session";
import { createChatSession, issueChatNonce, resetMemoryChatAuth } from "@/lib/chat/auth";
import { buildChatSessionSignMessage } from "@/lib/chat/sign-message";
import type { DmThreadsResponse } from "@/lib/chat/dm-requests";
import { resetMemoryRateLimits } from "@/lib/rate-limit";
import { dmRoomId } from "@/lib/social/dm";
import {
  removeFriend,
  respondToFriendRequest,
  sendFriendRequest,
  updateUserSettings,
} from "@/lib/social/store";

/**
 * The full message-request pipeline, driven through the real routes: the chat
 * message POST (which owns thread-state transitions), the threads listing, and
 * the accept/decline endpoint. Wallets are fresh per test — the stores are
 * process-wide, so distinct addresses are the isolation.
 */

beforeEach(() => {
  // The message route stacks ip + wallet + request buckets; a test file's worth
  // of posts would trip them across tests otherwise.
  resetMemoryRateLimits();
});

afterEach(() => {
  resetMemoryChatAuth();
  // Cached tokens die with the in-memory auth store they point into.
  sessions.clear();
});

const sessions = new Map<string, string>();

async function mintSession(account: PrivateKeyAccount): Promise<string> {
  const cached = sessions.get(account.address);
  if (cached) return cached;
  const nonce = await issueChatNonce(account.address);
  const signature = await account.signMessage({
    message: buildChatSessionSignMessage({ address: account.address, nonce }),
  });
  const session = await createChatSession({ address: account.address, nonce, signature });
  sessions.set(account.address, session!.token);
  return session!.token;
}

async function sendDm(from: PrivateKeyAccount, to: PrivateKeyAccount, body: string): Promise<Response> {
  const sessionToken = await mintSession(from);
  const roomId = dmRoomId(from.address, to.address);
  const request = new NextRequest(
    `http://localhost/api/chat/${encodeURIComponent(roomId)}/messages`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ address: from.address, body, sessionToken }),
    },
  );
  return postMessage(request, { params: Promise.resolve({ roomId }) });
}

async function threadsFor(account: PrivateKeyAccount): Promise<DmThreadsResponse> {
  const token = await mintSession(account);
  const res = await getThreads(
    new NextRequest("http://localhost/api/chat/dm/threads", {
      headers: { [SESSION_HEADER]: token },
    }),
  );
  expect(res.status).toBe(200);
  return (await res.json()) as DmThreadsResponse;
}

async function respondTo(
  account: PrivateKeyAccount,
  peerAddress: string,
  accept: boolean,
): Promise<Response> {
  const token = await mintSession(account);
  return respond(
    new NextRequest("http://localhost/api/chat/dm/requests/respond", {
      method: "POST",
      headers: { "Content-Type": "application/json", [SESSION_HEADER]: token },
      body: JSON.stringify({ peerAddress, accept }),
    }),
  );
}

async function befriend(a: PrivateKeyAccount, b: PrivateKeyAccount): Promise<void> {
  const request = await sendFriendRequest(a.address, b.address);
  await respondToFriendRequest(b.address, request.id, true);
}

function wallet(): PrivateKeyAccount {
  return privateKeyToAccount(generatePrivateKey());
}

function peers(list: Array<{ peerAddress: string }>): string[] {
  return list.map((t) => t.peerAddress.toLowerCase());
}

describe("DM message requests", () => {
  it("a first non-friend DM is a pending request for the recipient, a normal thread for the sender", async () => {
    const sender = wallet();
    const recipient = wallet();
    expect((await sendDm(sender, recipient, "hey there")).status).toBe(201);

    const forRecipient = await threadsFor(recipient);
    expect(forRecipient.requests).toHaveLength(1);
    expect(forRecipient.requests[0].peerAddress.toLowerCase()).toBe(sender.address.toLowerCase());
    expect(forRecipient.requests[0].lastMessage?.body).toBe("hey there");
    expect(forRecipient.threads).toEqual([]);

    const forSender = await threadsFor(sender);
    expect(forSender.requests).toEqual([]);
    expect(peers(forSender.threads)).toEqual([recipient.address.toLowerCase()]);
    // The sender-side listing must carry no acceptance state at all.
    expect(Object.keys(forSender.threads[0]).sort()).toEqual(["peerAddress", "roomId"]);
  });

  it("more messages into the same pending thread never open a second request", async () => {
    const sender = wallet();
    const recipient = wallet();
    expect((await sendDm(sender, recipient, "one")).status).toBe(201);
    expect((await sendDm(sender, recipient, "two")).status).toBe(201);

    const forRecipient = await threadsFor(recipient);
    expect(forRecipient.requests).toHaveLength(1);
    expect(forRecipient.requests[0].lastMessage?.body).toBe("two");
  });

  it("friends' DMs never create requests", async () => {
    const a = wallet();
    const b = wallet();
    await befriend(a, b);
    expect((await sendDm(a, b, "gm friend")).status).toBe(201);

    const forB = await threadsFor(b);
    expect(forB.requests).toEqual([]);
    // Friends need no thread record — their DM list comes from the friend graph.
    expect(forB.threads).toEqual([]);
  });

  it("an explicit friends_only privacy setting still wins with the existing rejection", async () => {
    const sender = wallet();
    const recipient = wallet();
    await updateUserSettings(recipient.address, "friends_only");

    const res = await sendDm(sender, recipient, "let me in");
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toMatch(/not authorized/i);

    const forRecipient = await threadsFor(recipient);
    expect(forRecipient.requests).toEqual([]);
    expect(forRecipient.threads).toEqual([]);
  });

  it("accepting normalizes the thread permanently and moves it to the normal list", async () => {
    const sender = wallet();
    const recipient = wallet();
    expect((await sendDm(sender, recipient, "hello")).status).toBe(201);
    expect((await respondTo(recipient, sender.address, true)).status).toBe(200);

    const forRecipient = await threadsFor(recipient);
    expect(forRecipient.requests).toEqual([]);
    expect(peers(forRecipient.threads)).toEqual([sender.address.toLowerCase()]);

    // The sender keeps posting on the normal path.
    expect((await sendDm(sender, recipient, "thanks!")).status).toBe(201);
  });

  it("the recipient replying is the acceptance — no explicit accept needed", async () => {
    const sender = wallet();
    const recipient = wallet();
    expect((await sendDm(sender, recipient, "hi")).status).toBe(201);
    expect((await sendDm(recipient, sender, "hi back")).status).toBe(201);

    const forRecipient = await threadsFor(recipient);
    expect(forRecipient.requests).toEqual([]);
    expect(peers(forRecipient.threads)).toEqual([sender.address.toLowerCase()]);
  });

  it("declining hides the thread for the recipient and silently blocks the sender", async () => {
    const sender = wallet();
    const recipient = wallet();
    expect((await sendDm(sender, recipient, "spam?")).status).toBe(201);
    expect((await respondTo(recipient, sender.address, false)).status).toBe(200);

    // Hidden for the recipient: no request, no thread.
    const forRecipient = await threadsFor(recipient);
    expect(forRecipient.requests).toEqual([]);
    expect(forRecipient.threads).toEqual([]);

    // Blocked for the sender — same generic rejection as a privacy denial, and
    // no new request appears for the recipient.
    const res = await sendDm(sender, recipient, "hello??");
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toMatch(/not authorized/i);
    expect((await threadsFor(recipient)).requests).toEqual([]);

    // The sender's own listing is unchanged — a decline emits no signal.
    const forSender = await threadsFor(sender);
    expect(peers(forSender.threads)).toEqual([recipient.address.toLowerCase()]);
  });

  it("a declined sender is unblocked when the recipient initiates", async () => {
    const sender = wallet();
    const recipient = wallet();
    expect((await sendDm(sender, recipient, "hi")).status).toBe(201);
    expect((await respondTo(recipient, sender.address, false)).status).toBe(200);
    expect((await sendDm(sender, recipient, "still there?")).status).toBe(403);

    // The recipient reaching out re-opens (and accepts) the thread.
    expect((await sendDm(recipient, sender, "changed my mind")).status).toBe(201);
    expect((await sendDm(sender, recipient, "great!")).status).toBe(201);
    expect(peers((await threadsFor(recipient)).threads)).toEqual([sender.address.toLowerCase()]);
  });

  it("a declined sender is unblocked by befriending", async () => {
    const sender = wallet();
    const recipient = wallet();
    expect((await sendDm(sender, recipient, "hi")).status).toBe(201);
    expect((await respondTo(recipient, sender.address, false)).status).toBe(200);
    expect((await sendDm(sender, recipient, "hello?")).status).toBe(403);

    await befriend(sender, recipient);
    expect((await sendDm(sender, recipient, "friends now")).status).toBe(201);
  });

  it("pre-feature bidirectional conversations count as accepted — never quarantined (migration)", async () => {
    const a = wallet();
    const b = wallet();
    // Simulate a record-less two-way history: as friends, no records are written.
    await befriend(a, b);
    expect((await sendDm(a, b, "old message")).status).toBe(201);
    expect((await sendDm(b, a, "old reply")).status).toBe(201);
    await removeFriend(a.address, b.address);

    // First post-feature send finds bidirectional history → accepted, no request.
    expect((await sendDm(a, b, "we're back")).status).toBe(201);
    const forB = await threadsFor(b);
    expect(forB.requests).toEqual([]);
    expect(peers(forB.threads)).toEqual([a.address.toLowerCase()]);
  });

  it("caps unanswered requests per sender; answering frees a slot", async () => {
    const sender = wallet();
    const recipients = [wallet(), wallet(), wallet(), wallet(), wallet()];
    // Distinct bodies: the spam guard blocks the same text blasted to many
    // inboxes (lib/chat/spam-guard.ts), which is not what this test is about.
    for (const [i, recipient] of recipients.entries()) {
      resetMemoryRateLimits(); // isolate the cap from the request rate bucket
      expect((await sendDm(sender, recipient, `hello ${i}`)).status).toBe(201);
    }

    resetMemoryRateLimits();
    const sixth = wallet();
    const capped = await sendDm(sender, sixth, "one more");
    expect(capped.status).toBe(403);
    expect(((await capped.json()) as { error: string }).error).toMatch(/unanswered/i);
    expect((await threadsFor(sixth)).requests).toEqual([]);

    // One acceptance frees a slot.
    expect((await respondTo(recipients[0], sender.address, true)).status).toBe(200);
    resetMemoryRateLimits();
    expect((await sendDm(sender, sixth, "one more")).status).toBe(201);
  });

  it("messages into a not-yet-accepted thread ride a tighter rate bucket", async () => {
    const sender = wallet();
    const recipient = wallet();
    for (let i = 0; i < 5; i += 1) {
      expect((await sendDm(sender, recipient, `msg ${i}`)).status).toBe(201);
    }
    expect((await sendDm(sender, recipient, "msg 5")).status).toBe(429);
    // Normal DM buckets (30/min per wallet) would have allowed it — the request
    // bucket is what refused. Accepting lifts the thread onto the normal path.
    expect((await respondTo(recipient, sender.address, true)).status).toBe(200);
    expect((await sendDm(sender, recipient, "msg 5 again")).status).toBe(201);
  });
});

describe("POST /api/chat/dm/requests/respond", () => {
  it("only the thread's recipient may respond", async () => {
    const sender = wallet();
    const recipient = wallet();
    expect((await sendDm(sender, recipient, "hi")).status).toBe(201);

    const res = await respondTo(sender, recipient.address, true);
    expect(res.status).toBe(400);
    // Still pending for the real recipient.
    expect((await threadsFor(recipient)).requests).toHaveLength(1);
  });

  it("responding to a request that does not exist is a clean 400", async () => {
    const someone = wallet();
    const res = await respondTo(someone, wallet().address, true);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/not found/i);
  });

  it("a request can only be answered while pending", async () => {
    const sender = wallet();
    const recipient = wallet();
    expect((await sendDm(sender, recipient, "hi")).status).toBe(201);
    expect((await respondTo(recipient, sender.address, false)).status).toBe(200);
    const again = await respondTo(recipient, sender.address, true);
    expect(again.status).toBe(400);
    expect(((await again.json()) as { error: string }).error).toMatch(/no longer pending/i);
  });
});

describe("GET /api/chat/dm/threads", () => {
  it("requires a wallet session", async () => {
    const res = await getThreads(new NextRequest("http://localhost/api/chat/dm/threads"));
    expect(res.status).toBe(401);
  });
});
