"use client";

import Link from "next/link";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { X } from "lucide-react";
import {
  clearReceipts,
  getReceiptsSnapshot,
  getServerReceiptsSnapshot,
  subscribeReceipts,
  type SwapReceipt,
} from "@/lib/receipts";
import { explorerTxUrl } from "@/lib/explorer/links";
import { formatTimeAgo } from "@/lib/format";
import { networkShort } from "@/lib/swap/widget-logic";
import { cn } from "@/lib/utils";

/** Mono middle-ellipsis for hashes (grammar: 0x1234…abcd). */
function shortHash(hash: string): string {
  if (hash.length <= 16) return hash;
  return `${hash.slice(0, 8)}…${hash.slice(-6)}`;
}

/**
 * Two-stage armed destructive button (docs/AURORA.md → Component grammar,
 * Obsidian graft). Rest = outlined destructive; first click ARMS: solid fill,
 * "Confirm — 3s", a 1px bottom countdown line (linear — information); an
 * unclicked 3s reverts. Solid red never rests. No revoke/approval-reset
 * action exists in the swap surface yet, so the pattern guards the highest-
 * stakes destructive action present: irreversibly clearing receipt history.
 */
function TwoStageDestructiveButton({
  label,
  onConfirm,
}: {
  label: string;
  onConfirm: () => void;
}) {
  const [armed, setArmed] = useState(false);
  const [draining, setDraining] = useState(false);
  const revertTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const kickTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const disarm = useCallback(() => {
    if (revertTimer.current) clearTimeout(revertTimer.current);
    if (kickTimer.current) clearTimeout(kickTimer.current);
    revertTimer.current = null;
    kickTimer.current = null;
    setArmed(false);
    setDraining(false);
  }, []);

  useEffect(() => disarm, [disarm]);

  const onClick = () => {
    if (!armed) {
      setArmed(true);
      // Kick the countdown line's width transition just after paint. Under
      // reduced motion the line stays a static full bar (the 3s revert timer
      // still runs) — mirroring the toast lifetime bar's reduce behavior.
      const reduceMotion =
        typeof window !== "undefined" &&
        window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
      if (!reduceMotion) {
        kickTimer.current = setTimeout(() => setDraining(true), 20);
      }
      revertTimer.current = setTimeout(disarm, 3000);
      return;
    }
    disarm();
    onConfirm();
  };

  return (
    <button
      type="button"
      onClick={onClick}
      onBlur={armed ? disarm : undefined}
      className={cn(
        "relative h-8 overflow-hidden rounded px-3 text-[12px] font-semibold transition-colors duration-150 active:translate-y-px focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-2 focus-visible:ring-offset-background",
        armed
          ? "bg-destructive text-white"
          : "border border-destructive/40 text-destructive hover:bg-destructive/10"
      )}
    >
      {armed ? "Confirm — 3s" : label}
      {armed ? (
        <span
          aria-hidden
          className="absolute bottom-0 left-0 h-px bg-white/80 motion-safe:transition-[width] motion-safe:[transition-duration:2980ms] motion-safe:ease-linear"
          style={{ width: draining ? "0%" : "100%" }}
        />
      ) : null}
    </button>
  );
}

/** Timeline marker — the egg-dot as a status instrument (filled = done). */
function StepDot({ failed }: { failed?: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "mt-[5px] h-1.5 w-1.5 shrink-0 rounded-full",
        failed ? "border border-destructive" : "bg-success"
      )}
    />
  );
}

function ReceiptRow({ receipt, onNavigate }: { receipt: SwapReceipt; onNavigate: () => void }) {
  const ok = receipt.status === "completed";
  const crossChain = receipt.chainInId !== receipt.chainOutId;

  const fees: string[] = [];
  if (receipt.feeDisplay) {
    fees.push(`Fee ${receipt.feeDisplay}${receipt.feeUsd ? ` ($${receipt.feeUsd})` : ""}`);
  }
  if (receipt.networkCostUsd) fees.push(`Network $${receipt.networkCostUsd}`);

  const steps: { label: string; hash: string }[] = [];
  if (receipt.sourceHash) steps.push({ label: "Source transaction", hash: receipt.sourceHash });
  if (receipt.destinationHash) {
    steps.push({ label: "Destination transaction", hash: receipt.destinationHash });
  }

  return (
    <li className="border-b border-border/60 px-4 py-3">
      <div className="flex items-baseline justify-between gap-2">
        <span className="flex min-w-0 items-baseline gap-2">
          <span className="truncate text-[13px] font-semibold text-foreground">
            {receipt.tokenInSymbol} → {receipt.tokenOutSymbol}
          </span>
          <span
            className={cn(
              "shrink-0 font-mono text-[9px] uppercase tracking-widest",
              ok ? "text-success" : "text-destructive"
            )}
          >
            {ok ? "Completed" : "Failed"}
          </span>
        </span>
        <span
          className="num shrink-0 text-[10px] text-muted-foreground"
          title={new Date(receipt.settledAt).toLocaleString()}
        >
          {formatTimeAgo(receipt.settledAt, { suffix: false })}
        </span>
      </div>

      <p className="num mt-0.5 text-[12px] text-foreground/90">
        {receipt.amountIn} {receipt.tokenInSymbol} →{" "}
        {receipt.amountOut ? `${receipt.amountOut} ` : ""}
        {receipt.tokenOutSymbol}
      </p>

      {crossChain ? (
        <p className="num mt-0.5 text-[10px] text-muted-foreground">
          {networkShort(receipt.chainInId)} → {networkShort(receipt.chainOutId)}
        </p>
      ) : null}
      {fees.length > 0 ? (
        <p className="num mt-0.5 text-[10px] text-muted-foreground">{fees.join(" · ")}</p>
      ) : null}

      {steps.length > 0 || !ok ? (
        <ol className="mt-2 space-y-1">
          {steps.map((step) => (
            <li key={step.hash} className="flex items-start gap-2">
              <StepDot />
              <span className="min-w-0 text-[11px] text-muted-foreground">
                {step.label}{" "}
                <Link
                  href={explorerTxUrl(step.hash)}
                  onClick={onNavigate}
                  className="num break-all text-[11px] text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                >
                  {shortHash(step.hash)}
                </Link>
              </span>
            </li>
          ))}
          {!ok ? (
            <li className="flex items-start gap-2">
              <StepDot failed />
              <span className="min-w-0 font-mono text-[11px] text-destructive">
                {receipt.error ?? "The swap did not complete."}
              </span>
            </li>
          ) : null}
        </ol>
      ) : null}
    </li>
  );
}

/**
 * Activity — the persistent receipts view (docs/AURORA.md → "New features"
 * P1 receipts/Activity). A grammar-styled right sheet on the L3 surface:
 * popover ground, 1px border, the system's single shadow, blurred backdrop;
 * 320ms slide under motion-safe, snap under reduce. Opened from the account
 * menu (components/layout/Header.tsx).
 */
export function ActivityPanel({ open, onClose }: { open: boolean; onClose: () => void }) {
  const receipts = useSyncExternalStore(
    subscribeReceipts,
    getReceiptsSnapshot,
    getServerReceiptsSnapshot
  );
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-[110]">
      <button
        type="button"
        aria-label="Close activity"
        tabIndex={-1}
        onClick={onClose}
        className="absolute inset-0 h-full w-full cursor-default bg-black/60 backdrop-blur-sm"
      />
      <aside
        role="dialog"
        aria-modal="true"
        aria-label="Activity"
        className="absolute inset-y-0 right-0 flex w-full max-w-[400px] flex-col border-l border-border bg-popover shadow-[0_24px_48px_-24px_rgba(0,0,0,0.6)] motion-safe:animate-in motion-safe:slide-in-from-right motion-safe:duration-300"
      >
        <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-border px-4">
          <div className="flex items-baseline gap-2.5">
            <h2 className="text-[16px] font-semibold text-foreground">Activity</h2>
            {receipts.length > 0 ? (
              <span className="terminal-title">
                {receipts.length} receipt{receipts.length === 1 ? "" : "s"}
              </span>
            ) : null}
          </div>
          <button
            ref={closeRef}
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="flex h-8 w-8 items-center justify-center rounded text-muted-foreground transition-colors duration-150 hover:bg-muted/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            <X className="h-4 w-4" />
          </button>
        </header>

        {receipts.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 px-8 text-center">
            {/* The bowl appears only in absence (docs/AURORA.md → EMPTY STATES). */}
            <svg
              aria-hidden
              viewBox="0 0 48 48"
              className="h-12 w-12 text-border"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
            >
              <path d="M7 19a17 17 0 0 0 34 0" />
              <path d="M7 19h34" />
            </svg>
            <p className="font-display text-[20px] font-medium leading-tight text-foreground">
              Nothing roosting here yet
            </p>
            <p className="text-[12px] text-muted-foreground">
              Swap receipts land here when a trade settles — amounts, fees,
              hashes and status, kept in this browser.
            </p>
            <Link
              href="/my-nest"
              onClick={onClose}
              className="mt-1 flex h-9 items-center rounded border border-border bg-secondary/50 px-4 text-[13px] font-semibold text-foreground transition-colors duration-150 hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-2 focus-visible:ring-offset-background"
            >
              Open swap
            </Link>
          </div>
        ) : (
          <>
            <ul className="min-h-0 flex-1 overflow-y-auto">
              {receipts.map((receipt) => (
                <ReceiptRow key={receipt.id} receipt={receipt} onNavigate={onClose} />
              ))}
            </ul>
            <footer className="flex shrink-0 items-center justify-between gap-3 border-t border-border p-3">
              <p className="font-mono text-[9px] uppercase tracking-widest text-muted-foreground/70">
                Stored in this browser only
              </p>
              <TwoStageDestructiveButton label="Clear history" onConfirm={clearReceipts} />
            </footer>
          </>
        )}
      </aside>
    </div>
  );
}
