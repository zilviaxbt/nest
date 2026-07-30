"use client";

import { useCallback, useEffect, useState } from "react";

import * as guildClient from "@/lib/guild/client";
import type { GuildPublicSummary, GuildStatusResponse } from "@/lib/guild/types";
import { usePoll } from "@/lib/hooks/usePoll";

const REFRESH_MS = 15_000;

export function useGuild(address: string | null | undefined) {
  const [status, setStatus] = useState<GuildStatusResponse | null>(null);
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
      const next = await guildClient.fetchGuildStatus(address);
      setStatus(next);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load guild");
    } finally {
      setLoading(false);
    }
  }, [address]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  usePoll(refresh, { intervalMs: REFRESH_MS, immediate: false, enabled: Boolean(address) });

  const search = useCallback(async (query: string): Promise<GuildPublicSummary[]> => {
    return guildClient.searchGuilds(query);
  }, []);

  return {
    status,
    loading,
    error,
    refresh,
    search,
    createGuild: guildClient.createGuild,
    inviteToGuild: guildClient.inviteToGuild,
    respondToInvite: guildClient.respondToInvite,
    requestJoinGuild: guildClient.requestJoinGuild,
    respondToJoinRequest: guildClient.respondToJoinRequest,
    leaveGuild: guildClient.leaveGuild,
  };
}
