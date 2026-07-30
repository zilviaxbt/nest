"use client";

import { useEffect, useState } from "react";
import { Loader2, Shield, Users } from "lucide-react";

import { ModerationPanel } from "@/components/moderation/ModerationPanel";
import { FriendsPanel } from "@/components/social/FriendsPanel";
import { WalletConnectModal } from "@/components/wallet/WalletConnectModal";
import { canPostToAnnouncementsClient } from "@/lib/chat/dev-wallet";
import { GUILD_MIN_NEST_USD } from "@/lib/guild/constants";
import { useGuild } from "@/lib/guild/hooks/useGuild";
import type { GuildPublicSummary } from "@/lib/guild/types";
import { shortenAddress } from "@/lib/explorer/format";
import { useWallet } from "@/lib/wallet/context";

function formatUsd(value: number | null): string {
  if (value == null) return "—";
  return `$${value.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
}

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
            className="w-full rounded-2xl bg-primary px-4 py-2.5 text-xs font-semibold text-primary-foreground disabled:opacity-50"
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
        <Loader2 className="h-5 w-5 animate-spin" />
      </div>
    );
  }

  const guildView = status?.guild;

  return (
    <div className="space-y-4 px-1 py-2 text-xs">
      <div className="flex gap-1 rounded-2xl border border-border bg-muted/20 p-1">
        <button
          type="button"
          onClick={() => setTab("guild")}
          className={`flex-1 rounded-xl px-2 py-1.5 text-[11px] font-semibold transition-colors ${
            tab === "guild" ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground"
          }`}
        >
          Guild
        </button>
        <button
          type="button"
          onClick={() => setTab("friends")}
          className={`flex-1 rounded-xl px-2 py-1.5 text-[11px] font-semibold transition-colors ${
            tab === "friends" ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground"
          }`}
        >
          Friends
        </button>
        {canModerate ? (
          <button
            type="button"
            onClick={() => setTab("mod")}
            className={`flex-1 rounded-xl px-2 py-1.5 text-[11px] font-semibold transition-colors ${
              tab === "mod" ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground"
            }`}
          >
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
        <p className="rounded-lg border border-red-500/30 bg-red-500/10 px-2.5 py-2 text-[11px] text-red-300">
          {actionError ?? error}
        </p>
      )}

      {guildView ? (
        <>
          <div className="rounded-xl border border-primary/20 bg-primary/5 p-3">
            <div className="flex items-start justify-between gap-2">
              <div>
                <p className="text-sm font-bold text-foreground">{guildView.guild.name}</p>
                <p className="mt-1 flex items-center gap-1 text-[11px] text-muted-foreground">
                  <Users className="h-3.5 w-3.5" />
                  {guildView.guild.members.length} member{guildView.guild.members.length === 1 ? "" : "s"}
                </p>
              </div>
              {guildView.isFounder ? (
                <span className="rounded-md border border-primary/30 bg-primary/10 px-2 py-0.5 text-[10px] font-semibold text-primary">
                  Founder
                </span>
              ) : null}
            </div>
            <p className="mt-2 text-[10px] text-muted-foreground">
              Guild chat is available in the chat popup and My Nest widgets.
            </p>
          </div>

          <div>
            <p className="mb-2 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/70">
              Members
            </p>
            <div className="max-h-24 space-y-1 overflow-y-auto rounded-lg border border-border bg-muted/20 p-2">
              {guildView.guild.members.map((member) => (
                <p key={member} className="font-mono text-[10px] text-foreground" title={member}>
                  {member}
                  {member.toLowerCase() === guildView.guild.createdBy.toLowerCase() ? " · founder" : ""}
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
                  await inviteToGuild(address, guildView.guild.id, inviteAddress);
                  setInviteAddress("");
                });
              }}
            >
              <label className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/70">
                Invite wallet
              </label>
              <div className="flex gap-2">
                <input
                  value={inviteAddress}
                  onChange={(e) => setInviteAddress(e.target.value)}
                  placeholder="0x…"
                  className="min-w-0 flex-1 rounded-lg border border-border bg-background px-2.5 py-2 font-mono text-[11px]"
                />
                <button
                  type="submit"
                  disabled={busy || !inviteAddress.trim()}
                  className="rounded-lg bg-primary px-3 py-2 text-[11px] font-semibold text-primary-foreground disabled:opacity-50"
                >
                  Invite
                </button>
              </div>
            </form>
          ) : null}

          {guildView.isFounder && status?.pendingJoinRequests.length ? (
            <div className="space-y-2">
              <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/70">
                Join requests
              </p>
              {status.pendingJoinRequests.map((request) => (
                <div
                  key={request.id}
                  className="flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/20 px-2.5 py-2"
                >
                  <span className="font-mono text-[10px]">{shortenAddress(request.fromAddress, 5)}</span>
                  <div className="flex gap-1">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        void run(async () => {
                          await respondToJoinRequest(address, request.id, true);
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
                          await respondToJoinRequest(address, request.id, false);
                        })
                      }
                      className="rounded-md border border-border px-2 py-1 text-[10px]"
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
            onClick={() => void run(async () => leaveGuild(address))}
            className="w-full rounded-lg border border-border px-3 py-2 text-[11px] font-semibold text-foreground hover:bg-muted/40 disabled:opacity-50"
          >
            Leave guild
          </button>
        </>
      ) : (
        <>
          {status?.pendingInvites.length ? (
            <div className="space-y-2">
              <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/70">
                Invites
              </p>
              {status.pendingInvites.map((invite) => (
                <div
                  key={invite.id}
                  className="rounded-lg border border-primary/20 bg-primary/5 px-2.5 py-2"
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
                          await respondToInvite(address, invite.id, true);
                        })
                      }
                      className="rounded-md bg-primary px-2.5 py-1 text-[10px] font-semibold text-primary-foreground"
                    >
                      Accept
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        void run(async () => {
                          await respondToInvite(address, invite.id, false);
                        })
                      }
                      className="rounded-md border border-border px-2.5 py-1 text-[10px]"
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
              className="space-y-2 rounded-xl border border-violet-500/20 bg-violet-500/5 p-3"
              onSubmit={(e) => {
                e.preventDefault();
                void run(async () => {
                  await createGuild(address, guildName);
                  setGuildName("");
                });
              }}
            >
              <div className="flex items-center gap-2 text-violet-300">
                <Shield className="h-4 w-4" />
                <p className="text-[11px] font-semibold">Create a guild</p>
              </div>
              <p className="text-[10px] text-muted-foreground">
                You qualify with {formatUsd(status.holdingUsd)} in $NEST
                {status.devBypass ? " (dev bypass)" : ""}.
              </p>
              <input
                value={guildName}
                onChange={(e) => setGuildName(e.target.value.slice(0, 32))}
                placeholder="Guild name"
                className="w-full rounded-lg border border-border bg-background px-2.5 py-2 text-[11px]"
              />
              <button
                type="submit"
                disabled={busy || !guildName.trim()}
                className="w-full rounded-lg bg-primary px-3 py-2 text-[11px] font-semibold text-primary-foreground disabled:opacity-50"
              >
                Create guild
              </button>
            </form>
          ) : (
            <p className="rounded-lg border border-border bg-muted/20 px-2.5 py-2 text-[11px] text-muted-foreground">
              Hold at least ${GUILD_MIN_NEST_USD.toLocaleString()} in $NEST to create a guild
              {status?.holdingUsd != null ? ` (you have ${formatUsd(status.holdingUsd)})` : ""}.
            </p>
          )}

          <div className="space-y-2">
            <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/70">
              Request to join
            </p>
            <div className="flex gap-2">
              <input
                value={joinQuery}
                onChange={(e) => setJoinQuery(e.target.value)}
                placeholder="Search guild name"
                className="min-w-0 flex-1 rounded-lg border border-border bg-background px-2.5 py-2 text-[11px]"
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
                className="rounded-lg border border-border px-3 py-2 text-[11px] font-semibold"
              >
                Search
              </button>
            </div>
            {searchResults.length ? (
              <div className="space-y-1">
                {searchResults.map((guild) => (
                  <div
                    key={guild.id}
                    className="flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/20 px-2.5 py-2"
                  >
                    <div>
                      <p className="text-[11px] font-semibold text-foreground">{guild.name}</p>
                      <p className="text-[10px] text-muted-foreground">{guild.memberCount} members</p>
                    </div>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        void run(async () => {
                          await requestJoinGuild(address, guild.id);
                        })
                      }
                      className="rounded-md bg-primary px-2 py-1 text-[10px] font-semibold text-primary-foreground"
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
          <Loader2 className="h-4 w-4 animate-spin" />
        </div>
      ) : null}
        </>
      )}
    </div>
  );
}
