"use client";

/**
 * Toaster — the grammar toast system (docs/AURORA.md → Component grammar →
 * TOASTS). One `<Toaster />` mounts in the app shell; anything may call
 * `toast()`.
 *
 * The law, in full:
 *   - bottom-right stack, max 3 (a 4th arriving dismisses the oldest —
 *     toasts never stack beyond 3), w-80, L2 surface (solid popover +
 *     hairline border; toasts get no drop shadow)
 *   - LEFT inset 2px heat edge is the severity voice: primary info /
 *     positive confirm / destructive error (heat-edge classes, globals.css)
 *   - line 1 mono micro-label + mono timestamp; line 2 12px sans; optional
 *     mono value line for market numbers (mono = the market's voice)
 *   - enter translateY(8px)+fade 200ms nest-out; exit fade 120ms; auto-
 *     dismiss 6s with a 1px bottom progress line (linear — information);
 *     hover pauses BOTH the bar and the timer; reduced motion gets a static
 *     bar, the timestamp carries the information
 *   - dismissible (ghost ✕); NEVER used for validation errors — those
 *     render as 11px mono messages under their input
 */

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { CSSProperties } from "react";

export type ToastKind = "info" | "confirm" | "error";

export interface ToastInput {
  kind?: ToastKind;
  /** Line 1 — mono micro-label voice ("Alert fired"; CSS uppercases). */
  label: string;
  /** Line 2 — one sans sentence. */
  message: string;
  /** Optional mono line for live market numbers ("now $0.0052"). */
  value?: string;
}

interface ToastRecord extends ToastInput {
  id: number;
  kind: ToastKind;
  at: number;
}

/* ── Module store (listeners + imperative API) ───────────────────────── */

const MAX_VISIBLE = 3;
const LIFETIME_MS = 6_000;
const EXIT_MS = 120;

let nextId = 1;
let toasts: ToastRecord[] = [];
const listeners = new Set<() => void>();

function emit(): void {
  for (const fn of listeners) fn();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): ToastRecord[] {
  return toasts;
}

const EMPTY: ToastRecord[] = [];
function getServerSnapshot(): ToastRecord[] {
  return EMPTY;
}

/** Show a toast. No-op on the server; safe before the Toaster mounts. */
export function toast(input: ToastInput): void {
  if (typeof window === "undefined") return;
  const record: ToastRecord = {
    id: nextId++,
    kind: input.kind ?? "info",
    label: input.label,
    message: input.message,
    value: input.value,
    at: Date.now(),
  };
  // Newest last (closest to the corner); overflow dismisses the oldest.
  toasts = [...toasts, record].slice(-MAX_VISIBLE);
  emit();
}

export function dismissToast(id: number): void {
  const next = toasts.filter((t) => t.id !== id);
  if (next.length === toasts.length) return;
  toasts = next;
  emit();
}

/* ── Presentation ────────────────────────────────────────────────────── */

const EDGE_BY_KIND: Record<ToastKind, string> = {
  info: "heat-edge-primary",
  confirm: "heat-edge-positive",
  error: "heat-edge-destructive",
};

const BAR_BY_KIND: Record<ToastKind, string> = {
  info: "bg-primary/70",
  confirm: "bg-positive/70",
  error: "bg-destructive/70",
};

function timestamp(at: number): string {
  const d = new Date(at);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function ToastCard({ record }: { record: ToastRecord }) {
  const [leaving, setLeaving] = useState(false);
  const leavingRef = useRef(false);
  const deadline = useRef<ReturnType<typeof setTimeout> | null>(null);
  const remaining = useRef(LIFETIME_MS);
  const startedAt = useRef(0);

  // Lifetime timer with hover pause. The CSS bar pauses via
  // group-hover:[animation-play-state:paused]; this keeps the two in step.
  const beginExit = () => {
    if (leavingRef.current) return;
    leavingRef.current = true;
    setLeaving(true);
    setTimeout(() => dismissToast(record.id), EXIT_MS);
  };

  const arm = () => {
    startedAt.current = Date.now();
    deadline.current = setTimeout(beginExit, remaining.current);
  };

  const pause = () => {
    if (deadline.current) {
      clearTimeout(deadline.current);
      deadline.current = null;
      remaining.current = Math.max(0, remaining.current - (Date.now() - startedAt.current));
    }
  };

  const resume = () => {
    if (!leavingRef.current && deadline.current == null) arm();
  };

  useEffect(() => {
    arm();
    return () => {
      if (deadline.current) clearTimeout(deadline.current);
    };
    // Mount-only: the record is immutable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div
      role="status"
      onMouseEnter={pause}
      onMouseLeave={resume}
      className={`group relative w-80 overflow-hidden rounded border border-border bg-popover ${
        EDGE_BY_KIND[record.kind]
      } ${leaving ? "animate-toast-out" : "animate-toast-in"}`}
    >
      <div className="px-3 py-2.5 pl-4">
        <div className="flex items-center justify-between gap-2">
          <span className="terminal-title truncate">{record.label}</span>
          <span className="flex shrink-0 items-center gap-1.5">
            <span className="num text-[9px] text-muted-foreground/70">
              {timestamp(record.at)}
            </span>
            <button
              type="button"
              onClick={beginExit}
              aria-label="Dismiss notification"
              className="flex h-5 w-5 items-center justify-center rounded text-muted-foreground transition-colors duration-150 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
            >
              <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                <path d="M18 6 6 18M6 6l12 12" />
              </svg>
            </button>
          </span>
        </div>
        <p className="mt-1 text-[12px] leading-snug text-foreground">{record.message}</p>
        {record.value ? (
          <p className="num mt-0.5 text-[12px] text-muted-foreground">{record.value}</p>
        ) : null}
      </div>
      {/* Lifetime bar — linear, information; paused with the timer on hover.
          Under reduce the keyframe is absent: static full-width bar. */}
      <span
        aria-hidden
        className={`toast-life absolute bottom-0 left-0 h-px w-full group-hover:[animation-play-state:paused] ${
          BAR_BY_KIND[record.kind]
        }`}
        style={{ "--toast-life-ms": `${LIFETIME_MS}ms` } as CSSProperties}
      />
    </div>
  );
}

/** Mount once (app shell). Renders the bottom-right stack. */
export function Toaster() {
  const items = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  if (items.length === 0) return null;
  return (
    <div
      aria-label="Notifications"
      className="pointer-events-none fixed bottom-4 right-4 z-[130] flex flex-col items-end gap-2"
    >
      {items.map((record) => (
        <div key={record.id} className="pointer-events-auto">
          <ToastCard record={record} />
        </div>
      ))}
    </div>
  );
}
