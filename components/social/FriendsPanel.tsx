"use client";

import { useMemo, useState } from "react";
import { Loader2, MessageCircle, UserMinus, UserPlus } from "lucide-react";

import { CopyAckButton } from "@/components/intel/CopyAckButton";
import { ProfileAvatarThumb } from "@/components/social/ProfileIdentity";
import { useProfiles } from "@/lib/profile/use-profiles";
import { useSocial } from "@/lib/social/context";
import { useFriends } from "@/lib/social/hooks/useFriends";
import { shortenAddress } from "@/lib/explorer/format";
import { useWallet } from "@/lib/wallet/context";

/**
 * Friends + DM privacy card on /social. Aurora grammar (docs/AURORA.md →
 * Component grammar): micro-labels are .terminal-title, addresses render mono
 * middle-ellipsis with a copy ack, errors speak the UI-state --destructive
 * voice (never market red), buttons are sentence-case recipes. All
 * /api/friends/* wiring is unchanged.
 */
export function FriendsPanel() {
  const { address } = useWallet();
  const { openDmWith } = useSocial();
  const {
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
  } = useFriends(address);

  const [friendAddress, setFriendAddress] = useState("");
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  // One batched profile lookup covering every wallet this panel renders —
  // friends lead with avatar + display name when claimed, requests get names.
  const panelAddresses = useMemo(() => {
    if (!status) return [] as string[];
    return [
      ...status.friends.map((f) => f.address),
      ...status.incomingRequests.map((r) => r.fromAddress),
      ...status.outgoingRequests.map((r) => r.toAddress),
    ];
  }, [status]);
  const { profileFor } = useProfiles(panelAddresses);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setActionError(null);
    try {
      await fn();
      await refresh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Action failed");
    } finally {
      setBusy(false);
    }
  };

  if (!address) return null;

  if (loading && !status) {
    return (
      <div className="flex items-center justify-center py-8 text-muted-foreground">
        <Loader2 className="h-5 w-5 motion-safe:animate-spin" />
      </div>
    );
  }

  if (needsAuthorization) {
    return (
      <div className="space-y-3 text-xs">
        {(error || actionError) && (
          <p className="rounded border border-destructive/40 bg-destructive/10 px-2.5 py-2 text-[11px] text-destructive">
            {actionError ?? error}
          </p>
        )}
        <p className="text-[11px] text-muted-foreground">
          Your friends list and DM privacy are private to your wallet. Authorize once with an
          off-chain signature (not a transaction) to unlock them for 24h.
        </p>
        <button
          type="button"
          disabled={busy}
          onClick={() => void run(authorize)}
          className="h-8 w-full rounded border border-btn/50 bg-transparent px-3 text-[12px] font-semibold text-btn-ink transition-colors duration-150 hover:border-primary hover:bg-primary/10 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 active:translate-y-px disabled:pointer-events-none disabled:opacity-40"
        >
          {busy ? "Authorizing…" : "Authorize"}
        </button>
      </div>
    );
  }

  const privacy = status?.settings.messagePrivacy ?? "everyone";

  return (
    <div className="space-y-4 text-xs">
      {(error || actionError) && (
        <p className="rounded border border-destructive/40 bg-destructive/10 px-2.5 py-2 text-[11px] text-destructive">
          {actionError ?? error}
        </p>
      )}

      <div className="space-y-2 rounded border border-border bg-card/60 p-3">
        <p className="terminal-title">Message privacy</p>
        <label className="flex cursor-pointer items-start gap-2">
          <input
            type="radio"
            name="message-privacy"
            checked={privacy === "everyone"}
            onChange={() => void run(async () => updatePrivacy("everyone"))}
            className="mt-0.5"
          />
          <span>
            <span className="font-semibold text-foreground">Everyone</span>
            <span className="block text-[10px] text-muted-foreground">Any wallet can send you DMs</span>
          </span>
        </label>
        <label className="flex cursor-pointer items-start gap-2">
          <input
            type="radio"
            name="message-privacy"
            checked={privacy === "friends_only"}
            onChange={() => void run(async () => updatePrivacy("friends_only"))}
            className="mt-0.5"
          />
          <span>
            <span className="font-semibold text-foreground">Friends only</span>
            <span className="block text-[10px] text-muted-foreground">Only accepted friends can message you</span>
          </span>
        </label>
      </div>

      <form
        className="space-y-2"
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            await sendFriendRequest(friendAddress);
            setFriendAddress("");
          });
        }}
      >
        <p className="terminal-title">Add friend</p>
        <div className="flex gap-2">
          <input
            value={friendAddress}
            onChange={(e) => setFriendAddress(e.target.value)}
            placeholder="0x…"
            className="h-8 min-w-0 flex-1 rounded border border-border bg-input px-2.5 font-mono text-[11px] text-foreground placeholder:text-muted-foreground focus:border-primary/60 focus:outline-none focus:ring-1 focus:ring-primary/30"
          />
          <button
            type="submit"
            disabled={busy || !friendAddress.trim()}
            className="inline-flex h-8 items-center gap-1 rounded border border-btn/50 bg-transparent px-3 text-[12px] font-semibold text-btn-ink transition-colors duration-150 hover:border-primary hover:bg-primary/10 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 active:translate-y-px disabled:pointer-events-none disabled:opacity-40"
          >
            <UserPlus className="h-3.5 w-3.5" />
            Add
          </button>
        </div>
      </form>

      {status?.incomingRequests.length ? (
        <div className="space-y-2">
          <p className="terminal-title">Friend requests</p>
          {status.incomingRequests.map((request) => {
            const requester = profileFor(request.fromAddress);
            return (
            <div
              key={request.id}
              className="heat-edge-primary flex items-center justify-between gap-2 rounded border border-border bg-primary/[0.06] px-2.5 py-2"
            >
              {requester ? (
                <span
                  className="flex min-w-0 items-center gap-1.5"
                  title={request.fromAddress}
                >
                  <ProfileAvatarThumb profile={requester} size={18} />
                  <span className="truncate text-[11px] font-semibold">{requester.displayName}</span>
                </span>
              ) : (
                <span className="font-mono text-[10px]" title={request.fromAddress}>
                  {shortenAddress(request.fromAddress, 5)}
                </span>
              )}
              <div className="flex gap-1">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      await respondToFriendRequest(request.id, true);
                    })
                  }
                  className="h-7 rounded border border-btn/50 bg-transparent px-2 text-[10px] font-semibold text-btn-ink transition-colors duration-150 hover:border-primary hover:bg-primary/10 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 active:translate-y-px disabled:pointer-events-none disabled:opacity-40"
                >
                  Accept
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      await respondToFriendRequest(request.id, false);
                    })
                  }
                  className="h-7 rounded border border-border bg-secondary/50 px-2 text-[10px] text-foreground transition-colors duration-150 hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 active:translate-y-px disabled:pointer-events-none disabled:opacity-40"
                >
                  Decline
                </button>
              </div>
            </div>
            );
          })}
        </div>
      ) : null}

      {status?.outgoingRequests.length ? (
        <div className="space-y-1">
          {status.outgoingRequests.map((request) => (
            <p key={request.id} className="text-[10px] text-muted-foreground" title={request.toAddress}>
              Pending request to{" "}
              {profileFor(request.toAddress)?.displayName ?? shortenAddress(request.toAddress, 5)}
            </p>
          ))}
        </div>
      ) : null}

      <div className="space-y-2">
        <p className="terminal-title">
          Friends ({status?.friends.length ?? 0})
        </p>
        {!status?.friends.length ? (
          <p className="text-[11px] text-muted-foreground">No friends yet. Send a request by wallet address.</p>
        ) : (
          <div className="space-y-1">
            {status.friends.map((friend) => {
              const profile = profileFor(friend.address);
              return (
              <div
                key={friend.address}
                className="flex items-center justify-between gap-2 rounded border border-border bg-card/60 px-2.5 py-2"
              >
                {profile ? (
                  /* Claimed: avatar + display name lead, address secondary. */
                  <span className="flex min-w-0 items-center gap-2">
                    <ProfileAvatarThumb profile={profile} size={24} />
                    <span className="min-w-0">
                      <span className="block truncate text-[11px] font-semibold text-foreground">
                        {profile.displayName}
                      </span>
                      <span className="flex min-w-0 items-center gap-0.5">
                        <span
                          className="truncate font-mono text-[9px] text-muted-foreground"
                          title={friend.address}
                        >
                          {shortenAddress(friend.address, 6)}
                        </span>
                        <CopyAckButton value={friend.address} label="Copy wallet address" />
                      </span>
                    </span>
                  </span>
                ) : (
                  <span className="flex min-w-0 items-center gap-0.5">
                    <span className="truncate font-mono text-[10px]" title={friend.address}>
                      {shortenAddress(friend.address, 8)}
                    </span>
                    <CopyAckButton value={friend.address} label="Copy wallet address" />
                  </span>
                )}
                <div className="flex shrink-0 gap-1">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => openDmWith(friend.address)}
                    className="inline-flex h-7 items-center gap-1 rounded border border-border px-2 text-[10px] text-muted-foreground transition-colors duration-150 hover:bg-muted/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-40"
                    title="Open DM"
                  >
                    <MessageCircle className="h-3 w-3" />
                    Message
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        await removeFriend(friend.address);
                      })
                    }
                    className="inline-flex h-7 items-center gap-1 rounded border border-destructive/40 px-2 text-[10px] text-destructive transition-colors duration-150 hover:bg-destructive/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-40"
                    title="Remove friend"
                  >
                    <UserMinus className="h-3 w-3" />
                  </button>
                </div>
              </div>
              );
            })}
          </div>
        )}
      </div>

      {busy ? (
        <div className="flex justify-center text-muted-foreground">
          <Loader2 className="h-4 w-4 motion-safe:animate-spin" />
        </div>
      ) : null}
    </div>
  );
}
