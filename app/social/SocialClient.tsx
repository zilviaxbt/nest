"use client";

import { useState } from "react";
import { Users } from "lucide-react";

import { FriendsPanel } from "@/components/social/FriendsPanel";
import { GuildWidget } from "@/components/guild/GuildWidget";
import { ProfileDirectory } from "@/components/social/ProfileDirectory";
import { ProfileEditor } from "@/components/social/ProfileEditor";
import { WalletConnectModal } from "@/components/wallet/WalletConnectModal";
import type { PublicProfile } from "@/lib/profile/types";
import { useWallet } from "@/lib/wallet/context";

/**
 * /social — the home for friends and guild management, moved out of the
 * My Nest dashboard and the Nestfolio (wallet) page so both features have a
 * dedicated surface instead of living inside a small dashboard widget.
 *
 * Composition, not rewrite: FriendsPanel and GuildWidget are the exact
 * components that used to render inside those pages — all /api/friends/* and
 * guild wiring is unchanged. GuildWidget still carries its internal
 * Friends/Mod tabs (it is not owned by this page), so the standalone Friends
 * column here overlaps with its Friends tab; the guild card is the primary
 * guild surface.
 */
export function SocialClient({
  directoryItems,
  directoryTotal,
}: {
  /** First Community page, server-rendered by app/social/page.tsx. */
  directoryItems: PublicProfile[];
  directoryTotal: number;
}) {
  const { address, isConnected, isConnecting } = useWallet();
  const [walletModalOpen, setWalletModalOpen] = useState(false);

  return (
    <div className="space-y-5">
      {/* Page header — same icon-tile idiom as the Watchlist page. */}
      <div className="flex items-center gap-3">
        <div className="flex h-10 w-10 items-center justify-center rounded-[14px] border border-primary/25 bg-primary/10">
          <Users className="h-5 w-5 text-primary" />
        </div>
        <div className="min-w-0 flex-1">
          <h1 className="text-lg font-bold text-foreground">Social</h1>
          <p className="text-[11px] text-muted-foreground">
            Friends, message privacy, and guilds — all in one place.
          </p>
        </div>
      </div>

      {!isConnected || !address ? (
        /*
         * Both features are keyed to a wallet (friends lists are private to a
         * session-authorized address; guilds check $NEST holdings), so the page
         * gates once here instead of letting each card render its own connect
         * prompt. Mirrors GuildWidget's old disconnected mount: connect button
         * plus the shared wallet modal.
         */
        <>
          <div className="rounded-[28px] border border-border/40 bg-muted/20 px-6 py-16 text-center">
            <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-full bg-muted/30">
              <Users className="h-7 w-7 text-muted-foreground/40" />
            </div>
            <h2 className="text-sm font-bold text-foreground">Connect your wallet</h2>
            <p className="mx-auto mt-1.5 max-w-xs text-xs leading-relaxed text-muted-foreground">
              Your friends list, DM privacy, and guild are tied to your wallet.
              Connect to manage them.
            </p>
            <button
              type="button"
              onClick={() => setWalletModalOpen(true)}
              disabled={isConnecting}
              className="mt-5 rounded-2xl bg-primary px-5 py-2.5 text-xs font-semibold text-primary-foreground disabled:opacity-50"
            >
              {isConnecting ? "Connecting…" : "Connect wallet"}
            </button>
          </div>
          <WalletConnectModal open={walletModalOpen} onClose={() => setWalletModalOpen(false)} />
        </>
      ) : (
        /* Two-column card layout in the Nestfolio section idiom (label above a
           bg-card/50 card). items-start keeps the shorter card from stretching. */
        <div className="grid items-start gap-4 lg:grid-cols-2">
          {/* Verified explorer identity: claim once, edit anytime. Full width —
              it is the page's headline feature and the picker wants room. */}
          <section className="lg:col-span-2">
            <h2 className="mb-3 text-[10px] font-semibold uppercase tracking-widest text-muted-foreground/60">
              My profile
            </h2>
            <div className="rounded-2xl border border-border bg-card/50 p-4">
              <ProfileEditor />
            </div>
          </section>

          <section>
            <h2 className="mb-3 text-[10px] font-semibold uppercase tracking-widest text-muted-foreground/60">
              Friends
            </h2>
            <div className="rounded-2xl border border-border bg-card/50 p-4">
              <FriendsPanel />
            </div>
          </section>

          <section>
            <h2 className="mb-3 text-[10px] font-semibold uppercase tracking-widest text-muted-foreground/60">
              Guild
            </h2>
            <div className="rounded-2xl border border-border bg-card/50 p-4">
              <GuildWidget />
            </div>
          </section>
        </div>
      )}

      {/* Public discovery — deliberately OUTSIDE the wallet gate: the
          community exists whether or not this visitor has connected. */}
      <section>
        <h2 className="mb-3 text-[10px] font-semibold uppercase tracking-widest text-muted-foreground/60">
          Community
        </h2>
        <div className="rounded-2xl border border-border bg-card/50 p-4">
          <ProfileDirectory initialItems={directoryItems} initialTotal={directoryTotal} />
        </div>
      </section>
    </div>
  );
}
