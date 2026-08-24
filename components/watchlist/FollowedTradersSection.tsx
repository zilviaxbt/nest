"use client";

/**
 * The Favorites page's followed-traders shelf (owner ruling 2026-08-24 #1):
 * this list is DERIVED from the wallet's repeating WALLET_TRADE alert rules —
 * the follow state's single source of truth — never from localStorage. Pools
 * keep the star system; wallets live here, because a starred address in the
 * pool store rendered nothing and could not even be unstarred.
 *
 * Session honesty: rules are per-wallet and need a session to read. With no
 * session the truthful answer is "unknown", not an empty list — so this
 * renders an authorize affordance instead of pretending the user follows
 * nobody. The signature pops only from that click, never on mount.
 */

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";

import { ProfileAvatarThumb } from "@/components/social/ProfileIdentity";
import { shortenAddress } from "@/lib/explorer/format";
import {
  followWallet,
  syncFollows,
  unfollowWallet,
  useFollowedWallets,
  type FollowRefusal,
} from "@/lib/follows/useFollowedWallets";
import { useProfiles } from "@/lib/profile/use-profiles";
import { readChatSession } from "@/lib/chat/session-client";
import { ensureWalletSession } from "@/lib/social/client";
import { useWallet } from "@/lib/wallet/context";

export function FollowedTradersSection() {
  const { address, signMessage } = useWallet();
  const follows = useFollowedWallets(address);
  const { profileFor } = useProfiles(follows.followedTargets);
  const [busy, setBusy] = useState<string | null>(null);
  const [armed, setArmed] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<FollowRefusal | null>(null);
  const [authorizing, setAuthorizing] = useState(false);

  useEffect(() => {
    if (!armed) return;
    const t = setTimeout(() => setArmed(null), 3000);
    return () => clearTimeout(t);
  }, [armed]);

  const hasSession = useMemo(
    () => (address ? readChatSession(address) !== null : false),
    // follows.loading flips when a sync lands, which is exactly when a fresh
    // session read is worth doing again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [address, follows.loading],
  );

  const authorize = useCallback(async () => {
    if (!address) return;
    setAuthorizing(true);
    setRefusal(null);
    try {
      await ensureWalletSession(address, signMessage as never);
      await syncFollows(address);
    } catch (err) {
      setRefusal({
        message: err instanceof Error ? err.message : "Authorization failed",
        atCap: false,
      });
    } finally {
      setAuthorizing(false);
    }
  }, [address, signMessage]);

  const onUnfollow = useCallback(
    async (target: string) => {
      if (!address) return;
      setBusy(target);
      setRefusal(null);
      try {
        await unfollowWallet(address, target);
      } catch (err) {
        setRefusal(err as FollowRefusal);
      } finally {
        setBusy((b) => (b === target ? null : b));
      }
    },
    [address],
  );

  const onUnmute = useCallback(
    async (target: string) => {
      if (!address) return;
      setBusy(target);
      setRefusal(null);
      try {
        await followWallet(address, signMessage, target);
      } catch (err) {
        setRefusal(err as FollowRefusal);
      } finally {
        setBusy((b) => (b === target ? null : b));
      }
    },
    [address, signMessage],
  );

  // Logged out: the shelf simply is not there. The pools list above works
  // without a wallet and this section must not nag.
  if (!address) return null;

  return (
    <section className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <h2 className="terminal-title text-[12px] font-semibold text-foreground">
          Followed traders
        </h2>
        <span className="num text-[11px] text-muted-foreground">
          {follows.followedTargets.length > 0
            ? `${follows.followedTargets.length} followed · ${follows.count}/${follows.cap} alert slots`
            : ""}
        </span>
      </div>

      {!follows.ready ? (
        follows.loading || authorizing ? (
          // Reading the wallet's rules — say so; an empty list here would be
          // asserting "you follow nobody" about a state we have not read.
          <div className="rounded border border-border/60 bg-card/60 px-4 py-3">
            <p className="text-[12px] text-muted-foreground">Loading your follows…</p>
          </div>
        ) : hasSession ? (
          // Session present but the read failed (or has not started) —
          // unknown, with a retry. NOT "you follow nobody".
          <div className="flex items-center justify-between gap-3 rounded border border-border/60 bg-card/60 px-4 py-3">
            <p className="text-[12px] text-muted-foreground">
              Could not load your follows just now.
            </p>
            <button
              type="button"
              onClick={() => void authorize()}
              className="num shrink-0 rounded border border-border px-3 py-1 text-[11px] font-semibold text-muted-foreground transition-colors hover:border-foreground/40 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
            >
              Retry
            </button>
          </div>
        ) : (
          // No session: the truthful answer is "unknown", so offer the key.
          <div className="flex items-center justify-between gap-3 rounded border border-border/60 bg-card/60 px-4 py-3">
            <p className="text-[12px] text-muted-foreground">
              Follows live on your wallet, not this browser — authorize to load them.
            </p>
            <button
              type="button"
              disabled={authorizing}
              onClick={() => void authorize()}
              className="num shrink-0 rounded border border-primary/40 bg-primary/[0.08] px-3 py-1 text-[11px] font-semibold text-primary transition-colors hover:border-primary hover:bg-primary/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-50"
            >
              {authorizing ? "Authorizing…" : "Authorize"}
            </button>
          </div>
        )
      ) : follows.followedTargets.length === 0 ? (
        <div className="rounded border border-border/60 bg-card/60 px-4 py-3">
          <p className="text-[12px] text-muted-foreground">
            You are not following any traders yet.{" "}
            <Link
              href="/leaderboards"
              className="text-primary underline underline-offset-2 hover:text-primary/80"
            >
              Follow one on the Top Traders board
            </Link>{" "}
            and every trade they make becomes an alert with a one-tap trade.
          </p>
        </div>
      ) : (
        <ul className="divide-y divide-border rounded border border-border bg-card">
          {follows.followedTargets.map((target) => {
            const profile = profileFor(target) ?? null;
            const rule = follows.ruleFor(target);
            const muted = rule ? !rule.enabled : false;
            const isBusy = busy === target;
            const isArmed = armed === target;
            return (
              <li key={target} className="flex items-center justify-between gap-3 px-3 py-2">
                <Link
                  href={`/explorer/address/${target}`}
                  className="flex min-w-0 items-center gap-2 text-foreground transition-colors hover:text-primary"
                  title={profile ? `${profile.displayName} · ${target}` : target}
                >
                  {profile ? (
                    <>
                      <ProfileAvatarThumb profile={profile} size={22} />
                      <span className="min-w-0">
                        <span className="block truncate text-[12px] font-semibold">
                          {profile.displayName}
                        </span>
                        <span className="num block text-[10px] text-muted-foreground">
                          {shortenAddress(target, 6)}
                        </span>
                      </span>
                    </>
                  ) : (
                    <span className="num text-[12px]">{shortenAddress(target, 8)}</span>
                  )}
                </Link>
                <span className="flex shrink-0 items-center gap-2">
                  {muted ? (
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void onUnmute(target)}
                      className="num rounded border border-warning/50 bg-warning/10 px-2 py-0.5 text-[10px] font-semibold text-warning transition-colors hover:border-warning focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-50"
                      title="Muted — fires nothing, and missed trades are NOT replayed on unmute. Click to re-enable."
                    >
                      {isBusy ? "…" : "Muted"}
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => {
                        if (!isArmed) {
                          setArmed(target);
                          return;
                        }
                        setArmed(null);
                        void onUnfollow(target);
                      }}
                      onBlur={() => setArmed((a) => (a === target ? null : a))}
                      className={`num rounded border px-2 py-0.5 text-[10px] font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-50 ${
                        isArmed
                          ? "border-destructive bg-destructive/15 text-destructive"
                          : "border-border bg-muted/40 text-muted-foreground hover:border-destructive/60 hover:text-destructive"
                      }`}
                      title={
                        isArmed
                          ? "Click again to unfollow — deletes the alert rule and its fire history"
                          : "Following — every trade fires an alert"
                      }
                    >
                      {isBusy ? "…" : isArmed ? "Unfollow?" : "Following"}
                    </button>
                  )}
                </span>
              </li>
            );
          })}
        </ul>
      )}

      {refusal ? (
        <p className="font-mono text-[10px] leading-snug text-destructive">
          {refusal.message}
          {refusal.atCap ? ` · ${follows.count}/${follows.cap} alert slots used` : ""}
        </p>
      ) : null}
    </section>
  );
}
