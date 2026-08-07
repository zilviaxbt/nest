"use client";

import { useState } from "react";
import { Check, Loader2, UserMinus, UserPlus } from "lucide-react";

import { WalletConnectModal } from "@/components/wallet/WalletConnectModal";
import { deriveProfileFriendState } from "@/lib/social/friend-state";
import { useFriends } from "@/lib/social/hooks/useFriends";
import { useWallet } from "@/lib/wallet/context";

/**
 * "Add friend" action on a claimed profile's AddressHero card. The friend
 * state is derived purely from the viewer's /api/friends status payload
 * (lib/social/friend-state) — no per-profile status endpoint. That read is
 * session-gated, so a connected viewer without a session simply sees the
 * default "Add friend"; the first mutation mints the 24h session (one wallet
 * signature, handled inside useFriends).
 */
export function AddFriendButton({
  profileAddress,
  className,
}: {
  /** The claimed wallet this page is about (PublicProfile.address). */
  profileAddress: string;
  className?: string;
}) {
  const { address, isConnected, isConnecting } = useWallet();
  const { status, error, refresh, sendFriendRequest, respondToFriendRequest, removeFriend } =
    useFriends(address);
  const [walletModalOpen, setWalletModalOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);

  if (!isConnected || !address) {
    return (
      <div className={className}>
        <button
          type="button"
          onClick={() => setWalletModalOpen(true)}
          disabled={isConnecting}
          className="inline-flex h-8 items-center gap-1.5 rounded border border-border bg-secondary/50 px-3 text-[12px] font-medium text-foreground transition-colors duration-150 hover:bg-secondary disabled:pointer-events-none disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          <UserPlus className="h-3.5 w-3.5" />
          {isConnecting ? "Connecting…" : "Connect to add friend"}
        </button>
        <WalletConnectModal open={walletModalOpen} onClose={() => setWalletModalOpen(false)} />
      </div>
    );
  }

  const state = deriveProfileFriendState(address, profileAddress, status);
  // The owner sees the button too — disabled with an honest reason — so their
  // page reads the way strangers see it rather than mysteriously missing a
  // control they know exists (Jesse's call: visible beats vanished).
  if (state.kind === "self") {
    return (
      <div className={className}>
        <button
          type="button"
          disabled
          title="You can't send yourself a friend request"
          className="inline-flex h-8 items-center gap-1.5 rounded border border-border bg-secondary/50 px-3 text-[12px] font-medium text-foreground opacity-40"
        >
          <UserPlus className="h-3.5 w-3.5" />
          Add friend
        </button>
        <p className="mt-1.5 text-[11px] text-muted-foreground">
          You can&apos;t send yourself a friend request.
        </p>
      </div>
    );
  }

  const run = (fn: () => Promise<void>) => {
    setBusy(true);
    setActionError(null);
    void (async () => {
      try {
        await fn();
      } catch (err) {
        // The friends API returns clean user-facing strings (privacy
        // rejections, duplicate requests, expired sessions) — show verbatim.
        setActionError(err instanceof Error ? err.message : "Action failed");
      } finally {
        // Refresh even after a failure: "already pending"/"already friends"
        // rejections mean the local state is stale, and refresh never throws.
        await refresh();
        setBusy(false);
      }
    })();
  };

  const inlineError = actionError ?? error;

  return (
    <div className={className}>
      {state.kind === "friends" ? (
        <span className="inline-flex flex-wrap items-center gap-2">
          <span
            title="You and this wallet are friends on Nest"
            className="inline-flex h-6 items-center gap-1 rounded border border-success/30 bg-success/10 px-2 font-mono text-[11px] text-success"
          >
            <Check className="h-3 w-3" />
            Friends
          </span>
          {/* Two-step remove: first click ARMS, second executes — the house
              two-stage destructive grammar (solid red never rests). Arming
              resets on blur; refresh reconciles either way. */}
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              if (!confirmRemove) {
                setConfirmRemove(true);
                return;
              }
              run(async () => {
                await removeFriend(profileAddress);
                setConfirmRemove(false);
              });
            }}
            onBlur={() => setConfirmRemove(false)}
            className={`inline-flex h-8 items-center gap-1.5 rounded px-3 text-[12px] font-semibold transition-colors duration-150 disabled:pointer-events-none disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
              confirmRemove
                ? "bg-destructive text-white"
                : "border border-destructive/40 text-destructive hover:bg-destructive/10"
            }`}
          >
            {busy ? <Loader2 className="h-3 w-3 motion-safe:animate-spin" /> : <UserMinus className="h-3 w-3" />}
            {confirmRemove ? "Confirm remove" : "Remove friend"}
          </button>
        </span>
      ) : state.kind === "request-sent" ? (
        <button
          type="button"
          disabled
          className="inline-flex h-8 items-center gap-1.5 rounded border border-border bg-secondary/50 px-3 text-[12px] font-medium text-foreground opacity-40"
        >
          <Check className="h-3.5 w-3.5" />
          Request sent
        </button>
      ) : (
        <button
          type="button"
          disabled={busy}
          onClick={() =>
            run(async () => {
              if (state.kind === "request-received") {
                await respondToFriendRequest(state.requestId, true);
              } else {
                await sendFriendRequest(profileAddress);
              }
            })
          }
          className="inline-flex h-8 items-center gap-1.5 rounded border border-btn/50 bg-transparent px-3 text-[12px] font-semibold text-btn-ink transition-colors duration-150 hover:border-primary hover:bg-primary/10 hover:text-primary active:translate-y-px disabled:pointer-events-none disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          {busy ? <Loader2 className="h-3.5 w-3.5 motion-safe:animate-spin" /> : <UserPlus className="h-3.5 w-3.5" />}
          {state.kind === "request-received" ? "Accept request" : "Add friend"}
        </button>
      )}
      {inlineError && <p className="mt-1.5 font-mono text-[11px] text-destructive">{inlineError}</p>}
    </div>
  );
}
