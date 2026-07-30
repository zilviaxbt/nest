import { afterEach, describe, expect, it } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import {
  createChatSession,
  issueChatNonce,
  resetMemoryChatAuth,
  resolveChatSession,
} from "@/lib/chat/auth";
import { buildChatSessionSignMessage } from "@/lib/chat/sign-message";

afterEach(() => {
  resetMemoryChatAuth();
  delete process.env.REDIS_URL;
});

describe("chat session auth", () => {
  it("builds a stable session sign payload", () => {
    const msg = buildChatSessionSignMessage({
      address: "0x0000000000000000000000000000000000000002",
      nonce: "abc",
    });
    expect(msg).toContain("Nest Chat — authorize posting");
    expect(msg).toContain("Nonce: abc");
    expect(msg).not.toContain("Message:");
  });

  it("creates a session from one signature and reuses it", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const nonce = await issueChatNonce(account.address);
    const message = buildChatSessionSignMessage({
      address: account.address,
      nonce,
    });
    const signature = await account.signMessage({ message });

    const session = await createChatSession({
      address: account.address,
      nonce,
      signature,
    });
    expect(session).not.toBeNull();
    expect(session!.token).toHaveLength(64);

    const resolved = await resolveChatSession(session!.token, account.address);
    expect(resolved).toBe(account.address);

    // Nonce cannot be reused to mint another session.
    const again = await createChatSession({
      address: account.address,
      nonce,
      signature,
    });
    expect(again).toBeNull();
  });

  it("rejects session tokens for the wrong address", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const nonce = await issueChatNonce(account.address);
    const signature = await account.signMessage({
      message: buildChatSessionSignMessage({ address: account.address, nonce }),
    });
    const session = await createChatSession({
      address: account.address,
      nonce,
      signature,
    });
    expect(session).not.toBeNull();

    const other = "0x0000000000000000000000000000000000000001";
    expect(await resolveChatSession(session!.token, other)).toBeNull();
  });
});
