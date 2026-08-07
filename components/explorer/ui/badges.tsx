import { cn } from "@/lib/utils";
import type { EntityType, LabelDto, RiskLevel } from "@/lib/explorer/types";

const ENTITY_STYLES: Record<EntityType, { label: string; className: string }> = {
  WALLET: { label: "Wallet", className: "bg-blue-500/10 text-blue-400 ring-blue-500/30" },
  CONTRACT: { label: "Contract", className: "bg-purple-500/10 text-purple-400 ring-purple-500/30" },
  TOKEN: { label: "Token", className: "bg-purple-500/10 text-purple-300 ring-purple-500/30" },
  LIQUIDITY_POOL: { label: "LP", className: "bg-green-500/10 text-green-400 ring-green-500/30" },
  ROUTER: { label: "Router", className: "bg-orange-500/10 text-orange-400 ring-orange-500/30" },
  BRIDGE: { label: "Bridge", className: "bg-yellow-500/10 text-yellow-400 ring-yellow-500/30" },
  EXCHANGE: { label: "Exchange", className: "bg-orange-500/10 text-orange-300 ring-orange-500/30" },
  TREASURY: { label: "Treasury", className: "bg-cyan-500/10 text-cyan-400 ring-cyan-500/30" },
  DEPLOYER: { label: "Deployer", className: "bg-indigo-500/10 text-indigo-400 ring-indigo-500/30" },
  BURN: { label: "Burn", className: "bg-red-500/10 text-red-400 ring-red-500/30" },
  MULTISIG: { label: "Multisig", className: "bg-teal-500/10 text-teal-400 ring-teal-500/30" },
  PROXY: { label: "Proxy", className: "bg-fuchsia-500/10 text-fuchsia-400 ring-fuchsia-500/30" },
  IMPLEMENTATION: { label: "Implementation", className: "bg-fuchsia-500/10 text-fuchsia-300 ring-fuchsia-500/30" },
  FACTORY: { label: "Factory", className: "bg-pink-500/10 text-pink-400 ring-pink-500/30" },
  PROTOCOL: { label: "Protocol", className: "bg-sky-500/10 text-sky-400 ring-sky-500/30" },
  UNKNOWN: { label: "Unknown", className: "bg-muted text-muted-foreground ring-border" },
};

export function EntityBadge({ type, className }: { type: EntityType; className?: string }) {
  const s = ENTITY_STYLES[type] ?? ENTITY_STYLES.UNKNOWN;
  return (
    <span className={cn("inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ring-1", s.className, className)}>
      {s.label}
    </span>
  );
}

export function StatusBadge({ status }: { status: number | null | undefined }) {
  if (status == null) {
    // Amber + pulse: pending is a live, in-motion state — the muted gray it had
    // before read as "unknown". One primitive so the tx hero and every table
    // agree on what pending looks like.
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-yellow-500/10 px-2 py-0.5 text-[11px] font-medium text-yellow-400 ring-1 ring-yellow-500/30">
        <span className="h-1.5 w-1.5 motion-safe:animate-pulse rounded-full bg-yellow-400" />
        Pending
      </span>
    );
  }
  const ok = status === 1;
  return (
    <span className={cn(
      "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ring-1",
      ok ? "bg-success/10 text-success ring-success/30" : "bg-destructive/10 text-destructive ring-destructive/30",
    )}>
      <span className={cn("h-1.5 w-1.5 rounded-full", ok ? "bg-success" : "bg-destructive")} />
      {ok ? "Success" : "Failed"}
    </span>
  );
}

export function MethodBadge({ method, selector }: { method?: string | null; selector?: string | null }) {
  const text = method ?? selector ?? "—";
  return (
    <span className="inline-flex max-w-[160px] items-center truncate rounded bg-accent/60 px-1.5 py-0.5 font-mono text-[11px] text-accent-foreground ring-1 ring-border" title={method ?? selector ?? undefined}>
      {text}
    </span>
  );
}

const RISK_STYLES: Record<RiskLevel, string> = {
  LOW: "bg-success/10 text-success ring-success/30",
  MEDIUM: "bg-yellow-500/10 text-yellow-400 ring-yellow-500/30",
  HIGH: "bg-destructive/10 text-destructive ring-destructive/30",
  UNKNOWN: "bg-muted text-muted-foreground ring-border",
};

export function RiskBadge({ level }: { level: RiskLevel }) {
  if (level === "UNKNOWN") return null;
  return (
    <span className={cn("inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase ring-1", RISK_STYLES[level])}>
      {level} risk
    </span>
  );
}

export function LabelChip({ label }: { label: LabelDto }) {
  return (
    <span
      className="inline-flex items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-primary ring-1 ring-primary/20"
      title={label.evidence ? `${label.evidence} (${Math.round(label.confidence * 100)}%${label.source ? ` · ${label.source}` : ""})` : `${Math.round(label.confidence * 100)}% confidence${label.source ? ` · ${label.source}` : ""}`}
    >
      {label.name}
      {label.confidence < 0.6 && <span className="text-[9px] text-muted-foreground">?</span>}
    </span>
  );
}
