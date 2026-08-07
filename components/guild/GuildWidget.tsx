"use client";

import { useEffect, useState } from "react";
import { Loader2, Shield, Users } from "lucide-react";

import { CopyAckButton } from "@/components/intel/CopyAckButton";
import { ModerationPanel } from "@/components/moderation/ModerationPanel";
import { FriendsPanel } from "@/components/social/FriendsPanel";
import { WalletConnectModal } from "@/components/wallet/WalletConnectModal";
import { canPostToAnnouncementsClient } from "@/lib/chat/dev-wallet";
import { formatUsdWhole } from "@/lib/format";
import { GUILD_MIN_NEST_USD } from "@/lib/guild/constants";
import { useGuild } from "@/lib/guild/hooks/useGuild";
import type { GuildPublicSummary } from "@/lib/guild/types";
import { shortenAddress } from "@/lib/explorer/format";
import { useWallet } from "@/lib/wallet/context";

/* Aurora grammar recipes (docs/AURORA.md → Component grammar) — sentence-case
   buttons, .terminal-title micro-labels, --destructive for errors, mono
   middle-ellipsis addresses with a copy ack. All guild wiring unchanged. */
const BTN_PRIMARY =
  "rounded border border-btn/50 bg-transparent font-semibold text-btn-ink transition-colors duration-150 hover:border-primary hover:bg-primary/10 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 active:translate-y-px disabled:pointer-events-none disabled:opacity-40";
const BTN_SECONDARY =
  "rounded border border-border bg-secondary/50 text-foreground transition-colors duration-150 hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 active:translate-y-px disabled:pointer-events-none disabled:opacity-40";
const INPUT =
  "rounded border border-border bg-input text-foreground placeholder:text-muted-foreground focus:border-primary/60 focus:outline-none focus:ring-1 focus:ring-primary/30";

export function GuildWidget() {
  const { address, isConnected, isConnecting } = useWallet();
  const {
    status,
    loading,
    error,
    refresh,
    search,
    createGuild,
    inviteToGuild,
    respondToInvite,
    requestJoinGuild,
    respondToJoinRequest,
    leaveGuild,
  } = useGuild(address);

  const [walletModalOpen, setWalletModalOpen] = useState(false);
  const [guildName, setGuildName] = useState("");
  const [inviteAddress, setInviteAddress] = useState("");
  const [joinQuery, setJoinQuery] = useState("");
  const [searchResults, setSearchResults] = useState<GuildPublicSummary[]>([]);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [tab, setTab] = useState<"guild" | "friends" | "mod">("guild");
  const canModerate = canPostToAnnouncementsClient(address);

  useEffect(() => {
    if (!canModerate && tab === "mod") setTab("guild");
  }, [canModerate, tab]);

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

  if (!isConnected || !address) {
    return (
      <>
        <div className="space-y-3 px-1 py-2">
          <p className="text-[12px] text-muted-foreground">
            Connect your wallet to create or join a guild.
          </p>
          <button
            type="button"
            onClick={() => setWalletModalOpen(true)}
            disabled={isConnecting}
            className={`${BTN_PRIMARY} h-9 w-full px-4 text-[13px]`}
          >
            {isConnecting ? "Connecting…" : "Connect wallet"}
          </button>
        </div>
        <WalletConnectModal open={walletModalOpen} onClose={() => setWalletModalOpen(false)} />
      </>
    );
  }

  if (loading && !status) {
    return (
      <div className="flex items-center justify-center py-8 text-muted-foreground">
        <Loader2 className="h-5 w-5 motion-safe:animate-spin" />
      </div>
    );
  }

  const guildView = status?.guild;

  /* Control-level segmented tabs (Component grammar → TABS): bordered
     container, h-7 segments, active = bg-secondary text-foreground. */
  const segment = (active: boolean) =>
    `h-7 flex-1 rounded px-3 text-[12px] font-semibold transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
      active ? "bg-secondary text-foreground" : "text-muted-foreground hover:text-foreground"
    }`;

  return (
    <div className="space-y-4 px-1 py-2 text-xs">
      <div className="flex gap-0.5 rounded border border-border p-0.5">
        <button type="button" onClick={() => setTab("guild")} className={segment(tab === "guild")}>
          Guild
        </button>
        <button
          type="button"
          onClick={() => setTab("friends")}
          className={segment(tab === "friends")}
        >
          Friends
        </button>
        {canModerate ? (
          <button type="button" onClick={() => setTab("mod")} className={segment(tab === "mod")}>
            Mod
          </button>
        ) : null}
      </div>

      {tab === "friends" ? (
        <FriendsPanel />
      ) : tab === "mod" && canModerate ? (
        <ModerationPanel />
      ) : (
        <>
      {(error || actionError) && (
        <p className="rounded border border-destructive/40 bg-destructive/10 px-2.5 py-2 text-[11px] text-destructive">
          {actionError ?? error}
        </p>
      )}

      {guildView ? (
        <>
          <div className="heat-edge-primary rounded border border-border bg-primary/[0.06] p-3">
            <div className="flex items-start justify-between gap-2">
              <div>
                <p className="text-sm font-bold text-foreground">{guildView.guild.name}</p>
                <p className="mt-1 flex items-center gap-1 text-[11px] text-muted-foreground">
                  <Users className="h-3.5 w-3.5" />
                  <span className="num">{guildView.guild.members.length}</span> member{guildView.guild.members.length === 1 ? "" : "s"}
                </p>
              </div>
              {guildView.isFounder ? (
                <span className="inline-flex h-6 items-center rounded border border-primary/25 bg-primary/10 px-2 font-mono text-[10px] font-semibold text-primary">
                  Founder
                </span>
              ) : null}
            </div>
            <p className="mt-2 text-[10px] text-muted-foreground">
              Guild chat is available in the chat popup and My Nest widgets.
            </p>
          </div>

          <div>
            <p className="terminal-title mb-2">Members</p>
            <div className="max-h-24 space-y-1 overflow-y-auto rounded border border-border bg-card/60 p-2">
              {guildView.guild.members.map((member) => (
                <p
                  key={member}
                  className="flex items-center gap-0.5 font-mono text-[10px] text-foreground"
                  title={member}
                >
                  {shortenAddress(member, 8)}
                  {member.toLowerCase() === guildView.guild.createdBy.toLowerCase() ? " · founder" : ""}
                  <CopyAckButton value={member} label="Copy member address" />
                </p>
              ))}
            </div>
          </div>

          {guildView.isFounder ? (
            <form
              className="space-y-2"
              onSubmit={(e) => {
                e.preventDefault();
                void run(async () => {
                  await inviteToGuild(guildView.guild.id, inviteAddress);
                  setInviteAddress("");
                });
              }}
            >
              <label className="terminal-title">Invite wallet</label>
              <div className="flex gap-2">
                <input
                  value={inviteAddress}
                  onChange={(e) => setInviteAddress(e.target.value)}
                  placeholder="0x…"
                  className={`${INPUT} h-8 min-w-0 flex-1 px-2.5 font-mono text-[11px]`}
                />
                <button
                  type="submit"
                  disabled={busy || !inviteAddress.trim()}
                  className={`${BTN_PRIMARY} h-8 px-3 text-[12px]`}
                >
                  Invite
                </button>
              </div>
            </form>
          ) : null}

          {guildView.isFounder && status?.pendingJoinRequests.length ? (
            <div className="space-y-2">
              <p className="terminal-title">Join requests</p>
              {status.pendingJoinRequests.map((request) => (
                <div
                  key={request.id}
                  className="flex items-center justify-between gap-2 rounded border border-border bg-card/60 px-2.5 py-2"
                >
                  <span className="font-mono text-[10px]" title={request.fromAddress}>
                    {shortenAddress(request.fromAddress, 5)}
                  </span>
                  <div className="flex gap-1">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        void run(async () => {
                          await respondToJoinRequest(request.id, true);
                        })
                      }
                      className={`${BTN_PRIMARY} h-7 px-2 text-[10px]`}
                    >
                      Accept
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        void run(async () => {
                          await respondToJoinRequest(request.id, false);
                        })
                      }
                      className={`${BTN_SECONDARY} h-7 px-2 text-[10px]`}
                    >
                      Decline
                    </button>
                  </div>
                </div>
              ))}
            </div>
          ) : null}

          <button
            type="button"
            disabled={busy}
            onClick={() => void run(() => leaveGuild())}
            className={`${BTN_SECONDARY} h-8 w-full px-3 text-[12px] font-semibold`}
          >
            Leave guild
          </button>
        </>
      ) : (
        <>
          {status?.pendingInvites.length ? (
            <div className="space-y-2">
              <p className="terminal-title">Invites</p>
              {status.pendingInvites.map((invite) => (
                <div
                  key={invite.id}
                  className="heat-edge-primary rounded border border-border bg-primary/[0.06] px-2.5 py-2"
                >
                  <p className="text-[11px] text-foreground">
                    Invited to <span className="font-semibold">{invite.guildName}</span>
                  </p>
                  <div className="mt-2 flex gap-2">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        void run(async () => {
                          await respondToInvite(invite.id, true);
                        })
                      }
                      className={`${BTN_PRIMARY} h-7 px-2.5 text-[10px]`}
                    >
                      Accept
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        void run(async () => {
                          await respondToInvite(invite.id, false);
                        })
                      }
                      className={`${BTN_SECONDARY} h-7 px-2.5 text-[10px]`}
                    >
                      Decline
                    </button>
                  </div>
                </div>
              ))}
            </div>
          ) : null}

          {status?.eligibleToCreate ? (
            <form
              className="heat-edge-primary space-y-2 rounded border border-border bg-primary/[0.06] p-3"
              onSubmit={(e) => {
                e.preventDefault();
                void run(async () => {
                  await createGuild(guildName);
                  setGuildName("");
                });
              }}
            >
              <div className="flex items-center gap-2 text-primary">
                <Shield className="h-4 w-4" />
                <p className="text-[11px] font-semibold">Create a guild</p>
              </div>
              <p className="text-[10px] text-muted-foreground">
                You qualify with <span className="num">{formatUsdWhole(status.holdingUsd)}</span> in $NEST
                {status.devBypass ? " (dev bypass)" : ""}.
              </p>
              <input
                value={guildName}
                onChange={(e) => setGuildName(e.target.value.slice(0, 32))}
                placeholder="Guild name"
                className={`${INPUT} h-8 w-full px-2.5 text-[11px]`}
              />
              <button
                type="submit"
                disabled={busy || !guildName.trim()}
                className={`${BTN_PRIMARY} h-8 w-full px-3 text-[12px]`}
              >
                Create guild
              </button>
            </form>
          ) : (
            <p className="rounded border border-border bg-card/60 px-2.5 py-2 text-[11px] text-muted-foreground">
              Hold at least <span className="num">${GUILD_MIN_NEST_USD.toLocaleString()}</span> in $NEST to create a guild
              {status?.holdingUsd != null ? (
                <> (you have <span className="num">{formatUsdWhole(status.holdingUsd)}</span>)</>
              ) : null}.
            </p>
          )}

          <div className="space-y-2">
            <p className="terminal-title">Request to join</p>
            <div className="flex gap-2">
              <input
                value={joinQuery}
                onChange={(e) => setJoinQuery(e.target.value)}
                placeholder="Search guild name"
                className={`${INPUT} h-8 min-w-0 flex-1 px-2.5 text-[11px]`}
              />
              <button
                type="button"
                disabled={busy || !joinQuery.trim()}
                onClick={() =>
                  void (async () => {
                    setActionError(null);
                    try {
                      setSearchResults(await search(joinQuery));
                    } catch (err) {
                      setActionError(err instanceof Error ? err.message : "Search failed");
                    }
                  })()
                }
                className={`${BTN_SECONDARY} h-8 px-3 text-[12px] font-semibold`}
              >
                Search
              </button>
            </div>
            {searchResults.length ? (
              <div className="space-y-1">
                {searchResults.map((guild) => (
                  <div
                    key={guild.id}
                    className="flex items-center justify-between gap-2 rounded border border-border bg-card/60 px-2.5 py-2"
                  >
                    <div>
                      <p className="text-[11px] font-semibold text-foreground">{guild.name}</p>
                      <p className="text-[10px] text-muted-foreground">
                        <span className="num">{guild.memberCount}</span> members
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        void run(async () => {
                          await requestJoinGuild(guild.id);
                        })
                      }
                      className={`${BTN_PRIMARY} h-7 px-2 text-[10px]`}
                    >
                      Request
                    </button>
                  </div>
                ))}
              </div>
            ) : null}
            {status?.myJoinRequests.length ? (
              <div className="space-y-1 pt-1">
                {status.myJoinRequests.map((request) => (
                  <p key={request.id} className="text-[10px] text-muted-foreground">
                    Pending request to join {request.guildName}
                  </p>
                ))}
              </div>
            ) : null}
          </div>
        </>
      )}

      {busy ? (
        <div className="flex justify-center text-muted-foreground">
          <Loader2 className="h-4 w-4 motion-safe:animate-spin" />
        </div>
      ) : null}
        </>
      )}
    </div>
  );
}
