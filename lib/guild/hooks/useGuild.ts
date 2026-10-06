"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { clearChatSession } from "@/lib/chat/session-client";
import * as guildClient from "@/lib/guild/client";
import type { GuildMemberView, GuildPublicSummary, GuildStatusResponse } from "@/lib/guild/types";
import { usePoll } from "@/lib/hooks/usePoll";
import { useWallet } from "@/lib/wallet/context";

const REFRESH_MS = 15_000;

export function useGuild(address: string | null | undefined) {
  const { signMessage } = useWallet();
  const [status, setStatus] = useState<GuildStatusResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A wallet switch doesn't cancel the read already out; its reply checks this
  // and bails rather than paint the previous wallet's guild under the new one.
  const addressRef = useRef(address);
  addressRef.current = address;

  const refresh = useCallback(async () => {
    if (!address) {
      setStatus(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    const stale = () => addressRef.current !== address;
    try {
      const next = await guildClient.fetchGuildStatus(address);
      if (stale()) return;
      setStatus(next);
      setError(null);
    } catch (err) {
      if (stale()) return;
      setError(err instanceof Error ? err.message : "Failed to load guild");
    } finally {
      if (!stale()) setLoading(false);
    }
  }, [address]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  usePoll(refresh, { intervalMs: REFRESH_MS, immediate: false, enabled: Boolean(address) });

  const search = useCallback(async (query: string): Promise<GuildPublicSummary[]> => {
    return guildClient.searchGuilds(query);
  }, []);

  /**
   * The server derives the acting wallet from the session token, so every
   * mutation carries one. A rejected token is dropped, not retried.
   */
  const withSession = useCallback(
    async <T>(action: (sessionToken: string) => Promise<T>): Promise<T> => {
      if (!address) throw new Error("Connect your wallet first");
      const sessionToken = await guildClient.ensureWalletSession(address, signMessage);
      try {
        return await action(sessionToken);
      } catch (err) {
        if (guildClient.isSessionRejected(err)) {
          clearChatSession(address);
          throw new Error("Wallet authorization expired. Try that again.");
        }
        throw err;
      }
    },
    [address, signMessage],
  );

  const createGuild = useCallback(
    (name: string): Promise<GuildMemberView> =>
      withSession((token) => guildClient.createGuild(token, name)),
    [withSession],
  );

  const inviteToGuild = useCallback(
    (guildId: string, toAddress: string): Promise<void> =>
      withSession((token) => guildClient.inviteToGuild(token, guildId, toAddress)),
    [withSession],
  );

  const respondToInvite = useCallback(
    (inviteId: string, accept: boolean): Promise<GuildMemberView | null> =>
      withSession((token) => guildClient.respondToInvite(token, inviteId, accept)),
    [withSession],
  );

  const requestJoinGuild = useCallback(
    (guildId: string): Promise<void> =>
      withSession((token) => guildClient.requestJoinGuild(token, guildId)),
    [withSession],
  );

  const respondToJoinRequest = useCallback(
    (requestId: string, accept: boolean): Promise<void> =>
      withSession((token) => guildClient.respondToJoinRequest(token, requestId, accept)),
    [withSession],
  );

  const leaveGuild = useCallback(
    (): Promise<void> => withSession((token) => guildClient.leaveGuild(token)),
    [withSession],
  );

  return {
    status,
    loading,
    error,
    refresh,
    search,
    createGuild,
    inviteToGuild,
    respondToInvite,
    requestJoinGuild,
    respondToJoinRequest,
    leaveGuild,
  };
}
