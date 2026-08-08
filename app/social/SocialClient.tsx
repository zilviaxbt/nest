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
 * Aurora Wave 5 (docs/AURORA.md → Rollout waves): page-header grammar with
 * the Intel zone breadcrumb. Social is one of the enumerated DESK-like
 * surfaces (Shape & elevation, DECISION D1) — panels stay translucent
 * bg-card/72 over the backdrop grid, so no data-surface="solid" here.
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
    <div className="page-enter space-y-4">
      {/* No page title: the app header's breadcrumb already says DESK /
          SOCIAL. This page carries no header controls, so the description
          stands on its own. */}
      <p className="text-[12px] text-muted-foreground">
        Friends, message privacy, and guilds — all in one place.
      </p>

      {!isConnected || !address ? (
        /*
         * Both features are keyed to a wallet (friends lists are private to a
         * session-authorized address; guilds check $NEST holdings), so the page
         * gates once here instead of letting each card render its own connect
         * prompt. Mirrors GuildWidget's old disconnected mount: connect button
         * plus the shared wallet modal.
         */
        <>
          <div className="flex flex-col items-center gap-3 rounded-lg border border-border bg-card/72 px-6 py-16 text-center">
            <span className="flex h-9 w-9 items-center justify-center rounded bg-primary/10 text-primary">
              <Users className="h-5 w-5" />
            </span>
            <h2 className="text-[16px] font-semibold text-foreground">Connect your wallet</h2>
            <p className="mx-auto max-w-xs text-[12px] leading-relaxed text-muted-foreground">
              Your friends list, DM privacy, and guild are tied to your wallet.
              Connect to manage them.
            </p>
            <button
              type="button"
              onClick={() => setWalletModalOpen(true)}
              disabled={isConnecting}
              className="mt-1 h-9 rounded border border-btn/50 bg-transparent px-4 text-[13px] font-semibold text-btn-ink transition-colors duration-150 hover:border-primary hover:bg-primary/10 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-2 focus-visible:ring-offset-background active:translate-y-px disabled:pointer-events-none disabled:opacity-40"
            >
              {isConnecting ? "Connecting…" : "Connect wallet"}
            </button>
          </div>
          <WalletConnectModal open={walletModalOpen} onClose={() => setWalletModalOpen(false)} />
        </>
      ) : (
        /* Two-column panel layout: mono micro-label above a translucent Desk
           panel. items-start keeps the shorter card from stretching. */
        <div className="grid items-start gap-4 lg:grid-cols-2">
          {/* Verified explorer identity: claim once, edit anytime. Full width —
              it is the page's headline feature and the picker wants room. */}
          <section className="lg:col-span-2">
            <h2 className="terminal-title mb-2">My profile</h2>
            <div className="rounded-lg border border-border bg-card/72 p-4">
              <ProfileEditor />
            </div>
          </section>

          <section>
            <h2 className="terminal-title mb-2">Friends</h2>
            <div className="rounded-lg border border-border bg-card/72 p-4">
              <FriendsPanel />
            </div>
          </section>

          <section>
            <h2 className="terminal-title mb-2">Guild</h2>
            <div className="rounded-lg border border-border bg-card/72 p-4">
              <GuildWidget />
            </div>
          </section>
        </div>
      )}

      {/* Public discovery — deliberately OUTSIDE the wallet gate: the
          community exists whether or not this visitor has connected. */}
      <section>
        <h2 className="terminal-title mb-2">Community</h2>
        <div className="rounded-lg border border-border bg-card/72 p-4">
          <ProfileDirectory initialItems={directoryItems} initialTotal={directoryTotal} />
        </div>
      </section>
    </div>
  );
}
