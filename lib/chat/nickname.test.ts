import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import { issueChatNonce, resetMemoryChatAuth } from "@/lib/chat/auth";
import { claimNicknameWithSignature } from "@/lib/chat/nickname";
import { buildChatNicknameSignMessage } from "@/lib/chat/nickname-sign-message";
import {
  getNicknameByAddress,
  resetMemoryNicknameStore,
} from "@/lib/chat/nickname-store";

// The store resolves its path on first read/write, so redirecting it here — before
// any test body runs — keeps resetMemoryNicknameStore() off the live nickname file.
const TEST_DATA_DIR = mkdtempSync(join(tmpdir(), "nest-nickname-"));
process.env.NEST_DATA_DIR = TEST_DATA_DIR;

afterEach(() => {
  resetMemoryChatAuth();
  resetMemoryNicknameStore();
  delete process.env.REDIS_URL;
});

afterAll(() => {
  rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

describe("chat nickname claims", () => {
  it("runs the wallet quota only after a valid signature and one-time nonce", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const nonce = await issueChatNonce(account.address);
    const signature = await account.signMessage({ message: buildChatNicknameSignMessage({ address: account.address, nickname: "moonwalker", nonce }) });
    const quota = vi.fn(async () => undefined);
    await expect(claimNicknameWithSignature({ address: account.address, nickname: "moonwalker", nonce, signature: "0xinvalid" }, quota)).rejects.toThrow(/signature/i);
    expect(quota).not.toHaveBeenCalled();
    await claimNicknameWithSignature({ address: account.address, nickname: "moonwalker", nonce, signature }, quota);
    expect(quota).toHaveBeenCalledTimes(1);
    expect(quota).toHaveBeenCalledWith(account.address);
    await expect(claimNicknameWithSignature({ address: account.address, nickname: "moonwalker", nonce, signature }, quota)).rejects.toThrow(/nonce/i);
    expect(quota).toHaveBeenCalledTimes(1);
  });

  it("claims a unique nickname with a wallet signature", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const nickname = "moonwalker";
    const nonce = await issueChatNonce(account.address);
    const signature = await account.signMessage({
      message: buildChatNicknameSignMessage({
        address: account.address,
        nickname,
        nonce,
      }),
    });

    const record = await claimNicknameWithSignature({
      address: account.address,
      nickname,
      nonce,
      signature,
    });
    expect(record.nickname).toBe(nickname);
    expect((await getNicknameByAddress(account.address))?.nickname).toBe(nickname);
  });

  it("rejects duplicate nicknames (case-insensitive)", async () => {
    const a = privateKeyToAccount(generatePrivateKey());
    const b = privateKeyToAccount(generatePrivateKey());

    const nonceA = await issueChatNonce(a.address);
    await claimNicknameWithSignature({
      address: a.address,
      nickname: "AlphaOne",
      nonce: nonceA,
      signature: await a.signMessage({
        message: buildChatNicknameSignMessage({
          address: a.address,
          nickname: "AlphaOne",
          nonce: nonceA,
        }),
      }),
    });

    const nonceB = await issueChatNonce(b.address);
    await expect(
      claimNicknameWithSignature({
        address: b.address,
        nickname: "alphaone",
        nonce: nonceB,
        signature: await b.signMessage({
          message: buildChatNicknameSignMessage({
            address: b.address,
            nickname: "alphaone",
            nonce: nonceB,
          }),
        }),
      }),
    ).rejects.toThrow(/already taken/i);
  });

  it("rejects reserved impersonation nicknames even with a valid signature shape", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    await expect(
      claimNicknameWithSignature({
        address: account.address,
        nickname: "DevSupport",
        nonce: "aa".repeat(16),
        signature: "0x" + "11".repeat(65),
      }),
    ).rejects.toThrow(/reserved/i);
  });

  it("lets the chat dev wallet claim reserved nicknames like Dev", async () => {
    const { DEFAULT_CHAT_DEV_WALLET } = await import("@/lib/chat/constants");
    // Simulate configured/default chat dev wallet by signing as a random key is
    // not possible for a fixed address — claim path uses canPostToAnnouncements
    // which matches DEFAULT when CHAT_DEV_WALLET is unset.
    delete process.env.CHAT_DEV_WALLET;
    delete process.env.NEXT_PUBLIC_CHAT_DEV_WALLET;

    // We can only fully e2e-sign with a key we control; instead assert the
    // reserved bypass is applied for the default dev wallet address via the
    // shared validators used by the claim path.
    const { canPostToAnnouncements } = await import("@/lib/chat/dev-wallet");
    const { validateChatNickname } = await import("@/lib/chat/nickname-reserved");
    expect(canPostToAnnouncements(DEFAULT_CHAT_DEV_WALLET)).toBe(true);
    expect(
      validateChatNickname("Dev", {
        bypassReserved: canPostToAnnouncements(DEFAULT_CHAT_DEV_WALLET),
      }).ok,
    ).toBe(true);

    const other = privateKeyToAccount(generatePrivateKey());
    expect(canPostToAnnouncements(other.address)).toBe(false);
  });
});
