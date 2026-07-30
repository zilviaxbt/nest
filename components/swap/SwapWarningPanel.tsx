"use client";

import type { SwapWarning } from "@/lib/swap/types";

const SEVERITY_STYLES: Record<SwapWarning["severity"], string> = {
  INFO: "border-border bg-muted/30 text-muted-foreground",
  WARNING: "border-primary/40 bg-primary/10 text-primary",
  DANGER: "border-destructive/50 bg-destructive/10 text-destructive",
};

const SEVERITY_ICON: Record<SwapWarning["severity"], string> = {
  INFO: "i",
  WARNING: "!",
  DANGER: "✕",
};

interface Props {
  warnings: SwapWarning[];
  acknowledged: Record<string, boolean>;
  onAcknowledge: (code: string, value: boolean) => void;
}

/** Renders normalized warnings; DANGER warnings require explicit acknowledgement. */
export function SwapWarningPanel({ warnings, acknowledged, onAcknowledge }: Props) {
  if (!warnings.length) return null;
  return (
    <div className="space-y-2">
      {warnings.map((w) => (
        <div key={w.code} className={`rounded-lg border p-2.5 ${SEVERITY_STYLES[w.severity]}`}>
          <div className="flex items-start gap-2">
            <span
              aria-hidden
              className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border text-[10px] font-bold"
            >
              {SEVERITY_ICON[w.severity]}
            </span>
            <div className="flex-1">
              <p className="text-[11px] font-semibold">{w.title}</p>
              <p className="text-[11px] opacity-90">{w.message}</p>
              {w.requiresAcknowledgement ? (
                <label className="mt-1.5 flex cursor-pointer items-center gap-1.5 text-[11px]">
                  <input
                    type="checkbox"
                    checked={Boolean(acknowledged[w.code])}
                    onChange={(e) => onAcknowledge(w.code, e.target.checked)}
                    className="h-3 w-3 accent-current"
                  />
                  <span>I understand and want to proceed</span>
                </label>
              ) : null}
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}
