"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { clearChatSession, readChatSession } from "@/lib/chat/session-client";
import * as dmClient from "@/lib/chat/dm-requests-client";
import type { DmRequestSummary, DmThreadsResponse } from "@/lib/chat/dm-requests";
import { ensureWalletSession, isSessionRejected } from "@/lib/social/client";
import { usePoll } from "@/lib/hooks/usePoll";
import { useWallet } from "@/lib/wallet/context";

const REFRESH_MS = 15_000;

/**
 * The viewer's DM threads and pending message requests — the client mirror of
 * GET /api/chat/dm/threads (server checks stay authoritative). Same session
 * discipline as useFriends: a poll never pops a signature request; only the
 * respond mutation may mint a session.
 */
export function useDmThreads(address: string | null | undefined) {
  const { signMessage } = useWallet();
  const [data, setData] = useState<DmThreadsResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [needsAuthorization, setNeedsAuthorization] = useState(false);
  // A wallet switch doesn't cancel the read already out; its reply checks this
  // and bails rather than paint the previous wallet's threads under the new one.
  const addressRef = useRef(address);
  addressRef.current = address;

  const refresh = useCallback(async () => {
    if (!address) {
      setData(null);
      setLoading(false);
      return;
    }
    const session = readChatSession(address);
    if (!session) {
      setData(null);
      setNeedsAuthorization(true);
      setLoading(false);
      return;
    }
    setLoading(true);
    const stale = () => addressRef.current !== address;
    try {
      const next = await dmClient.fetchDmThreads(session.token);
      if (stale()) return;
      setData(next);
      setError(null);
      setNeedsAuthorization(false);
    } catch (err) {
      if (stale()) return;
      if (isSessionRejected(err)) {
        clearChatSession(address);
        setData(null);
        setNeedsAuthorization(true);
        setError(null);
      } else {
        setError(err instanceof Error ? err.message : "Failed to load message requests");
      }
    } finally {
      if (!stale()) setLoading(false);
    }
  }, [address]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  usePoll(refresh, { intervalMs: REFRESH_MS, immediate: false, enabled: Boolean(address) });

  /** Accept or decline a pending request, then re-sync the lists. */
  const respond = useCallback(
    async (peerAddress: string, accept: boolean): Promise<void> => {
      if (!address) throw new Error("Connect your wallet first");
      const sessionToken = await ensureWalletSession(address, signMessage);
      try {
        await dmClient.respondToDmRequest(sessionToken, peerAddress, accept);
      } catch (err) {
        if (isSessionRejected(err)) {
          clearChatSession(address);
          setNeedsAuthorization(true);
          throw new Error("Wallet authorization expired. Try that again.");
        }
        throw err;
      }
      await refresh();
    },
    [address, signMessage, refresh],
  );

  const requests: DmRequestSummary[] = data?.requests ?? [];
  const threads = data?.threads;
  const threadPeers = useMemo(() => (threads ?? []).map((t) => t.peerAddress), [threads]);

  return { requests, threadPeers, loading, error, needsAuthorization, refresh, respond };
}
