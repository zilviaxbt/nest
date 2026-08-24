"use client";

/**
 * The People shelf — the roster above the alerts machinery (owner-approved
 * proposal, docs/proposals/alerts-centre-follows-grouping.md; ruling logged in
 * docs/AURORA.md). One row per person this wallet watches:
 *
 *   - followed traders (the repeating WALLET_TRADE rule IS the follow state,
 *     read from the same singleton every other surface uses), and
 *   - friends — who are NOT subscriptions: a friend without a rule reads
 *     "No alerts for this friend" with a Follow action, because a merged list
 *     must not imply alerts that do not exist.
 *
 * One person who is both gets one row, labelled both. Mute is a HOLE, not a
 * pause (the evaluator is forward-only; nothing is replayed on unmute) and
 * the copy says so. "+ alert" opens the existing CreateAlertDialog prefilled
 * — "set different ones" lands on the already-reviewed form, not a new editor.
 */

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";

import { CreateAlertDialog } from "@/components/alerts/CreateAlertDialog";
import { ProfileAvatarThumb } from "@/components/social/ProfileIdentity";
import { shortenAddress } from "@/lib/explorer/format";
import {
  followWallet,
  muteWallet,
  unfollowWallet,
  useFollowedWallets,
  type FollowRefusal,
} from "@/lib/follows/useFollowedWallets";
import { useProfiles } from "@/lib/profile/use-profiles";
import { fetchFriendsStatus } from "@/lib/social/client";
import type { FriendSummary } from "@/lib/social/types";
import { useWallet } from "@/lib/wallet/context";

interface PersonRow {
  address: string; // lowercased
  isFriend: boolean;
  followState: "followed" | "muted" | "none";
}

export function PeopleShelf({ sessionToken }: { sessionToken: string | null }) {
  const { address, signMessage } = useWallet();
  const follows = useFollowedWallets(address);
  const [friends, setFriends] = useState<FriendSummary[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [armed, setArmed] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<FollowRefusal | null>(null);
  const [alertFor, setAlertFor] = useState<string | null>(null);

  useEffect(() => {
    if (!armed) return;
    const t = setTimeout(() => setArmed(null), 3000);
    return () => clearTimeout(t);
  }, [armed]);

  // Friends load once per session token; a failure leaves null (section
  // simply omits friends rather than claiming the user has none).
  useEffect(() => {
    if (!sessionToken) {
      setFriends(null);
      return;
    }
    let cancelled = false;
    fetchFriendsStatus(sessionToken)
      .then((res) => {
        if (!cancelled) setFriends(res.friends);
      })
      .catch(() => {
        if (!cancelled) setFriends(null);
      });
    return () => {
      cancelled = true;
    };
  }, [sessionToken]);

  const rows = useMemo<PersonRow[]>(() => {
    const map = new Map<string, PersonRow>();
    for (const target of follows.followedTargets) {
      const state = follows.stateFor(target);
      map.set(target, {
        address: target,
        isFriend: false,
        followState: state === "muted" ? "muted" : "followed",
      });
    }
    for (const f of friends ?? []) {
      const key = f.address.toLowerCase(); // rule targets are lowercased; friends checksummed
      const held = map.get(key);
      if (held) held.isFriend = true;
      else map.set(key, { address: key, isFriend: true, followState: "none" });
    }
    // Followed first (they fire things), then friends-only; stable by address.
    return [...map.values()].sort((a, b) => {
      const rank = (r: PersonRow) => (r.followState === "none" ? 1 : 0);
      return rank(a) - rank(b) || a.address.localeCompare(b.address);
    });
  }, [follows, friends]);

  const { profileFor } = useProfiles(rows.map((r) => r.address));

  const run = useCallback(
    async (target: string, op: () => Promise<unknown>) => {
      setBusy(target);
      setRefusal(null);
      try {
        await op();
      } catch (err) {
        setRefusal(err as FollowRefusal);
      } finally {
        setBusy((b) => (b === target ? null : b));
      }
    },
    [],
  );

  // Logged out, or nothing to show and friends unknown: no shelf, no nagging.
  if (!address) return null;
  if (rows.length === 0) return null;

  return (
    <section className="space-y-2">
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="terminal-title text-[12px] font-semibold text-foreground">People</h2>
        <span className="num text-[11px] text-muted-foreground">
          {follows.count}/{follows.cap} alert slots
        </span>
      </div>
      <ul className="divide-y divide-border rounded border border-border bg-card">
        {rows.map((row) => {
          const profile = profileFor(row.address) ?? null;
          const isBusy = busy === row.address;
          const isArmed = armed === row.address;
          return (
            <li key={row.address} className="flex items-center justify-between gap-3 px-3 py-2">
              <span className="flex min-w-0 items-center gap-2">
                <Link
                  href={`/trader/${row.address}`}
                  className="flex min-w-0 items-center gap-2 text-foreground transition-colors hover:text-primary"
                  title={row.address}
                >
                  {profile ? (
                    <>
                      <ProfileAvatarThumb profile={profile} size={22} />
                      <span className="min-w-0">
                        <span className="block truncate text-[12px] font-semibold">
                          {profile.displayName}
                        </span>
                        <span className="num block text-[10px] text-muted-foreground">
                          {shortenAddress(row.address, 6)}
                        </span>
                      </span>
                    </>
                  ) : (
                    <span className="num text-[12px]">{shortenAddress(row.address, 8)}</span>
                  )}
                </Link>
                <span className="flex shrink-0 items-center gap-1">
                  {row.isFriend ? (
                    <span className="num rounded border border-border bg-muted/40 px-1 py-px text-[9px] uppercase tracking-[0.06em] text-muted-foreground">
                      friend
                    </span>
                  ) : null}
                </span>
              </span>

              <span className="flex shrink-0 items-center gap-1.5">
                <span className="mr-1 hidden text-[10px] text-muted-foreground sm:inline">
                  {row.followState === "followed"
                    ? "every trade fires"
                    : row.followState === "muted"
                      ? "muted · missed trades are not replayed"
                      : "no alerts for this friend"}
                </span>

                {row.followState === "followed" ? (
                  <>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void run(row.address, () => muteWallet(address, row.address))}
                      className="num rounded border border-border px-2 py-0.5 text-[10px] text-muted-foreground transition-colors hover:border-warning/60 hover:text-warning focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-50"
                      title="Mute — the rule keeps its slot but fires nothing; trades missed while muted are NOT replayed"
                    >
                      Mute
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => {
                        if (!isArmed) {
                          setArmed(row.address);
                          return;
                        }
                        setArmed(null);
                        void run(row.address, () => unfollowWallet(address, row.address));
                      }}
                      onBlur={() => setArmed((a) => (a === row.address ? null : a))}
                      className={`num rounded border px-2 py-0.5 text-[10px] font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-50 ${
                        isArmed
                          ? "border-destructive bg-destructive/15 text-destructive"
                          : "border-border bg-muted/40 text-muted-foreground hover:border-destructive/60 hover:text-destructive"
                      }`}
                      title={
                        isArmed
                          ? "Click again — deletes the rule and its fire history"
                          : "Unfollow"
                      }
                    >
                      {isBusy ? "…" : isArmed ? "Unfollow?" : "Unfollow"}
                    </button>
                  </>
                ) : row.followState === "muted" ? (
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() =>
                      void run(row.address, () => followWallet(address, signMessage, row.address))
                    }
                    className="num rounded border border-warning/50 bg-warning/10 px-2 py-0.5 text-[10px] font-semibold text-warning transition-colors hover:border-warning focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-50"
                    title="Un-mute — re-enables the rule from now on"
                  >
                    {isBusy ? "…" : "Unmute"}
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() =>
                      void run(row.address, () => followWallet(address, signMessage, row.address))
                    }
                    className="num rounded border border-primary/40 bg-primary/[0.08] px-2 py-0.5 text-[10px] font-semibold text-primary transition-colors hover:border-primary hover:bg-primary/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-50"
                    title="Follow — every trade fires an alert"
                  >
                    {isBusy ? "…" : "Follow"}
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => setAlertFor(row.address)}
                  className="num rounded border border-border px-2 py-0.5 text-[10px] text-muted-foreground transition-colors hover:border-foreground/40 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                  title="Set a different alert for this wallet"
                >
                  + alert
                </button>
              </span>
            </li>
          );
        })}
      </ul>

      {refusal ? (
        <p className="font-mono text-[10px] leading-snug text-destructive">
          {refusal.message}
          {refusal.atCap ? ` · ${follows.count}/${follows.cap} alert slots used` : ""}
        </p>
      ) : null}

      {/* "Set different ones" lands on the reviewed dialog, wallet prefilled. */}
      <CreateAlertDialog
        open={alertFor !== null}
        onClose={() => setAlertFor(null)}
        poolName={null}
        initialKind="wallet-trade"
        initialWallet={alertFor ?? undefined}
      />
    </section>
  );
}
