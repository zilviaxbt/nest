"use client";

import { useCallback, useEffect, useState } from "react";
import { Loader2 } from "lucide-react";

import { canPostToAnnouncementsClient } from "@/lib/chat/dev-wallet";
import { buildChatNicknameSignMessage } from "@/lib/chat/nickname-sign-message";
import {
  CHAT_NICKNAME_MAX_LENGTH,
  nicknameValidationMessage,
  validateChatNickname,
} from "@/lib/chat/nickname-reserved";
import { useWallet } from "@/lib/wallet/context";

export function ChatNicknameControls({
  onNicknameChange,
}: {
  onNicknameChange?: (nickname: string | null) => void;
}) {
  const { address, signMessage } = useWallet();
  const [current, setCurrent] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadNickname = useCallback(async () => {
    if (!address) {
      setCurrent(null);
      return;
    }
    setLoading(true);
    try {
      const res = await fetch(`/api/chat/nickname?address=${encodeURIComponent(address)}`);
      const data = (await res.json()) as { nickname?: string | null; error?: string };
      if (!res.ok) throw new Error(data.error ?? "Failed to load nickname");
      setCurrent(data.nickname ?? null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load nickname");
    } finally {
      setLoading(false);
    }
  }, [address]);

  useEffect(() => {
    void loadNickname();
  }, [loadNickname]);

  const handleClaim = async () => {
    if (!address || saving) return;
    const validated = validateChatNickname(draft, {
      bypassReserved: canPostToAnnouncementsClient(address),
    });
    if (!validated.ok) {
      setError(nicknameValidationMessage(validated));
      return;
    }

    setSaving(true);
    setError(null);
    try {
      const nonceRes = await fetch("/api/chat/nonce", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ address }),
      });
      const nonceData = (await nonceRes.json()) as { nonce?: string; error?: string };
      if (!nonceRes.ok || !nonceData.nonce) {
        throw new Error(nonceData.error ?? "Failed to start nickname claim");
      }

      const signature = await signMessage(
        buildChatNicknameSignMessage({
          address,
          nickname: validated.nickname,
          nonce: nonceData.nonce,
        }),
      );
      if (!signature) throw new Error("Wallet signature required to claim a nickname");

      const res = await fetch("/api/chat/nickname", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          address,
          nickname: validated.nickname,
          nonce: nonceData.nonce,
          signature,
        }),
      });
      const data = (await res.json()) as { nickname?: string; error?: string };
      if (!res.ok || !data.nickname) {
        throw new Error(data.error ?? "Failed to set nickname");
      }

      setCurrent(data.nickname);
      setDraft("");
      setOpen(false);
      onNicknameChange?.(data.nickname);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to set nickname");
    } finally {
      setSaving(false);
    }
  };

  if (!address) return null;

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <p className="min-w-0 truncate text-[11px] text-muted-foreground">
          {loading ? (
            "Loading nickname…"
          ) : current ? (
            <>
              Nickname: <span className="font-semibold text-foreground">{current}</span>
            </>
          ) : (
            "No nickname set — messages show your wallet address."
          )}
        </p>
        <button
          type="button"
          onClick={() => {
            setOpen((v) => !v);
            setError(null);
            if (!open && current) setDraft(current);
          }}
          className="shrink-0 text-[11px] font-semibold text-primary hover:opacity-80"
        >
          {open ? "Cancel" : current ? "Change" : "Set nickname"}
        </button>
      </div>

      {open ? (
        <div className="space-y-1.5 rounded-xl border border-border bg-muted/20 p-2">
          <p className="text-[10px] text-muted-foreground">
            Unique nicknames require a wallet signature to verify ownership. Staff/impersonation
            words (dev, support, team, …) are blocked for everyone except the Nest team wallet.
          </p>
          <div className="flex gap-2">
            <input
              type="text"
              value={draft}
              onChange={(e) => setDraft(e.target.value.slice(0, CHAT_NICKNAME_MAX_LENGTH))}
              placeholder="e.g. moonwalker"
              disabled={saving}
              maxLength={CHAT_NICKNAME_MAX_LENGTH}
              className="min-w-0 flex-1 rounded-xl border border-border bg-background px-3 py-1.5 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-primary/40 disabled:opacity-60"
            />
            <button
              type="button"
              onClick={() => void handleClaim()}
              disabled={saving || !draft.trim()}
              className="rounded-xl bg-primary px-3 py-1.5 text-xs font-semibold text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              {saving ? <Loader2 className="h-3.5 w-3.5 motion-safe:animate-spin" /> : "Sign & claim"}
            </button>
          </div>
        </div>
      ) : null}

      {error ? <p className="text-[11px] text-red-400">{error}</p> : null}
    </div>
  );
}
