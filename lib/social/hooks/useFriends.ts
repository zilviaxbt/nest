"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { clearChatSession, readChatSession } from "@/lib/chat/session-client";
import * as socialClient from "@/lib/social/client";
import type { FriendsStatusResponse, MessagePrivacy } from "@/lib/social/types";
import { usePoll } from "@/lib/hooks/usePoll";
import { useWallet } from "@/lib/wallet/context";

const REFRESH_MS = 15_000;

export function useFriends(address: string | null | undefined) {
  const { signMessage } = useWallet();
  const [status, setStatus] = useState<FriendsStatusResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [needsAuthorization, setNeedsAuthorization] = useState(false);
  // A wallet switch doesn't cancel the read already out; its reply checks this
  // and bails rather than paint the previous wallet's friends under the new one.
  const addressRef = useRef(address);
  addressRef.current = address;

  const refresh = useCallback(async () => {
    if (!address) {
      setStatus(null);
      setLoading(false);
      return;
    }
    // A friend list is private, so the read needs a session — but a poll must never
    // pop a signature request. Without a stored session the UI asks first.
    const session = readChatSession(address);
    if (!session) {
      setStatus(null);
      setNeedsAuthorization(true);
      setLoading(false);
      return;
    }
    setLoading(true);
    const stale = () => addressRef.current !== address;
    try {
      const next = await socialClient.fetchFriendsStatus(session.token);
      if (stale()) return;
      setStatus(next);
      setError(null);
      setNeedsAuthorization(false);
    } catch (err) {
      if (stale()) return;
      if (socialClient.isSessionRejected(err)) {
        clearChatSession(address);
        setStatus(null);
        setNeedsAuthorization(true);
        setError(null);
      } else {
        setError(err instanceof Error ? err.message : "Failed to load friends");
      }
    } finally {
      if (!stale()) setLoading(false);
    }
  }, [address]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  usePoll(refresh, { intervalMs: REFRESH_MS, immediate: false, enabled: Boolean(address) });

  /** One wallet signature, then friends reads and mutations work for 24h. */
  const authorize = useCallback(async () => {
    if (!address) return;
    await socialClient.ensureWalletSession(address, signMessage);
    setNeedsAuthorization(false);
  }, [address, signMessage]);

  /**
   * The server derives the acting wallet from the session token, so every
   * mutation carries one. A rejected token is dropped, not retried.
   */
  const withSession = useCallback(
    async <T>(action: (sessionToken: string) => Promise<T>): Promise<T> => {
      if (!address) throw new Error("Connect your wallet first");
      const sessionToken = await socialClient.ensureWalletSession(address, signMessage);
      try {
        return await action(sessionToken);
      } catch (err) {
        if (socialClient.isSessionRejected(err)) {
          clearChatSession(address);
          setNeedsAuthorization(true);
          throw new Error("Wallet authorization expired. Try that again.");
        }
        throw err;
      }
    },
    [address, signMessage],
  );

  const updatePrivacy = useCallback(
    async (messagePrivacy: MessagePrivacy) => {
      await withSession((token) => socialClient.updateMessagePrivacy(token, messagePrivacy));
      await refresh();
    },
    [withSession, refresh],
  );

  const sendFriendRequest = useCallback(
    (toAddress: string): Promise<void> =>
      withSession((token) => socialClient.sendFriendRequest(token, toAddress)),
    [withSession],
  );

  const respondToFriendRequest = useCallback(
    (requestId: string, accept: boolean): Promise<void> =>
      withSession((token) => socialClient.respondToFriendRequest(token, requestId, accept)),
    [withSession],
  );

  const removeFriend = useCallback(
    (friendAddress: string): Promise<void> =>
      withSession((token) => socialClient.removeFriend(token, friendAddress)),
    [withSession],
  );

  return {
    status,
    loading,
    error,
    needsAuthorization,
    refresh,
    authorize,
    updatePrivacy,
    sendFriendRequest,
    respondToFriendRequest,
    removeFriend,
  };
}
