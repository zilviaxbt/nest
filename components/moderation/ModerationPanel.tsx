"use client";

import { useCallback, useEffect, useState } from "react";
import { Loader2, ShieldAlert } from "lucide-react";

import { buildChatSessionSignMessage } from "@/lib/chat/sign-message";
import {
  clearChatSession,
  readChatSession,
  writeChatSession,
} from "@/lib/chat/session-client";
import type { ChatRestriction, RestrictionKind } from "@/lib/moderation/types";
import { shortenAddress } from "@/lib/explorer/format";
import { useWallet } from "@/lib/wallet/context";
import { SESSION_HEADER } from "@/lib/chat/session-header";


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
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadRestrictions = useCallback(async () => {
    if (!address) return;
    setLoading(true);
    setError(null);
    try {
      const sessionToken = await ensureSession(address, signMessage);
      const res = await fetch("/api/moderation/restrictions", {
        headers: { [SESSION_HEADER]: sessionToken },
      });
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

  useEffect(() => {
    void loadRestrictions();
  }, [loadRestrictions]);

  const apply = async (kind: RestrictionKind) => {
    if (!address || !target.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const sessionToken = await ensureSession(address, signMessage);
      const res = await fetch("/api/moderation/restrictions", {
        method: "POST",
        headers: { "Content-Type": "application/json", [SESSION_HEADER]: sessionToken },
        body: JSON.stringify({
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
        headers: { "Content-Type": "application/json", [SESSION_HEADER]: sessionToken },
        body: JSON.stringify({ targetAddress }),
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
          connecting or using Nest at all.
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
            <Loader2 className="h-4 w-4 motion-safe:animate-spin" />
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
    </div>
  );
}
