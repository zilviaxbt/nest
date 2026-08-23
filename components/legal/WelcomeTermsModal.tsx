"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";

import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";

/**
 * Bump this suffix whenever the Terms of Use change materially so returning
 * users are re-prompted to accept the new version.
 */
const STORAGE_KEY = "nest-terms-accepted-v1";

/**
 * The document the gate asks users to accept must be readable WITHOUT
 * accepting it first — the modal's own link opens /terms, and gating that
 * page trapped readers in a catch-22 (owner report 2026-08-23).
 */
const EXEMPT_PREFIXES = ["/terms"];

/**
 * Blocking welcome + Terms of Use acceptance gate shown on first visit.
 * Acceptance persists to localStorage; the modal cannot be dismissed until the
 * user checks the box and continues. Legal pages are exempt so the terms are
 * readable before acceptance.
 */
export function WelcomeTermsModal() {
  const pathname = usePathname();
  const exempt = EXEMPT_PREFIXES.some((p) => pathname?.startsWith(p));
  const [open, setOpen] = useState(false);
  const [accepted, setAccepted] = useState(false);

  useEffect(() => {
    if (exempt) {
      setOpen(false);
      return;
    }
    try {
      if (localStorage.getItem(STORAGE_KEY) !== "1") {
        setOpen(true);
      }
    } catch {
      /* storage may be unavailable — show the gate to be safe */
      setOpen(true);
    }
  }, [exempt]);

  if (exempt) return null;

  const handleContinue = () => {
    if (!accepted) return;
    try {
      localStorage.setItem(STORAGE_KEY, "1");
    } catch {
      /* storage may be unavailable */
    }
    setOpen(false);
  };

  return (
    <Dialog open={open}>
      <DialogContent
        hideClose
        onEscapeKeyDown={(e) => e.preventDefault()}
        onPointerDownOutside={(e) => e.preventDefault()}
        onInteractOutside={(e) => e.preventDefault()}
        className="gap-5 sm:w-[480px]"
      >
        <DialogTitle className="text-2xl font-extrabold tracking-tight">
          Welcome to Nest
        </DialogTitle>

        <DialogDescription className="text-[15px] leading-relaxed text-muted-foreground">
          Nest is a blockchain analytics interface — a screener, portfolio
          tracker, explorer, and swap terminal for on-chain markets.
        </DialogDescription>

        <ul className="flex flex-col gap-3 text-[15px] leading-relaxed text-muted-foreground">
          <li className="flex gap-3">
            <span className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-primary" />
            <span>
              Nest is an informational tool, not financial advice. Token data is
              sourced from public on-chain activity and third parties — nothing
              listed is vetted or endorsed. Trading is highly volatile; never
              risk more than you can afford to lose.
            </span>
          </li>
          <li className="flex gap-3">
            <span className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-primary" />
            <span>
              Nest products are in active development and provided on an
              &ldquo;as is&rdquo; basis. By continuing you confirm you are at
              least 18 years of age and not resident in a jurisdiction where use
              of Nest is prohibited.
            </span>
          </li>
        </ul>

        <label className="flex cursor-pointer items-start gap-3 text-[15px] leading-relaxed text-foreground">
          <input
            type="checkbox"
            checked={accepted}
            onChange={(e) => setAccepted(e.target.checked)}
            className="mt-1 h-5 w-5 shrink-0 cursor-pointer accent-primary"
          />
          <span>
            I have read, understand and accept the{" "}
            <Link
              href="/terms"
              target="_blank"
              className="font-semibold text-primary underline underline-offset-2 hover:opacity-80"
            >
              Terms of Use
            </Link>
            .
          </span>
        </label>

        <button
          type="button"
          onClick={handleContinue}
          disabled={!accepted}
          className="mt-1 w-full rounded-full border border-btn/50 bg-transparent py-3.5 text-base font-bold text-btn-ink transition-colors hover:border-primary hover:bg-primary/10 hover:text-primary disabled:cursor-not-allowed disabled:opacity-40"
        >
          Continue
        </button>
      </DialogContent>
    </Dialog>
  );
}
