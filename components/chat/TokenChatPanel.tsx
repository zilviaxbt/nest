"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Loader2 } from "lucide-react";

import { ChatNicknameControls } from "@/components/chat/ChatNicknameControls";
import { ProfileAvatarThumb } from "@/components/social/ProfileIdentity";
import { WalletConnectModal } from "@/components/wallet/WalletConnectModal";
import { canPostToAnnouncementsClient } from "@/lib/chat/dev-wallet";
import {
  clearChatSession,
  readChatSession,
  writeChatSession,
} from "@/lib/chat/session-client";
import { buildChatSessionSignMessage } from "@/lib/chat/sign-message";
import { shortenAddress, timeAgo } from "@/lib/explorer/format";
import type { ChatMessage } from "@/lib/chat/types";
import { useProfiles } from "@/lib/profile/use-profiles";
import { isDmRoom } from "@/lib/social/dm";
import { usePoll } from "@/lib/hooks/usePoll";
import { useWallet } from "@/lib/wallet/context";
import { SESSION_HEADER } from "@/lib/chat/session-header";

const POLL_MS = 5_000;
const MAX_BODY_LENGTH = 500;

async function ensureChatSession(
  address: string,
  signMessage: (message: string) => Promise<string | null>,
): Promise<string> {
  const existing = readChatSession(address);
  if (existing) return existing.token;

  const nonceRes = await fetch("/api/chat/nonce", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ address }),
  });
  const nonceData = (await nonceRes.json()) as { nonce?: string; error?: string };
  if (!nonceRes.ok || !nonceData.nonce) {
    throw new Error(nonceData.error ?? "Failed to start chat authorization");
  }

  const signature = await signMessage(
    buildChatSessionSignMessage({ address, nonce: nonceData.nonce }),
  );
  if (!signature) throw new Error("Wallet signature required to post in chat");

  const sessionRes = await fetch("/api/chat/session", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ address, nonce: nonceData.nonce, signature }),
  });
  const sessionData = (await sessionRes.json()) as {
    sessionToken?: string;
    expiresAt?: number;
    error?: string;
  };
  if (!sessionRes.ok || !sessionData.sessionToken || !sessionData.expiresAt) {
    throw new Error(sessionData.error ?? "Failed to authorize chat");
  }

  writeChatSession({
    token: sessionData.sessionToken,
    address,
    expiresAt: sessionData.expiresAt,
  });
  return sessionData.sessionToken;
}

export function TokenChatPanel({
  roomId,
  emptyHint = "Be the first to start the conversation.",
  canPost = true,
  readOnlyHint = "You cannot post in this channel.",
  embedded = false,
}: {
  roomId: string;
  emptyHint?: string;
  /** When false, only the configured dev wallet may post. */
  canPost?: boolean;
  readOnlyHint?: string;
  /** Fill parent height for dashboard widgets instead of fixed popup height. */
  embedded?: boolean;
}) {
  const { address, isConnected, isConnecting, signMessage } = useWallet();
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [walletModalOpen, setWalletModalOpen] = useState(false);
  const [chatReady, setChatReady] = useState(false);
  /** Message ids whose wallet address is expanded under the nickname. */
  const [revealedAddresses, setRevealedAddresses] = useState<Set<string>>(() => new Set());
  const listRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);

  const toggleAddressReveal = (messageId: string) => {
    setRevealedAddresses((prev) => {
      const next = new Set(prev);
      if (next.has(messageId)) next.delete(messageId);
      else next.add(messageId);
      return next;
    });
  };

  const postingAllowed = canPost || canPostToAnnouncementsClient(address);

  // Sender identity: one batched profile lookup for every distinct wallet on
  // screen. Claimed senders render avatar + display name; the rest keep the
  // nickname-or-address line unchanged.
  const senderAddresses = useMemo(
    () => Array.from(new Set(messages.map((m) => m.address.toLowerCase()))),
    [messages],
  );
  const { profileFor } = useProfiles(senderAddresses);

  useEffect(() => {
    if (!address) {
      setChatReady(false);
      return;
    }
    setChatReady(Boolean(readChatSession(address)));
  }, [address]);

  // A room switch doesn't cancel the in-flight read, so a slow reply for the
  // previous room — DMs included — could land after the switch and paint the
  // old room's messages (or its error) into the new panel until the next poll.
  // The generation stamp lets a late reply detect it lost the race and bail
  // before every setState.
  const fetchGen = useRef(0);

  const fetchMessages = useCallback(async () => {
    const gen = fetchGen.current;
    try {
      const params = new URLSearchParams();
      // Guild/DM reads are authorized from the session, never from this address —
      // it is sent only so the server can scope the read. The token goes in a
      // header, not the query string: it is a 24h credential and URLs reach access
      // logs, proxy logs, browser history and Referer.
      const headers: Record<string, string> = {};
      if (address) {
        params.set("address", address);
        const session = readChatSession(address);
        if (session?.token) headers[SESSION_HEADER] = session.token;
      } else if (isDmRoom(roomId)) {
        throw new Error("Connect wallet to view this chat");
      }
      const qs = params.toString();
      const res = await fetch(
        `/api/chat/${encodeURIComponent(roomId)}/messages${qs ? `?${qs}` : ""}`,
        { headers },
      );
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        if (gen !== fetchGen.current) return;
        // A stored token can outlive the server's record of it — memory-backed
        // sessions with no REDIS_URL, a restart, or a second replica. localStorage
        // still shows a future expiry, so the token is sent, refused, and would be
        // resent forever. Drop it so the next attempt re-authorizes.
        if ((res.status === 401 || res.status === 403) && address) {
          clearChatSession(address);
          setChatReady(false);
        }
        throw new Error(data.error ?? "Failed to load chat");
      }
      const data = (await res.json()) as { messages?: ChatMessage[] };
      if (gen !== fetchGen.current) return;
      setMessages(Array.isArray(data.messages) ? data.messages : []);
      setError(null);
    } catch (err) {
      if (gen !== fetchGen.current) return;
      setError(err instanceof Error ? err.message : "Failed to load chat");
    } finally {
      if (gen === fetchGen.current) setLoading(false);
    }
  }, [roomId, address]);

  useEffect(() => {
    fetchGen.current += 1;
    setLoading(true);
    setMessages([]);
    setDraft("");
    stickToBottomRef.current = true;
    void fetchMessages();
  }, [fetchMessages]);

  usePoll(fetchMessages, { intervalMs: POLL_MS, immediate: false });

  useEffect(() => {
    if (!stickToBottomRef.current || !listRef.current) return;
    listRef.current.scrollTop = listRef.current.scrollHeight;
  }, [messages]);

  const handleScroll = () => {
    const el = listRef.current;
    if (!el) return;
    stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
  };

  const handleSend = async () => {
    if (!address || !draft.trim() || sending) return;
    setSending(true);
    setError(null);
    try {
      const body = draft.trim();
      let sessionToken: string;
      try {
        sessionToken = await ensureChatSession(address, signMessage);
        setChatReady(true);
      } catch (err) {
        throw err;
      }

      const res = await fetch(`/api/chat/${encodeURIComponent(roomId)}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ address, body, sessionToken }),
      });
      const data = (await res.json()) as { error?: string; message?: ChatMessage };
      if (res.status === 401) {
        clearChatSession(address);
        setChatReady(false);
        throw new Error(data.error ?? "Chat session expired. Send again to re-authorize.");
      }
      if (!res.ok) throw new Error(data.error ?? "Failed to send message");
      setDraft("");
      stickToBottomRef.current = true;
      await fetchMessages();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to send message");
    } finally {
      setSending(false);
    }
  };

  return (
    <>
      <div className={`flex flex-col ${embedded ? "min-h-[220px] flex-1" : "h-96"}`}>
        <div
          ref={listRef}
          onScroll={handleScroll}
          className="flex-1 overflow-y-auto px-3 py-3 space-y-3"
        >
          {loading ? (
            <div className="flex h-full items-center justify-center text-muted-foreground">
              <Loader2 className="h-5 w-5 motion-safe:animate-spin" />
            </div>
          ) : messages.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 px-2 text-center">
              <p className="text-xs text-muted-foreground">No messages yet.</p>
              <p className="text-[11px] text-muted-foreground/80">{emptyHint}</p>
            </div>
          ) : (
            messages.map((message) => {
              const isSelf = address?.toLowerCase() === message.address.toLowerCase();
              const profile = profileFor(message.address);
              const hasNickname = Boolean(message.nickname?.trim());
              const displayName = hasNickname
                ? message.nickname!
                : shortenAddress(message.address, 6);
              const addressRevealed = revealedAddresses.has(message.id);
              return (
                <div key={message.id} className={isSelf ? "text-right" : "text-left"}>
                  <div
                    className={`inline-block max-w-[92%] rounded-2xl px-3 py-2 ${
                      isSelf
                        ? "rounded-br-md bg-primary/15 text-left"
                        : "rounded-bl-md bg-muted/50"
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => toggleAddressReveal(message.id)}
                      className={`max-w-full text-left text-[10px] text-primary transition-opacity hover:opacity-80 ${
                        profile || hasNickname ? "font-semibold" : "break-all font-mono"
                      }`}
                      title={
                        // Claimed senders keep the wallet one hover away; click
                        // still expands it inline for tap devices.
                        profile
                          ? message.address
                          : addressRevealed
                            ? "Hide wallet address"
                            : "Show wallet address"
                      }
                      aria-expanded={addressRevealed}
                    >
                      {profile ? (
                        <span className="inline-flex max-w-full items-center gap-1.5 align-middle">
                          <ProfileAvatarThumb profile={profile} size={16} />
                          <span className="truncate">{profile.displayName}</span>
                        </span>
                      ) : (
                        displayName
                      )}
                    </button>
                    {addressRevealed ? (
                      <p
                        className="mt-0.5 break-all font-mono text-[10px] text-muted-foreground"
                        title={message.address}
                      >
                        {message.address}
                      </p>
                    ) : null}
                    <p className="mt-1 whitespace-pre-wrap break-words text-xs text-foreground">
                      {message.body}
                    </p>
                    <p className="mt-1 font-mono text-[10px] text-muted-foreground">
                      {timeAgo(message.createdAt)}
                    </p>
                  </div>
                </div>
              );
            })
          )}
        </div>

        {error ? (
          <p className="border-t border-border px-3 py-1.5 text-[11px] text-destructive">{error}</p>
        ) : null}

        <div className="border-t border-border p-3">
          {postingAllowed && isConnected && address ? (
            <form
              className="flex flex-col gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                void handleSend();
              }}
            >
              <ChatNicknameControls onNicknameChange={() => void fetchMessages()} />
              {!chatReady ? (
                <p className="text-[11px] text-muted-foreground">
                  First send asks your wallet to authorize chat once (off-chain signature, not a transaction). Later messages won&apos;t prompt again for 24h.
                </p>
              ) : null}
              <div className="flex gap-2">
                <input
                  type="text"
                  value={draft}
                  onChange={(e) => setDraft(e.target.value.slice(0, MAX_BODY_LENGTH))}
                  placeholder="Write a message…"
                  disabled={sending}
                  className="h-8 min-w-0 flex-1 rounded border border-border bg-input px-3 text-xs text-foreground placeholder:text-muted-foreground focus:border-primary/60 focus:outline-none focus:ring-1 focus:ring-primary/30 disabled:opacity-60"
                />
                <button
                  type="submit"
                  disabled={sending || !draft.trim()}
                  className="h-8 rounded border border-btn/50 bg-transparent px-3 text-[12px] font-semibold text-btn-ink transition-colors duration-150 hover:border-primary hover:bg-primary/10 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 active:translate-y-px disabled:pointer-events-none disabled:opacity-40"
                >
                  {sending ? <Loader2 className="h-4 w-4 motion-safe:animate-spin" /> : "Send"}
                </button>
              </div>
            </form>
          ) : !canPost && isConnected ? (
            <p className="text-center text-[11px] text-muted-foreground">{readOnlyHint}</p>
          ) : canPost ? (
            <div className="space-y-2">
              <p className="text-[11px] text-muted-foreground">
                Connect your wallet to join the conversation.
              </p>
              <button
                type="button"
                onClick={() => setWalletModalOpen(true)}
                disabled={isConnecting}
                className="h-9 w-full rounded border border-btn/50 bg-transparent px-4 text-[13px] font-semibold text-btn-ink transition-colors duration-150 hover:border-primary hover:bg-primary/10 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 active:translate-y-px disabled:pointer-events-none disabled:opacity-40"
              >
                {isConnecting ? "Connecting…" : "Connect wallet"}
              </button>
            </div>
          ) : (
            <div className="space-y-2">
              <p className="text-center text-[11px] text-muted-foreground">{readOnlyHint}</p>
              <button
                type="button"
                onClick={() => setWalletModalOpen(true)}
                disabled={isConnecting}
                className="h-9 w-full rounded border border-border bg-secondary/50 px-4 text-[13px] font-semibold text-foreground transition-colors duration-150 hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 active:translate-y-px disabled:pointer-events-none disabled:opacity-40"
              >
                {isConnecting ? "Connecting…" : "Connect wallet (team only)"}
              </button>
            </div>
          )}
        </div>
      </div>

      <WalletConnectModal open={walletModalOpen} onClose={() => setWalletModalOpen(false)} />
    </>
  );
}
