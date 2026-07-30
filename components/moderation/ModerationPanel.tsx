"use client";

import { useCallback, useEffect, useState } from "react";
import { Loader2, MessagesSquare, ShieldAlert } from "lucide-react";

import { TokenChatPanel } from "@/components/chat/TokenChatPanel";
import { buildChatSessionSignMessage } from "@/lib/chat/sign-message";
import {
  clearChatSession,
  readChatSession,
  writeChatSession,
} from "@/lib/chat/session-client";
import { guildChatRoomId } from "@/lib/guild/chat";
import type { GuildPublicSummary } from "@/lib/guild/types";
import type { ChatRestriction, RestrictionKind } from "@/lib/moderation/types";
import { shortenAddress } from "@/lib/explorer/format";
import { useWallet } from "@/lib/wallet/context";

async function ensureSession(
  address: string,
  signMessage: (message: string) => Promise<string | null>,
): Promise<string> {
  const existing = readChatSession(address);
  if (existing) return existing.token;

  const nonceRes = await fetch("/api/chat/nonce", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ address }),
  });
  const nonceData = (await nonceRes.json()) as { nonce?: string; error?: string };
  if (!nonceRes.ok || !nonceData.nonce) {
    throw new Error(nonceData.error ?? "Failed to authorize");
  }

  const signature = await signMessage(
    buildChatSessionSignMessage({ address, nonce: nonceData.nonce }),
  );
  if (!signature) throw new Error("Wallet signature required");

  const sessionRes = await fetch("/api/chat/session", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ address, nonce: nonceData.nonce, signature }),
  });
  const sessionData = (await sessionRes.json()) as {
    sessionToken?: string;
    expiresAt?: number;
    error?: string;
  };
  if (!sessionRes.ok || !sessionData.sessionToken || !sessionData.expiresAt) {
    throw new Error(sessionData.error ?? "Failed to authorize");
  }

  writeChatSession({
    token: sessionData.sessionToken,
    address,
    expiresAt: sessionData.expiresAt,
  });
  return sessionData.sessionToken;
}

export function ModerationPanel() {
  const { address, signMessage } = useWallet();
  const [target, setTarget] = useState("");
  const [reason, setReason] = useState("");
  const [restrictions, setRestrictions] = useState<ChatRestriction[]>([]);
  const [guilds, setGuilds] = useState<GuildPublicSummary[]>([]);
  const [guildQuery, setGuildQuery] = useState("");
  const [selectedGuild, setSelectedGuild] = useState<GuildPublicSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [guildsLoading, setGuildsLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadRestrictions = useCallback(async () => {
    if (!address) return;
    setLoading(true);
    setError(null);
    try {
      const sessionToken = await ensureSession(address, signMessage);
      const params = new URLSearchParams({
        moderatorAddress: address,
        sessionToken,
      });
      const res = await fetch(`/api/moderation/restrictions?${params}`);
      const data = (await res.json()) as { restrictions?: ChatRestriction[]; error?: string };
      if (res.status === 401 || res.status === 403) {
        clearChatSession(address);
        throw new Error(data.error ?? "Not authorized");
      }
      if (!res.ok) throw new Error(data.error ?? "Failed to load restrictions");
      setRestrictions(Array.isArray(data.restrictions) ? data.restrictions : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load");
    } finally {
      setLoading(false);
    }
  }, [address, signMessage]);

  const loadGuilds = useCallback(
    async (q?: string) => {
      if (!address) return;
      setGuildsLoading(true);
      setError(null);
      try {
        const sessionToken = await ensureSession(address, signMessage);
        const params = new URLSearchParams({
          moderatorAddress: address,
          sessionToken,
          limit: "200",
        });
        if (q?.trim()) params.set("q", q.trim());
        const res = await fetch(`/api/moderation/guilds?${params}`);
        const data = (await res.json()) as { guilds?: GuildPublicSummary[]; error?: string };
        if (res.status === 401 || res.status === 403) {
          clearChatSession(address);
          throw new Error(data.error ?? "Not authorized");
        }
        if (!res.ok) throw new Error(data.error ?? "Failed to load guilds");
        setGuilds(Array.isArray(data.guilds) ? data.guilds : []);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to load guilds");
      } finally {
        setGuildsLoading(false);
      }
    },
    [address, signMessage],
  );

  useEffect(() => {
    void loadRestrictions();
    void loadGuilds();
  }, [loadRestrictions, loadGuilds]);

  const apply = async (kind: RestrictionKind) => {
    if (!address || !target.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const sessionToken = await ensureSession(address, signMessage);
      const res = await fetch("/api/moderation/restrictions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          moderatorAddress: address,
          sessionToken,
          targetAddress: target.trim(),
          kind,
          reason: reason.trim() || null,
        }),
      });
      const data = (await res.json()) as { error?: string };
      if (!res.ok) throw new Error(data.error ?? `Failed to ${kind}`);
      setTarget("");
      setReason("");
      await loadRestrictions();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Action failed");
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (targetAddress: string) => {
    if (!address) return;
    setBusy(true);
    setError(null);
    try {
      const sessionToken = await ensureSession(address, signMessage);
      const res = await fetch("/api/moderation/restrictions", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          moderatorAddress: address,
          sessionToken,
          targetAddress,
        }),
      });
      const data = (await res.json()) as { error?: string };
      if (!res.ok) throw new Error(data.error ?? "Failed to revoke");
      await loadRestrictions();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Revoke failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-amber-500/25 bg-amber-500/5 p-3">
        <div className="flex items-center gap-2 text-amber-200">
          <ShieldAlert className="h-4 w-4" />
          <p className="text-[11px] font-semibold">Chat &amp; platform moderation</p>
        </div>
        <p className="mt-1.5 text-[10px] text-muted-foreground">
          <span className="font-semibold text-foreground/80">Mute</span> blocks posting in chat
          (they can still read).{" "}
          <span className="font-semibold text-foreground/80">Ban</span> blocks the wallet from
          connecting or using Nest at all. You can also open any guild chat below without joining.
        </p>
      </div>

      {error ? (
        <p className="rounded-lg border border-red-500/30 bg-red-500/10 px-2.5 py-2 text-[11px] text-red-300">
          {error}
        </p>
      ) : null}

      <form
        className="space-y-2"
        onSubmit={(e) => {
          e.preventDefault();
          void apply("mute");
        }}
      >
        <label className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/70">
          Wallet address
        </label>
        <input
          value={target}
          onChange={(e) => setTarget(e.target.value)}
          placeholder="0x…"
          className="w-full rounded-lg border border-border bg-background px-2.5 py-2 font-mono text-[11px]"
        />
        <input
          value={reason}
          onChange={(e) => setReason(e.target.value.slice(0, 200))}
          placeholder="Reason (optional)"
          className="w-full rounded-lg border border-border bg-background px-2.5 py-2 text-[11px]"
        />
        <div className="flex gap-2">
          <button
            type="button"
            disabled={busy || !target.trim()}
            onClick={() => void apply("mute")}
            className="flex-1 rounded-lg border border-border px-3 py-2 text-[11px] font-semibold disabled:opacity-50"
          >
            Mute
          </button>
          <button
            type="button"
            disabled={busy || !target.trim()}
            onClick={() => void apply("ban")}
            className="flex-1 rounded-lg bg-red-600/90 px-3 py-2 text-[11px] font-semibold text-white disabled:opacity-50"
          >
            Ban
          </button>
        </div>
      </form>

      <div>
        <p className="mb-2 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/70">
          Active restrictions
        </p>
        {loading ? (
          <div className="flex justify-center py-4 text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
          </div>
        ) : restrictions.length === 0 ? (
          <p className="rounded-lg border border-border bg-muted/20 px-2.5 py-2 text-[11px] text-muted-foreground">
            No muted or banned wallets.
          </p>
        ) : (
          <div className="max-h-40 space-y-1 overflow-y-auto">
            {restrictions.map((r) => (
              <div
                key={`${r.address}-${r.kind}`}
                className="flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/20 px-2.5 py-2"
              >
                <div className="min-w-0">
                  <p className="font-mono text-[10px] text-foreground" title={r.address}>
                    {shortenAddress(r.address, 6)}
                  </p>
                  <p className="text-[10px] text-muted-foreground">
                    <span className={r.kind === "ban" ? "text-red-300 uppercase" : "uppercase"}>
                      {r.kind}
                    </span>
                    {r.reason ? ` · ${r.reason}` : ""}
                  </p>
                </div>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void revoke(r.address)}
                  className="shrink-0 rounded-md border border-border px-2 py-1 text-[10px] font-semibold hover:bg-muted/50 disabled:opacity-50"
                >
                  Revoke
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="space-y-2 border-t border-border pt-3">
        <div className="flex items-center gap-2">
          <MessagesSquare className="h-3.5 w-3.5 text-primary" />
          <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/70">
            View guild chats
          </p>
        </div>
        <p className="text-[10px] text-muted-foreground">
          Open any guild room without joining. Read-only from this panel.
        </p>
        <div className="flex gap-2">
          <input
            value={guildQuery}
            onChange={(e) => setGuildQuery(e.target.value)}
            placeholder="Search guild name…"
            className="min-w-0 flex-1 rounded-lg border border-border bg-background px-2.5 py-2 text-[11px]"
          />
          <button
            type="button"
            disabled={guildsLoading}
            onClick={() => void loadGuilds(guildQuery)}
            className="rounded-lg border border-border px-3 py-2 text-[11px] font-semibold disabled:opacity-50"
          >
            {guildsLoading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "Search"}
          </button>
        </div>
        <div className="max-h-36 space-y-1 overflow-y-auto rounded-lg border border-border bg-muted/20 p-1.5">
          {guildsLoading && guilds.length === 0 ? (
            <div className="flex justify-center py-3 text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
            </div>
          ) : guilds.length === 0 ? (
            <p className="px-2 py-2 text-[11px] text-muted-foreground">No guilds found.</p>
          ) : (
            guilds.map((guild) => {
              const active = selectedGuild?.id === guild.id;
              return (
                <button
                  key={guild.id}
                  type="button"
                  onClick={() => setSelectedGuild(guild)}
                  className={`flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-2 text-left transition-colors ${
                    active
                      ? "bg-primary/15 text-foreground"
                      : "text-foreground hover:bg-muted/50"
                  }`}
                >
                  <span className="truncate text-[11px] font-semibold">{guild.name}</span>
                  <span className="shrink-0 text-[10px] text-muted-foreground">
                    {guild.memberCount} member{guild.memberCount === 1 ? "" : "s"}
                  </span>
                </button>
              );
            })
          )}
        </div>

        {selectedGuild ? (
          <div className="overflow-hidden rounded-xl border border-border">
            <div className="flex items-center justify-between gap-2 border-b border-border bg-muted/30 px-3 py-2">
              <p className="truncate text-[11px] font-semibold text-foreground">
                {selectedGuild.name}
              </p>
              <button
                type="button"
                onClick={() => setSelectedGuild(null)}
                className="text-[10px] text-muted-foreground hover:text-foreground"
              >
                Close
              </button>
            </div>
            <TokenChatPanel
              key={selectedGuild.id}
              roomId={guildChatRoomId(selectedGuild.id)}
              canPost={false}
              readOnlyHint="Mod view is read-only. Join the guild to post."
              emptyHint="No messages in this guild chat yet."
              embedded
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}
