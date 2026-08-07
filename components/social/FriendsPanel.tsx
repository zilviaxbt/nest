"use client";

import { useMemo, useState } from "react";
import { Loader2, MessageCircle, UserMinus, UserPlus } from "lucide-react";

import { ProfileAvatarThumb } from "@/components/social/ProfileIdentity";
import { useProfiles } from "@/lib/profile/use-profiles";
import { useSocial } from "@/lib/social/context";
import { useFriends } from "@/lib/social/hooks/useFriends";
import { shortenAddress } from "@/lib/explorer/format";
import { useWallet } from "@/lib/wallet/context";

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
          <p className="rounded-lg border border-red-500/30 bg-red-500/10 px-2.5 py-2 text-[11px] text-red-300">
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
          className="w-full rounded-lg bg-primary px-3 py-2 text-[11px] font-semibold text-primary-foreground disabled:opacity-50"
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
        <p className="rounded-lg border border-red-500/30 bg-red-500/10 px-2.5 py-2 text-[11px] text-red-300">
          {actionError ?? error}
        </p>
      )}

      <div className="rounded-xl border border-border bg-muted/20 p-3 space-y-2">
        <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/70">
          Message privacy
        </p>
        <label className="flex items-start gap-2 cursor-pointer">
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
        <label className="flex items-start gap-2 cursor-pointer">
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
        <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/70">
          Add friend
        </p>
        <div className="flex gap-2">
          <input
            value={friendAddress}
            onChange={(e) => setFriendAddress(e.target.value)}
            placeholder="0x…"
            className="min-w-0 flex-1 rounded-lg border border-border bg-background px-2.5 py-2 font-mono text-[11px]"
          />
          <button
            type="submit"
            disabled={busy || !friendAddress.trim()}
            className="inline-flex items-center gap-1 rounded-lg bg-primary px-3 py-2 text-[11px] font-semibold text-primary-foreground disabled:opacity-50"
          >
            <UserPlus className="h-3.5 w-3.5" />
            Add
          </button>
        </div>
      </form>

      {status?.incomingRequests.length ? (
        <div className="space-y-2">
          <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/70">
            Friend requests
          </p>
          {status.incomingRequests.map((request) => {
            const requester = profileFor(request.fromAddress);
            return (
            <div
              key={request.id}
              className="flex items-center justify-between gap-2 rounded-lg border border-primary/20 bg-primary/5 px-2.5 py-2"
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
                  className="rounded-md bg-primary px-2 py-1 text-[10px] font-semibold text-primary-foreground"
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
                  className="rounded-md border border-border px-2 py-1 text-[10px]"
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
        <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/70">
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
                className="flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/20 px-2.5 py-2"
              >
                {profile ? (
                  /* Claimed: avatar + display name lead, address secondary. */
                  <span className="flex min-w-0 items-center gap-2">
                    <ProfileAvatarThumb profile={profile} size={24} />
                    <span className="min-w-0">
                      <span className="block truncate text-[11px] font-semibold text-foreground">
                        {profile.displayName}
                      </span>
                      <span
                        className="block truncate font-mono text-[9px] text-muted-foreground"
                        title={friend.address}
                      >
                        {shortenAddress(friend.address, 6)}
                      </span>
                    </span>
                  </span>
                ) : (
                  <span className="font-mono text-[10px]" title={friend.address}>
                    {friend.address}
                  </span>
                )}
                <div className="flex shrink-0 gap-1">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => openDmWith(friend.address)}
                    className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-[10px] hover:bg-muted/50"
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
                    className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-[10px] text-red-300 hover:bg-red-500/10"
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
