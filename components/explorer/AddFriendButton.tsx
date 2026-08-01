"use client";

import { useState } from "react";
import { Check, Loader2, UserPlus } from "lucide-react";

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
  const { status, error, refresh, sendFriendRequest, respondToFriendRequest } = useFriends(address);
  const [walletModalOpen, setWalletModalOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  if (!isConnected || !address) {
    return (
      <div className={className}>
        <button
          type="button"
          onClick={() => setWalletModalOpen(true)}
          disabled={isConnecting}
          className="inline-flex items-center gap-1.5 rounded-lg border border-border/60 bg-background/40 px-3 py-1.5 text-[11px] font-medium text-muted-foreground transition-colors hover:border-primary/40 hover:bg-accent/40 hover:text-foreground disabled:opacity-50"
        >
          <UserPlus className="h-3.5 w-3.5" />
          {isConnecting ? "Connecting…" : "Connect to add friend"}
        </button>
        <WalletConnectModal open={walletModalOpen} onClose={() => setWalletModalOpen(false)} />
      </div>
    );
  }

  const state = deriveProfileFriendState(address, profileAddress, status);
  // The owner sees their card exactly as strangers do, minus this button.
  if (state.kind === "self") return null;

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
        <span
          title="You and this wallet are friends on Nest"
          className="inline-flex items-center gap-1 rounded-full bg-success/10 px-2 py-0.5 text-[10px] font-semibold uppercase text-success ring-1 ring-success/30"
        >
          <Check className="h-3 w-3" />
          Friends
        </span>
      ) : state.kind === "request-sent" ? (
        <button
          type="button"
          disabled
          className="inline-flex items-center gap-1.5 rounded-lg border border-border/60 bg-background/40 px-3 py-1.5 text-[11px] font-medium text-muted-foreground opacity-70"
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
          className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-[11px] font-semibold text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-50"
        >
          {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <UserPlus className="h-3.5 w-3.5" />}
          {state.kind === "request-received" ? "Accept request" : "Add friend"}
        </button>
      )}
      {inlineError && <p className="mt-1.5 text-[11px] text-red-400">{inlineError}</p>}
    </div>
  );
}
