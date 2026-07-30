"use client";

import { useCallback, useEffect, useState } from "react";

import * as socialClient from "@/lib/social/client";
import type { FriendsStatusResponse, MessagePrivacy } from "@/lib/social/types";
import { usePoll } from "@/lib/hooks/usePoll";

const REFRESH_MS = 15_000;

export function useFriends(address: string | null | undefined) {
  const [status, setStatus] = useState<FriendsStatusResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!address) {
      setStatus(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const next = await socialClient.fetchFriendsStatus(address);
      setStatus(next);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load friends");
    } finally {
      setLoading(false);
    }
  }, [address]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  usePoll(refresh, { intervalMs: REFRESH_MS, immediate: false, enabled: Boolean(address) });

  const updatePrivacy = useCallback(
    async (messagePrivacy: MessagePrivacy) => {
      if (!address) return;
      await socialClient.updateMessagePrivacy(address, messagePrivacy);
      await refresh();
    },
    [address, refresh],
  );

  return {
    status,
    loading,
    error,
    refresh,
    updatePrivacy,
    sendFriendRequest: socialClient.sendFriendRequest,
    respondToFriendRequest: socialClient.respondToFriendRequest,
    removeFriend: socialClient.removeFriend,
  };
}
