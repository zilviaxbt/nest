"use client";

import { useState } from "react";
import { Users } from "lucide-react";

import { ModerationPanel } from "@/components/moderation/ModerationPanel";
import { FriendsPanel } from "@/components/social/FriendsPanel";
import { ProfileDirectory } from "@/components/social/ProfileDirectory";
import { ProfileEditor } from "@/components/social/ProfileEditor";
import { btnPrimaryOutline } from "@/components/ui/button-recipes";
import { WalletConnectModal } from "@/components/wallet/WalletConnectModal";
import { canPostToAnnouncementsClient } from "@/lib/chat/dev-wallet";
import type { PublicProfile } from "@/lib/profile/types";
import { useWallet } from "@/lib/wallet/context";

/**
 * /social — the home for friends, moved out of the My Nest dashboard and the
 * Nestfolio (wallet) page so it has a dedicated surface instead of living
 * inside a small dashboard widget.
 *
 * Aurora Wave 5 (docs/AURORA.md → Rollout waves): page-header grammar with
 * the Intel zone breadcrumb. Social is one of the enumerated DESK-like
 * surfaces (Shape & elevation, DECISION D1) — panels stay translucent
 * bg-card/72 over the backdrop grid, so no data-surface="solid" here.
 *
 * Composition, not rewrite: FriendsPanel is the exact component that used to
 * render inside those pages — all /api/friends/* wiring is unchanged.
 *
 * Guilds were removed (owner ruling 2026-10-06). The guild card's Mod tab
 * was the only way into ModerationPanel, so the mute/ban tools now take that
 * card's slot. They are shown to the same wallets as before and stay behind
 * a click every time the card appears, because the panel asks for a wallet
 * signature as soon as it mounts when no session is stored. ModerationCard,
 * below, owns that click.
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
  // Same gate as the old guild card's Mod tab.
  const canModerate = canPostToAnnouncementsClient(address);

  return (
    <div className="page-enter space-y-4">
      {/* No page title: the app header's breadcrumb already says DESK /
          SOCIAL. This page carries no header controls, so the description
          stands on its own. */}
      <p className="text-[12px] text-muted-foreground">
        Friends and message privacy — all in one place.
      </p>

      {!isConnected || !address ? (
        /*
         * Everything below is keyed to a wallet (friends lists are private to
         * a session-authorized address, and a profile is claimed by one), so
         * the page gates once here instead of letting each card render its own
         * connect prompt: connect button plus the shared wallet modal.
         */
        <>
          <div className="flex flex-col items-center gap-3 rounded-lg border border-border bg-card/72 px-6 py-16 text-center">
            <span className="flex h-9 w-9 items-center justify-center rounded bg-primary/10 text-primary">
              <Users className="h-5 w-5" />
            </span>
            <h2 className="text-[16px] font-semibold text-foreground">Connect your wallet</h2>
            <p className="mx-auto max-w-xs text-[12px] leading-relaxed text-muted-foreground">
              Your friends list and DM privacy are tied to your wallet.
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

          {/* Mounted only while this wallet may moderate, and keyed by it, so
              the card starts closed every time it appears. */}
          {canModerate ? <ModerationCard key={address} /> : null}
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

/**
 * ModerationPanel behind an "Open moderation tools" click. The open flag lives
 * here rather than in SocialClient, which stays mounted while the wallet
 * changes under it (on /social and in the My Nest Social widget alike). This
 * card unmounts whenever it hides: on a switch to a wallet that cannot
 * moderate, and on a disconnect, which swaps the grid for the connect gate.
 * SocialClient also keys it by address, which covers a direct switch between
 * two moderators should more than one wallet ever pass the gate. So the flag
 * resets every time the card hides, and returning to the dev wallet never
 * mounts the panel, or its signature prompt, unasked.
 */
function ModerationCard() {
  const [open, setOpen] = useState(false);

  return (
    <section>
      <h2 className="terminal-title mb-2">Moderation</h2>
      <div className="rounded-lg border border-border bg-card/72 p-4">
        {open ? (
          <ModerationPanel />
        ) : (
          <button
            type="button"
            onClick={() => setOpen(true)}
            className={`${btnPrimaryOutline} h-9 w-full px-4 text-[13px]`}
          >
            Open moderation tools
          </button>
        )}
      </div>
    </section>
  );
}
