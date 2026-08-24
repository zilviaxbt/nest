"use client";

/**
 * The share card's Follow control — the same three-state truth as the board
 * (the singleton is the single source), sized for a page header. This is the
 * loop the card exists to start: someone pastes the link, the reader sees a
 * verified record, one click here subscribes them to every trade.
 */

import { useCallback, useEffect, useState } from "react";

import { WalletConnectModal } from "@/components/wallet/WalletConnectModal";
import {
  followWallet,
  unfollowWallet,
  useFollowedWallets,
  type FollowRefusal,
} from "@/lib/follows/useFollowedWallets";
import { useWallet } from "@/lib/wallet/context";

export function TraderFollowButton({ trader }: { trader: string }) {
  const { address, signMessage } = useWallet();
  const follows = useFollowedWallets(address);
  const [connectOpen, setConnectOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [armed, setArmed] = useState(false);
  const [refusal, setRefusal] = useState<FollowRefusal | null>(null);

  useEffect(() => {
    if (!armed) return;
    const t = setTimeout(() => setArmed(false), 3000);
    return () => clearTimeout(t);
  }, [armed]);

  const state = follows.stateFor(trader);

  const onFollow = useCallback(async () => {
    if (!address) {
      setConnectOpen(true);
      return;
    }
    setBusy(true);
    setRefusal(null);
    try {
      await followWallet(address, signMessage, trader);
    } catch (err) {
      setRefusal(err as FollowRefusal);
    } finally {
      setBusy(false);
    }
  }, [address, signMessage, trader]);

  const onUnfollow = useCallback(async () => {
    if (!address) return;
    setBusy(true);
    setRefusal(null);
    try {
      await unfollowWallet(address, trader);
    } catch (err) {
      setRefusal(err as FollowRefusal);
    } finally {
      setBusy(false);
    }
  }, [address, trader]);

  return (
    <div className="flex shrink-0 flex-col items-end gap-1">
      {state === "followed" ? (
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            if (!armed) {
              setArmed(true);
              return;
            }
            setArmed(false);
            void onUnfollow();
          }}
          onBlur={() => setArmed(false)}
          className={`num rounded border px-3 py-1.5 text-[12px] font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-50 ${
            armed
              ? "border-destructive bg-destructive/15 text-destructive"
              : "border-border bg-muted/40 text-muted-foreground hover:border-destructive/60 hover:text-destructive"
          }`}
          title={
            armed
              ? "Click again to unfollow — deletes the alert rule and its fire history"
              : "Following — every trade fires an alert"
          }
        >
          {busy ? "…" : armed ? "Unfollow?" : "Following"}
        </button>
      ) : state === "muted" ? (
        <button
          type="button"
          disabled={busy}
          onClick={() => void onFollow()}
          className="num rounded border border-warning/50 bg-warning/10 px-3 py-1.5 text-[12px] font-semibold text-warning transition-colors hover:border-warning focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-50"
          title="Muted — fires nothing, and missed trades are NOT replayed on unmute. Click to re-enable."
        >
          {busy ? "…" : "Muted"}
        </button>
      ) : (
        <button
          type="button"
          disabled={busy}
          onClick={() => void onFollow()}
          className="num rounded border border-primary/40 bg-primary/[0.08] px-3 py-1.5 text-[12px] font-semibold text-primary transition-colors hover:border-primary hover:bg-primary/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-50"
          title="Alert me on every trade this wallet makes — one tap to the same trade"
        >
          {busy ? "…" : "Follow"}
        </button>
      )}
      {refusal ? (
        <p className="max-w-[240px] text-right font-mono text-[10px] leading-snug text-destructive">
          {refusal.message}
          {refusal.atCap ? ` · ${follows.count}/${follows.cap} alert slots used` : ""}
        </p>
      ) : null}
      <WalletConnectModal open={connectOpen} onClose={() => setConnectOpen(false)} />
    </div>
  );
}
