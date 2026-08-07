"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { BadgeCheck, ImageOff, Loader2, UserCircle2 } from "lucide-react";

import { CopyButton } from "@/components/explorer/ui/CopyButton";
import { ProfileSocialLinks } from "@/components/social/ProfileSocialLinks";
import { clearChatSession } from "@/lib/chat/session-client";
import type { NftItem } from "@/lib/explorer/types";
import {
  fetchProfile,
  fetchWalletNfts,
  saveProfileRequest,
  type SaveProfileInput,
} from "@/lib/profile/client";
import { buildProfileClaimMessage } from "@/lib/profile/sign-message";
import { profileSlug } from "@/lib/profile/slug";
import {
  normalizeTelegramHandle,
  normalizeXHandle,
  type SocialLinkResult,
} from "@/lib/profile/social-links";
import type { NftAvatar, ProfileLinks, ProfileWithClaim } from "@/lib/profile/types";
import {
  PROFILE_BIO_MAX_LENGTH,
  PROFILE_DISPLAY_NAME_MAX_LENGTH,
  profileValidationMessage,
  validateProfileBio,
  validateProfileDisplayName,
} from "@/lib/profile/validation";
import { ensureWalletSession, isSessionRejected } from "@/lib/social/client";
import { useWallet } from "@/lib/wallet/context";

function shortAddress(address: string): string {
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

function sameAvatar(
  a: Pick<NftAvatar, "contract" | "tokenId"> | null,
  b: Pick<NftAvatar, "contract" | "tokenId"> | null,
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.contract.toLowerCase() === b.contract.toLowerCase() && a.tokenId === b.tokenId;
}

/** Square avatar image with an initials/placeholder fallback. */
function AvatarImage({
  avatar,
  size,
  className,
}: {
  avatar: NftAvatar | null;
  size: number;
  className?: string;
}) {
  const [broken, setBroken] = useState(false);
  useEffect(() => setBroken(false), [avatar?.imageUrl]);

  if (avatar?.imageUrl && !broken) {
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src={avatar.imageUrl}
        alt="Profile avatar"
        width={size}
        height={size}
        onError={() => setBroken(true)}
        className={`shrink-0 rounded-full border border-border object-cover ${className ?? ""}`}
        style={{ width: size, height: size }}
      />
    );
  }
  return (
    <div
      className={`flex shrink-0 items-center justify-center rounded-full border border-border bg-muted/40 ${className ?? ""}`}
      style={{ width: size, height: size }}
    >
      <UserCircle2 className="h-1/2 w-1/2 text-muted-foreground/50" />
    </div>
  );
}

/**
 * "My profile" card on /social: claim (one wallet signature), then edit the
 * display name, bio and NFT avatar that the explorer shows next to this wallet.
 *
 * Avatars come from NFTs the wallet actually owns — the server re-verifies
 * ownership on save, this picker only offers honest options.
 */
export function ProfileEditor() {
  const { address, signMessage } = useWallet();

  const [loading, setLoading] = useState(true);
  const [profile, setProfile] = useState<ProfileWithClaim | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [draftName, setDraftName] = useState("");
  const [draftBio, setDraftBio] = useState("");
  const [draftAvatar, setDraftAvatar] = useState<NftAvatar | null>(null);
  // Social handles: raw input ("@handle", handle, or pasted profile URL);
  // normalized to the bare handle on blur / save. Same lib as the server.
  const [draftX, setDraftX] = useState("");
  const [draftTelegram, setDraftTelegram] = useState("");
  const [xError, setXError] = useState<string | null>(null);
  const [telegramError, setTelegramError] = useState<string | null>(null);

  const [nfts, setNfts] = useState<NftItem[] | null>(null);
  const [nftsError, setNftsError] = useState<string | null>(null);

  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState<number | null>(null);

  const claimed = profile !== null;

  const loadProfile = useCallback(async (addr: string, signal?: AbortSignal) => {
    setLoading(true);
    setLoadError(null);
    try {
      const data = await fetchProfile(addr, signal);
      setProfile(data);
      setDraftName(data?.displayName ?? "");
      setDraftBio(data?.bio ?? "");
      setDraftAvatar(data?.avatar ?? null);
      setDraftX(data?.links?.x ?? "");
      setDraftTelegram(data?.links?.telegram ?? "");
      setXError(null);
      setTelegramError(null);
    } catch (err) {
      if ((err as Error)?.name === "AbortError") return;
      setLoadError(err instanceof Error ? err.message : "Failed to load profile");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!address) return;
    const controller = new AbortController();
    void loadProfile(address, controller.signal);
    return () => controller.abort();
  }, [address, loadProfile]);

  useEffect(() => {
    if (!address) return;
    const controller = new AbortController();
    setNfts(null);
    setNftsError(null);
    fetchWalletNfts(address, controller.signal)
      .then((data) => setNfts(data.items))
      .catch((err) => {
        if ((err as Error)?.name === "AbortError") return;
        setNftsError("Couldn't load your NFTs right now.");
        setNfts([]);
      });
    return () => controller.abort();
  }, [address]);

  const dirty = useMemo(() => {
    if (!claimed) return true;
    return (
      draftName !== (profile?.displayName ?? "") ||
      draftBio !== (profile?.bio ?? "") ||
      !sameAvatar(draftAvatar, profile?.avatar ?? null) ||
      draftX.trim() !== (profile?.links?.x ?? "") ||
      draftTelegram.trim() !== (profile?.links?.telegram ?? "")
    );
  }, [claimed, draftAvatar, draftBio, draftName, draftTelegram, draftX, profile]);

  // What the icons will actually show strangers: only handles that normalize
  // cleanly make it into the preview (exactly the server's acceptance rule).
  const previewLinks = useMemo<ProfileLinks | undefined>(() => {
    const x = draftX.trim() ? normalizeXHandle(draftX) : null;
    const telegram = draftTelegram.trim() ? normalizeTelegramHandle(draftTelegram) : null;
    const out: ProfileLinks = {};
    if (x?.ok) out.x = x.handle;
    if (telegram?.ok) out.telegram = telegram.handle;
    return out.x || out.telegram ? out : undefined;
  }, [draftTelegram, draftX]);

  // Blur: snap a valid input to its bare handle, surface the lib reason
  // otherwise. The server re-validates on save either way.
  const handleSocialBlur = (
    raw: string,
    normalize: (value: string) => SocialLinkResult,
    setValue: (value: string) => void,
    setError: (value: string | null) => void,
  ) => {
    const trimmed = raw.trim();
    if (!trimmed) {
      setValue("");
      setError(null);
      return;
    }
    const result = normalize(trimmed);
    if (result.ok) {
      setValue(result.handle);
      setError(null);
    } else {
      setError(result.reason);
    }
  };

  const handleSave = async () => {
    if (!address || saving) return;
    setSaveError(null);
    setSavedAt(null);

    const name = validateProfileDisplayName(draftName);
    if (!name.ok) {
      setSaveError(profileValidationMessage("displayName", name));
      return;
    }
    const bio = validateProfileBio(draftBio);
    if (!bio.ok) {
      setSaveError(profileValidationMessage("bio", bio));
      return;
    }

    // Handles: empty clears; anything else must normalize (same lib as the
    // server, which stays authoritative).
    let xHandle = "";
    if (draftX.trim()) {
      const result = normalizeXHandle(draftX);
      if (!result.ok) {
        setXError(result.reason);
        setSaveError(result.reason);
        return;
      }
      xHandle = result.handle;
    }
    let telegramHandle = "";
    if (draftTelegram.trim()) {
      const result = normalizeTelegramHandle(draftTelegram);
      if (!result.ok) {
        setTelegramError(result.reason);
        setSaveError(result.reason);
        return;
      }
      telegramHandle = result.handle;
    }

    setSaving(true);
    try {
      // Same session machinery as friends/chat: reuse the stored token, or
      // mint one with a single signature.
      const token = await ensureWalletSession(address, signMessage);

      const input: SaveProfileInput = {
        address,
        displayName: name.value,
        bio: bio.value,
      };

      // Only send the avatar when it changed: object claims an NFT (server
      // re-verifies ownership), null clears, omitted keeps the current one.
      if (!sameAvatar(draftAvatar, profile?.avatar ?? null)) {
        input.avatar = draftAvatar
          ? { contract: draftAvatar.contract, tokenId: draftAvatar.tokenId }
          : null;
      }

      // Only send handles that changed: string sets, null clears, omitted
      // keeps the current value.
      const links: NonNullable<SaveProfileInput["links"]> = {};
      if (xHandle !== (profile?.links?.x ?? "")) links.x = xHandle || null;
      if (telegramHandle !== (profile?.links?.telegram ?? "")) {
        links.telegram = telegramHandle || null;
      }
      if (Object.keys(links).length > 0) input.links = links;

      if (!claimed) {
        // First claim: a fresh, human-readable signed message that anyone can
        // verify later. Nonce comes from the existing chat nonce infra.
        const nonceRes = await fetch("/api/chat/nonce", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ address }),
        });
        const nonceData = (await nonceRes.json()) as { nonce?: string; error?: string };
        if (!nonceRes.ok || !nonceData.nonce) {
          throw new Error(nonceData.error ?? "Failed to start profile claim");
        }
        const signature = await signMessage(
          buildProfileClaimMessage({ address, nonce: nonceData.nonce }),
        );
        if (!signature) throw new Error("Wallet signature required to claim your profile");
        input.nonce = nonceData.nonce;
        input.signature = signature;
      }

      const saved = await saveProfileRequest(token, input);
      setProfile(saved);
      setDraftName(saved.displayName);
      setDraftBio(saved.bio);
      setDraftAvatar(saved.avatar);
      setDraftX(saved.links?.x ?? "");
      setDraftTelegram(saved.links?.telegram ?? "");
      setXError(null);
      setTelegramError(null);
      setSavedAt(Date.now());
    } catch (err) {
      if (isSessionRejected(err)) {
        clearChatSession(address);
        setSaveError("Session expired — hit save again to re-authorize with your wallet.");
      } else {
        setSaveError(err instanceof Error ? err.message : "Failed to save profile");
      }
    } finally {
      setSaving(false);
    }
  };

  if (!address) return null;

  if (loading) {
    return (
      <div className="flex items-center gap-2 py-6 text-xs text-muted-foreground">
        <Loader2 className="h-4 w-4 motion-safe:animate-spin" /> Loading your profile…
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="space-y-2 py-4 text-center">
        <p className="text-xs text-red-400">{loadError}</p>
        <button
          type="button"
          onClick={() => void loadProfile(address)}
          className="text-[11px] font-semibold text-primary hover:opacity-80"
        >
          Retry
        </button>
      </div>
    );
  }

  const previewName = draftName.trim() || "Your name";
  const previewBio = draftBio.trim();

  // Vanity URL preview: names that slug to "" (all-emoji, non-Latin) are
  // valid but non-addressable — no link row for them. The link only resolves
  // once the name is SAVED, so an unsaved draft gets a "(live after you
  // save)" hint instead of pretending the URL already works.
  const vanitySlug = profileSlug(draftName);
  const savedSlug = claimed && profile ? profileSlug(profile.displayName) : "";
  const vanityUrl =
    vanitySlug && typeof window !== "undefined"
      ? `${window.location.origin}/u/${vanitySlug}`
      : `/u/${vanitySlug}`;

  return (
    <div className="space-y-4">
      {!claimed ? (
        <p className="rounded-xl border border-primary/20 bg-primary/5 p-3 text-[11px] leading-relaxed text-muted-foreground">
          Claim your profile with one wallet signature — like logging into any
          dapp. Your name, bio and NFT avatar then show up wherever this wallet
          appears on the explorer.
        </p>
      ) : null}

      {/* Preview: exactly what strangers see on the explorer. */}
      <div>
        <p className="mb-1.5 text-[10px] font-semibold uppercase tracking-widest text-muted-foreground/60">
          How strangers see you
        </p>
        <div className="flex items-start gap-3 rounded-2xl border border-border bg-muted/20 p-3">
          <AvatarImage avatar={draftAvatar} size={44} />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <p className="truncate text-sm font-bold text-foreground">{previewName}</p>
              <span
                className="inline-flex items-center gap-0.5 rounded-full bg-primary/10 px-1.5 py-0.5 text-[9px] font-semibold text-primary"
                title="Wallet-signature verified profile"
              >
                <BadgeCheck className="h-3 w-3" /> Verified
              </span>
            </div>
            {/* Exactly what strangers get: icons linking to constructed URLs. */}
            <ProfileSocialLinks links={previewLinks} className="mt-1" />
            <p className="text-[10px] font-mono text-muted-foreground">{shortAddress(address)}</p>
            {vanitySlug ? (
              <p className="mt-0.5 flex min-w-0 items-center gap-1 text-[10px] text-muted-foreground">
                <span className="truncate">
                  Your public link:{" "}
                  <span className="font-mono text-primary">/u/{vanitySlug}</span>
                  {vanitySlug !== savedSlug ? (
                    <span className="text-muted-foreground/60"> (live after you save)</span>
                  ) : null}
                </span>
                <CopyButton value={vanityUrl} label="Copy your public link" className="shrink-0" />
              </p>
            ) : null}
            {previewBio ? (
              <p className="mt-1 whitespace-pre-line break-words text-[11px] leading-relaxed text-muted-foreground">
                {previewBio}
              </p>
            ) : (
              <p className="mt-1 text-[11px] italic text-muted-foreground/50">No bio yet.</p>
            )}
          </div>
        </div>
      </div>

      {/* Editor */}
      <div className="space-y-3">
        <div>
          <label
            htmlFor="profile-display-name"
            className="mb-1 block text-[10px] font-semibold uppercase tracking-widest text-muted-foreground/60"
          >
            Display name
          </label>
          <input
            id="profile-display-name"
            type="text"
            value={draftName}
            onChange={(e) => setDraftName(e.target.value)}
            placeholder="e.g. Moon Walker"
            disabled={saving}
            maxLength={PROFILE_DISPLAY_NAME_MAX_LENGTH}
            className="w-full rounded-xl border border-border bg-background px-3 py-2 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-primary/40 disabled:opacity-60"
          />
        </div>

        <div>
          <div className="mb-1 flex items-center justify-between">
            <label
              htmlFor="profile-bio"
              className="text-[10px] font-semibold uppercase tracking-widest text-muted-foreground/60"
            >
              Bio
            </label>
            <span className="text-[10px] text-muted-foreground/50">
              {draftBio.length}/{PROFILE_BIO_MAX_LENGTH}
            </span>
          </div>
          <textarea
            id="profile-bio"
            value={draftBio}
            onChange={(e) => setDraftBio(e.target.value)}
            placeholder="Plain text, up to 280 characters."
            disabled={saving}
            rows={3}
            maxLength={PROFILE_BIO_MAX_LENGTH}
            className="w-full resize-none rounded-xl border border-border bg-background px-3 py-2 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-primary/40 disabled:opacity-60"
          />
        </div>

        <div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label
                htmlFor="profile-link-x"
                className="mb-1 block text-[10px] font-semibold uppercase tracking-widest text-muted-foreground/60"
              >
                X (Twitter)
              </label>
              <input
                id="profile-link-x"
                type="text"
                value={draftX}
                onChange={(e) => {
                  setDraftX(e.target.value);
                  setXError(null);
                }}
                onBlur={() => handleSocialBlur(draftX, normalizeXHandle, setDraftX, setXError)}
                placeholder="@handle or profile URL"
                disabled={saving}
                maxLength={120}
                className="w-full rounded-xl border border-border bg-background px-3 py-2 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-primary/40 disabled:opacity-60"
              />
              {xError ? <p className="mt-1 text-[10px] text-red-400">{xError}</p> : null}
            </div>
            <div>
              <label
                htmlFor="profile-link-telegram"
                className="mb-1 block text-[10px] font-semibold uppercase tracking-widest text-muted-foreground/60"
              >
                Telegram
              </label>
              <input
                id="profile-link-telegram"
                type="text"
                value={draftTelegram}
                onChange={(e) => {
                  setDraftTelegram(e.target.value);
                  setTelegramError(null);
                }}
                onBlur={() =>
                  handleSocialBlur(
                    draftTelegram,
                    normalizeTelegramHandle,
                    setDraftTelegram,
                    setTelegramError,
                  )
                }
                placeholder="@handle or profile URL"
                disabled={saving}
                maxLength={120}
                className="w-full rounded-xl border border-border bg-background px-3 py-2 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-primary/40 disabled:opacity-60"
              />
              {telegramError ? (
                <p className="mt-1 text-[10px] text-red-400">{telegramError}</p>
              ) : null}
            </div>
          </div>
          <p className="mt-1 text-[10px] leading-relaxed text-muted-foreground/60">
            Optional. Shown as icons on your profile, marked owner-declared —
            Nest doesn&apos;t verify them. Leave blank to remove.
          </p>
        </div>

        <div>
          <p className="mb-1.5 text-[10px] font-semibold uppercase tracking-widest text-muted-foreground/60">
            Avatar — an NFT you own
          </p>
          {nfts === null ? (
            <div className="flex items-center gap-2 py-3 text-[11px] text-muted-foreground">
              <Loader2 className="h-3.5 w-3.5 motion-safe:animate-spin" /> Loading your NFTs…
            </div>
          ) : nfts.length === 0 ? (
            <p className="rounded-xl border border-border/60 bg-muted/20 p-3 text-[11px] text-muted-foreground">
              {nftsError ?? "No NFTs in this wallet yet — avatars come from NFTs you own."}
            </p>
          ) : (
            <div className="grid grid-cols-4 gap-2 sm:grid-cols-6">
              <button
                type="button"
                onClick={() => setDraftAvatar(null)}
                disabled={saving}
                title="No avatar"
                className={`flex aspect-square flex-col items-center justify-center gap-1 rounded-xl border text-[9px] text-muted-foreground transition-colors ${
                  draftAvatar === null
                    ? "border-primary bg-primary/10"
                    : "border-border bg-muted/20 hover:bg-muted/40"
                }`}
              >
                <ImageOff className="h-4 w-4" />
                None
              </button>
              {nfts.map((nft) => {
                const selected = sameAvatar(draftAvatar, nft);
                return (
                  <button
                    key={`${nft.contract}:${nft.tokenId}`}
                    type="button"
                    onClick={() =>
                      setDraftAvatar({
                        contract: nft.contract,
                        tokenId: nft.tokenId,
                        imageUrl: nft.imageUrl,
                      })
                    }
                    disabled={saving}
                    title={`${nft.name ?? nft.symbol ?? "NFT"} #${nft.tokenId}`}
                    className={`relative aspect-square overflow-hidden rounded-xl border transition-colors ${
                      selected
                        ? "border-primary ring-2 ring-primary/40"
                        : "border-border hover:border-primary/40"
                    }`}
                  >
                    {nft.imageUrl ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        src={nft.imageUrl}
                        alt={`${nft.name ?? "NFT"} #${nft.tokenId}`}
                        className="h-full w-full object-cover"
                        loading="lazy"
                      />
                    ) : (
                      <span className="flex h-full w-full flex-col items-center justify-center gap-0.5 bg-muted/30 p-1 text-center text-[8px] leading-tight text-muted-foreground">
                        <ImageOff className="h-3.5 w-3.5" />
                        #{nft.tokenId}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>

      <div className="space-y-1.5">
        <button
          type="button"
          onClick={() => void handleSave()}
          disabled={saving || !draftName.trim() || (claimed && !dirty)}
          className="w-full rounded-xl bg-primary px-4 py-2 text-xs font-semibold text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-50"
        >
          {saving ? (
            <Loader2 className="mx-auto h-4 w-4 motion-safe:animate-spin" />
          ) : claimed ? (
            "Save changes"
          ) : (
            "Sign & claim profile"
          )}
        </button>
        {saveError ? <p className="text-[11px] text-red-400">{saveError}</p> : null}
        {savedAt ? <p className="text-[11px] text-emerald-400">Profile saved.</p> : null}
        {!claimed ? (
          <p className="text-[10px] leading-relaxed text-muted-foreground/60">
            Claiming asks your wallet for a signature — it proves you control
            this address. It is not a transaction and costs nothing.
          </p>
        ) : null}
      </div>
    </div>
  );
}
