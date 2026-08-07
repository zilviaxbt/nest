"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { MessageCircle, Users } from "lucide-react";

import { TokenChatPanel } from "@/components/chat/TokenChatPanel";
import { ProfileAvatarThumb } from "@/components/social/ProfileIdentity";
import { ANNOUNCEMENTS_CHAT_ROOM_ID, GENERAL_CHAT_ROOM_ID } from "@/lib/chat/constants";
import { useChat } from "@/lib/chat/context";
import { mergeDmPeers, type DmRequestSummary } from "@/lib/chat/dm-requests";
import { useDmThreads } from "@/lib/chat/hooks/useDmThreads";
import { readChatSession } from "@/lib/chat/session-client";
import { useGuild } from "@/lib/guild/hooks/useGuild";
import { useProfiles } from "@/lib/profile/use-profiles";
import { dmRoomId } from "@/lib/social/dm";
import { useSocial } from "@/lib/social/context";
import { useFriends } from "@/lib/social/hooks/useFriends";
import { shortenAddress } from "@/lib/explorer/format";
import { useWallet } from "@/lib/wallet/context";
import { tryNormalizeAddress } from "@/lib/wallet/address";

export type ChatChannel = "general" | "announcements" | "guild" | "pair" | "dm";

function pairIdFromPath(pathname: string | null): string | null {
  if (!pathname) return null;
  const match = pathname.match(/^\/pair\/([^/?#]+)/i);
  if (!match?.[1]) return null;
  return tryNormalizeAddress(decodeURIComponent(match[1]));
}

function ChannelButton({
  active,
  onClick,
  children,
  title,
}: {
  active: boolean;
  onClick: () => void;
  children: ReactNode;
  title?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      className={`h-7 max-w-[9rem] truncate rounded px-2.5 text-[11px] font-semibold transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
        active
          ? "heat-edge-primary bg-primary/[0.10] text-foreground"
          : "text-muted-foreground hover:bg-primary/[0.06] hover:text-foreground"
      }`}
    >
      {children}
    </button>
  );
}

function GuildJoinPrompt({ embedded }: { embedded?: boolean }) {
  return (
    <div
      className={`flex flex-col items-center justify-center gap-3 px-4 text-center ${
        embedded ? "min-h-[220px] py-8" : "h-96 py-12"
      }`}
    >
      <div className="flex h-10 w-10 items-center justify-center rounded-full bg-primary/10 text-primary">
        <Users className="h-5 w-5" />
      </div>
      <div className="space-y-1">
        <p className="text-sm font-semibold text-foreground">Join a guild</p>
        <p className="max-w-xs text-[11px] text-muted-foreground">
          Guild chat unlocks once you create or join a guild. Head to the{" "}
          <Link href="/social" className="font-semibold text-primary hover:underline">
            Social page
          </Link>{" "}
          to get started.
        </p>
      </div>
    </div>
  );
}

function DmPeerPicker({
  embedded,
  peers,
  requests,
  selectedPeer,
  onSelect,
  onSelectRequest,
}: {
  embedded?: boolean;
  /** Friends plus accepted/outgoing thread peers (lib/chat/dm-requests merge). */
  peers: string[];
  requests: DmRequestSummary[];
  selectedPeer: string | null;
  onSelect: (address: string) => void;
  onSelectRequest: (address: string) => void;
}) {
  // Claimed wallets show avatar + display name; the rest keep the raw address row.
  const { profileFor } = useProfiles([...peers, ...requests.map((r) => r.peerAddress)]);

  const identityFor = (address: string) => {
    const profile = profileFor(address);
    return profile ? (
      <span className="flex min-w-0 items-center gap-2">
        <ProfileAvatarThumb profile={profile} size={20} />
        <span className="min-w-0">
          <span className="block truncate text-[11px] font-semibold">{profile.displayName}</span>
          <span className="block truncate font-mono text-[9px] text-muted-foreground">
            {shortenAddress(address, 6)}
          </span>
        </span>
      </span>
    ) : (
      <span className="block break-all font-mono text-[10px]">{address}</span>
    );
  };

  return (
    <div className={`flex flex-col ${embedded ? "min-h-[220px] flex-1" : "h-96"}`}>
      <div className="border-b border-border px-3 py-2">
        <p className="terminal-title">Private messages</p>
      </div>
      <div className="flex-1 overflow-y-auto p-3 space-y-1">
        {requests.length > 0 && (
          <>
            <div className="flex items-center justify-between px-1 pb-1">
              <p className="terminal-title">Message requests</p>
              <span className="num rounded border border-primary/25 bg-primary/10 px-1.5 py-0.5 text-[10px] font-semibold text-primary">
                {requests.length}
              </span>
            </div>
            {requests.map((request) => (
              <button
                key={request.roomId}
                type="button"
                onClick={() => onSelectRequest(request.peerAddress)}
                title={request.peerAddress}
                className="heat-edge-primary w-full rounded border border-border bg-primary/[0.06] px-2.5 py-2 text-left transition-colors duration-150 hover:bg-primary/[0.10] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
              >
                {identityFor(request.peerAddress)}
                {request.lastMessage ? (
                  <span className="mt-1 block truncate text-[10px] text-muted-foreground">
                    {request.lastMessage.body}
                  </span>
                ) : null}
              </button>
            ))}
            {peers.length > 0 && (
              <p className="terminal-title px-1 pb-1 pt-2">Chats</p>
            )}
          </>
        )}
        {!peers.length && !requests.length ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-center">
            <MessageCircle className="h-8 w-8 text-primary/30" />
            <p className="text-xs font-semibold text-foreground">No friends yet</p>
            <p className="max-w-xs text-[11px] text-muted-foreground">
              Add friends on the{" "}
              <Link href="/social" className="font-semibold text-primary hover:underline">
                Social page
              </Link>{" "}
              to start private messages.
            </p>
          </div>
        ) : (
          peers.map((peer) => (
            <button
              key={peer.toLowerCase()}
              type="button"
              onClick={() => onSelect(peer)}
              title={peer}
              className={`w-full rounded border px-2.5 py-2 text-left transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
                selectedPeer?.toLowerCase() === peer.toLowerCase()
                  ? "heat-edge-primary border-border bg-primary/[0.10] text-foreground"
                  : "border-border bg-card/60 hover:bg-primary/[0.06]"
              }`}
            >
              {identityFor(peer)}
            </button>
          ))
        )}
      </div>
    </div>
  );
}

export function MultiChannelChatPanel({ embedded = false }: { embedded?: boolean }) {
  const pathname = usePathname();
  const { address, isConnected } = useWallet();
  const { pairRoom } = useChat();
  const { status: guildStatus } = useGuild(address);
  const {
    status: friendsStatus,
    needsAuthorization: friendsNeedAuthorization,
    authorize: authorizeFriends,
  } = useFriends(address);
  const [authorizing, setAuthorizing] = useState(false);
  const [authorizeError, setAuthorizeError] = useState<string | null>(null);
  // Guild reads need a proven session too, and unlike DMs there is no
  // needsAuthorization flag to lean on — GET /api/guild is still address-keyed, so
  // membership resolves fine while the message read does not.
  const [hasChatSession, setHasChatSession] = useState(true);
  const { selectedDmPeer, setSelectedDmPeer, requestedChatChannel, clearChatChannelRequest } =
    useSocial();
  const [channel, setChannel] = useState<ChatChannel>("general");

  // Message requests + non-friend threads (client mirror; server authoritative).
  const {
    requests: dmRequests,
    threadPeers: dmThreadPeers,
    loading: dmThreadsLoading,
    respond: respondToDmRequest,
  } = useDmThreads(address);
  /** The pending request currently open in the Accept/Decline preview. */
  const [dmRequestPeer, setDmRequestPeer] = useState<string | null>(null);
  const [dmRequestBusy, setDmRequestBusy] = useState(false);
  const [dmRequestError, setDmRequestError] = useState<string | null>(null);

  const urlPairId = useMemo(() => pairIdFromPath(pathname), [pathname]);
  const guildRoom = guildStatus?.guild ?? null;
  const friends = friendsStatus?.friends ?? [];
  // The DM list is friends plus accepted / viewer-initiated threads.
  const dmPeers = mergeDmPeers(
    friends.map((f) => f.address),
    dmThreadPeers,
  );

  // Selected DM peer's claimed profile (if any) names the tab/header; the
  // module cache is shared with the picker, so this is usually already warm.
  const { profileFor } = useProfiles([selectedDmPeer, dmRequestPeer]);
  const dmPeerProfile = selectedDmPeer ? profileFor(selectedDmPeer) : undefined;
  const dmRequestPeerProfile = dmRequestPeer ? profileFor(dmRequestPeer) : undefined;

  const activePairRoom = useMemo(() => {
    if (pairRoom) return pairRoom;
    if (!urlPairId) return null;
    return { id: urlPairId, label: shortenAddress(urlPairId, 4) };
  }, [pairRoom, urlPairId]);

  useEffect(() => {
    if (requestedChatChannel) {
      setChannel(requestedChatChannel);
      // A programmatic DM open (openDmWith) targets a thread, never a stale
      // request preview.
      setDmRequestPeer(null);
      clearChatChannelRequest();
    }
  }, [requestedChatChannel, clearChatChannelRequest]);

  useEffect(() => {
    if (!activePairRoom && channel === "pair") setChannel("general");
  }, [activePairRoom, channel]);

  // Close the request preview once its request is gone (accepted/declined here
  // or resolved elsewhere). Skipped while a refresh is in flight so the preview
  // doesn't flicker away on transiently empty data.
  useEffect(() => {
    if (
      dmRequestPeer &&
      !dmThreadsLoading &&
      !dmRequests.some((r) => r.peerAddress.toLowerCase() === dmRequestPeer.toLowerCase())
    ) {
      setDmRequestPeer(null);
    }
  }, [dmRequestPeer, dmRequests, dmThreadsLoading]);

  const respondToRequest = (peer: string, accept: boolean) => {
    setDmRequestBusy(true);
    setDmRequestError(null);
    void (async () => {
      try {
        await respondToDmRequest(peer, accept);
        setDmRequestPeer(null);
        // Accepted threads move into the normal DM list live — open it now.
        if (accept) setSelectedDmPeer(peer);
      } catch (err) {
        setDmRequestError(err instanceof Error ? err.message : "Action failed");
      } finally {
        setDmRequestBusy(false);
      }
    })();
  };

  const guildTabLabel = guildRoom ? guildRoom.guild.name : "Guild";
  const showGuildPlaceholder = channel === "guild" && !guildRoom;

  useEffect(() => {
    setHasChatSession(address ? Boolean(readChatSession(address)) : true);
  }, [address, channel]);

  /** Channels whose reads the server authorizes from a session rather than a param. */
  const needsAuthorization =
    (channel === "dm" && friendsNeedAuthorization) ||
    (channel === "guild" && Boolean(guildRoom) && !hasChatSession);
  const dmRoom =
    channel === "dm" && address && selectedDmPeer
      ? dmRoomId(address, selectedDmPeer)
      : null;
  const showDmPicker = channel === "dm" && !selectedDmPeer;

  const roomId =
    channel === "pair" && activePairRoom
      ? activePairRoom.id
      : channel === "announcements"
        ? ANNOUNCEMENTS_CHAT_ROOM_ID
        : channel === "guild" && guildRoom
          ? guildRoom.chatRoomId
          : channel === "dm" && dmRoom
            ? dmRoom
            : GENERAL_CHAT_ROOM_ID;

  const emptyHint =
    channel === "pair"
      ? "Be the first to discuss this pair."
      : channel === "announcements"
        ? "Official updates from the Nest team will appear here."
        : channel === "guild" && guildRoom
          ? `Chat with ${guildRoom.guild.name} members.`
          : channel === "dm" && selectedDmPeer
            ? `Private chat with ${dmPeerProfile?.displayName ?? shortenAddress(selectedDmPeer, 6)}.`
            : "Say hi to the Nest community.";

  const canPost = channel !== "announcements";
  const readOnlyHint =
    channel === "announcements"
      ? "Only the Nest team can post announcements."
      : channel === "guild"
        ? "Only guild members can post here."
        : channel === "dm"
          ? "This wallet only accepts messages from friends."
          : "You cannot post in this channel.";

  const dmTabLabel = selectedDmPeer
    ? (dmPeerProfile?.displayName ?? shortenAddress(selectedDmPeer, 4))
    : dmRequests.length > 0
      ? `DMs (${dmRequests.length})`
      : "DMs";

  return (
    <div className={`flex flex-col overflow-hidden ${embedded ? "h-full min-h-0" : ""}`}>
      <div className="flex flex-wrap gap-1 border-b border-border bg-[hsl(var(--sidebar))]/60 px-2.5 py-2.5">
        <ChannelButton active={channel === "general"} onClick={() => setChannel("general")}>
          General
        </ChannelButton>
        <ChannelButton active={channel === "announcements"} onClick={() => setChannel("announcements")}>
          Announcements
        </ChannelButton>
        <ChannelButton
          active={channel === "guild"}
          onClick={() => setChannel("guild")}
          title={guildRoom ? guildRoom.guild.name : "Join a guild to chat"}
        >
          {guildTabLabel}
        </ChannelButton>
        <ChannelButton
          active={channel === "dm"}
          onClick={() => setChannel("dm")}
          title={selectedDmPeer ? selectedDmPeer : "Private messages"}
        >
          {dmTabLabel}
        </ChannelButton>
        {activePairRoom ? (
          <ChannelButton active={channel === "pair"} onClick={() => setChannel("pair")} title={activePairRoom.label}>
            {activePairRoom.label}
          </ChannelButton>
        ) : null}
      </div>

      {channel === "dm" && !isConnected ? (
        <div className={`flex items-center justify-center px-4 text-center text-[11px] text-muted-foreground ${embedded ? "min-h-[220px]" : "h-96"}`}>
          Connect your wallet to send private messages.
        </div>
      ) : showGuildPlaceholder ? (
        <GuildJoinPrompt embedded={embedded} />
      ) : needsAuthorization ? (
        // Both the friend list and guild message history are now read against a
        // proven session, so without this the panel would just render empty with a
        // small "Not authorized" line and no way to recover except sending a message.
        <div
          className={`flex flex-col items-center justify-center gap-3 px-5 text-center ${
            embedded ? "min-h-[220px] flex-1" : "h-96"
          }`}
        >
          <MessageCircle className="h-8 w-8 text-primary/30" />
          <p className="text-xs font-semibold text-foreground">
            {channel === "guild" ? "Authorize guild chat" : "Authorize private messages"}
          </p>
          <p className="max-w-xs text-[11px] text-muted-foreground">
            {channel === "guild"
              ? "Guild messages are only readable by members. Authorize once with an off-chain signature — not a transaction — to unlock them for 24h."
              : "Your friends list is private to your wallet. Authorize once with an off-chain signature — not a transaction — to unlock DMs for 24h."}
          </p>
          {authorizeError && (
            <p className="max-w-xs text-[11px] text-destructive">{authorizeError}</p>
          )}
          <button
            type="button"
            disabled={authorizing}
            onClick={() => {
              setAuthorizing(true);
              setAuthorizeError(null);
              void authorizeFriends()
                .then(() => setHasChatSession(true))
                .catch((e: unknown) =>
                  setAuthorizeError(e instanceof Error ? e.message : "Failed to authorize"),
                )
                .finally(() => setAuthorizing(false));
            }}
            className="h-8 rounded border border-btn/50 bg-transparent px-3 text-[12px] font-semibold text-btn-ink transition-colors duration-150 hover:border-primary hover:bg-primary/10 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 active:translate-y-px disabled:pointer-events-none disabled:opacity-40"
          >
            {authorizing ? "Authorizing…" : "Authorize"}
          </button>
        </div>
      ) : showDmPicker && dmRequestPeer && address ? (
        // Message-request preview: read the thread, then Accept or Decline.
        <div className={`flex flex-col ${embedded ? "min-h-[220px] flex-1" : ""}`}>
          <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-1.5">
            <span className="flex min-w-0 items-center gap-1.5">
              {dmRequestPeerProfile ? (
                <ProfileAvatarThumb profile={dmRequestPeerProfile} size={18} />
              ) : null}
              <span className="min-w-0">
                <p
                  className={`truncate text-[10px] text-primary ${dmRequestPeerProfile ? "font-semibold" : "font-mono"}`}
                  title={dmRequestPeer}
                >
                  {dmRequestPeerProfile ? dmRequestPeerProfile.displayName : dmRequestPeer}
                </p>
                <p className="terminal-title text-[9px]">Message request</p>
              </span>
            </span>
            <span className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                disabled={dmRequestBusy}
                onClick={() => respondToRequest(dmRequestPeer, true)}
                className="h-7 rounded border border-btn/50 bg-transparent px-2.5 text-[10px] font-semibold text-btn-ink transition-colors duration-150 hover:border-primary hover:bg-primary/10 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 active:translate-y-px disabled:pointer-events-none disabled:opacity-40"
              >
                Accept
              </button>
              <button
                type="button"
                disabled={dmRequestBusy}
                onClick={() => respondToRequest(dmRequestPeer, false)}
                className="h-7 rounded border border-border px-2.5 text-[10px] font-medium text-muted-foreground transition-colors duration-150 hover:border-destructive/40 hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-40"
              >
                Decline
              </button>
              <button
                type="button"
                onClick={() => setDmRequestPeer(null)}
                className="text-[10px] text-muted-foreground hover:text-foreground"
              >
                Back
              </button>
            </span>
          </div>
          {dmRequestError && (
            <p className="border-b border-border px-3 py-1.5 text-[11px] text-destructive">
              {dmRequestError}
            </p>
          )}
          <TokenChatPanel
            key={dmRoomId(address, dmRequestPeer)}
            roomId={dmRoomId(address, dmRequestPeer)}
            emptyHint=""
            canPost={false}
            readOnlyHint="Accept this request to reply."
            embedded={embedded}
          />
        </div>
      ) : showDmPicker ? (
        <DmPeerPicker
          embedded={embedded}
          peers={dmPeers}
          requests={dmRequests}
          selectedPeer={selectedDmPeer}
          onSelect={setSelectedDmPeer}
          onSelectRequest={(peer) => {
            setDmRequestError(null);
            setDmRequestPeer(peer);
          }}
        />
      ) : (
        <>
          {channel === "dm" && selectedDmPeer ? (
            <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-1.5">
              <span className="flex min-w-0 items-center gap-1.5">
                {dmPeerProfile ? <ProfileAvatarThumb profile={dmPeerProfile} size={18} /> : null}
                <p
                  className={`truncate text-[10px] text-primary ${dmPeerProfile ? "font-semibold" : "font-mono"}`}
                  title={selectedDmPeer}
                >
                  {dmPeerProfile ? dmPeerProfile.displayName : selectedDmPeer}
                </p>
              </span>
              <button
                type="button"
                onClick={() => setSelectedDmPeer(null)}
                className="text-[10px] text-muted-foreground hover:text-foreground"
              >
                Change
              </button>
            </div>
          ) : null}
          <TokenChatPanel
            key={roomId}
            roomId={roomId}
            emptyHint={emptyHint}
            canPost={canPost}
            readOnlyHint={readOnlyHint}
            embedded={embedded}
          />
        </>
      )}
    </div>
  );
}
