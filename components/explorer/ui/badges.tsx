import { cn } from "@/lib/utils";
import type { EntityType, LabelDto, RiskLevel } from "@/lib/explorer/types";

/**
 * Explorer badges — Aurora Wave 4 chip grammar (docs/AURORA.md → "Component
 * grammar" CHIPS): h-6 px-2 rounded hairline chips, mono 11px, tokens only.
 * Entity types are furniture metadata, so they all speak the one neutral chip
 * voice — categorical rainbow chips were raw-palette debt. State colors come
 * exclusively from the UI-state tier (--success/--destructive) plus --heat
 * for attention states (the sanctioned risk-chip hue); direction/market hues
 * never appear here. Status dots are static egg-dot instruments — liveness is
 * proven by data-age ticks, never by pulsing.
 */

const CHIP =
  "inline-flex h-6 items-center gap-1.5 whitespace-nowrap rounded border px-2 font-mono text-[11px]";
const CHIP_NEUTRAL = "border-border bg-card/60 text-muted-foreground";
const CHIP_SUCCESS = "border-success/30 bg-success/10 text-success";
const CHIP_DESTRUCTIVE = "border-destructive/30 bg-destructive/10 text-destructive";
const CHIP_HEAT = "border-heat/30 bg-heat/[0.12] text-heat";

const ENTITY_LABELS: Record<EntityType, string> = {
  WALLET: "Wallet",
  CONTRACT: "Contract",
  TOKEN: "Token",
  LIQUIDITY_POOL: "LP",
  ROUTER: "Router",
  BRIDGE: "Bridge",
  EXCHANGE: "Exchange",
  TREASURY: "Treasury",
  DEPLOYER: "Deployer",
  BURN: "Burn",
  MULTISIG: "Multisig",
  PROXY: "Proxy",
  IMPLEMENTATION: "Implementation",
  FACTORY: "Factory",
  PROTOCOL: "Protocol",
  UNKNOWN: "Unknown",
};

export function EntityBadge({ type, className }: { type: EntityType; className?: string }) {
  const label = ENTITY_LABELS[type] ?? ENTITY_LABELS.UNKNOWN;
  return <span className={cn(CHIP, CHIP_NEUTRAL, className)}>{label}</span>;
}

export function StatusBadge({ status }: { status: number | null | undefined }) {
  if (status == null) {
    // Pending is a live, in-motion state — the ember attention voice, with a
    // static egg-dot. Nothing pulses; the surrounding data-age ticks carry
    // the liveness proof.
    return (
      <span className={cn(CHIP, CHIP_HEAT)}>
        <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-heat" />
        Pending
      </span>
    );
  }
  const ok = status === 1;
  return (
    <span className={cn(CHIP, ok ? CHIP_SUCCESS : CHIP_DESTRUCTIVE)}>
      <span aria-hidden className={cn("h-1.5 w-1.5 rounded-full", ok ? "bg-success" : "bg-destructive")} />
      {ok ? "Success" : "Failed"}
    </span>
  );
}

export function MethodBadge({ method, selector }: { method?: string | null; selector?: string | null }) {
  const text = method ?? selector ?? "—";
  return (
    <span
      className={cn(CHIP, CHIP_NEUTRAL, "max-w-[160px]")}
      title={method ?? selector ?? undefined}
    >
      <span className="truncate">{text}</span>
    </span>
  );
}

const RISK_STYLES: Record<RiskLevel, string> = {
  LOW: CHIP_SUCCESS,
  MEDIUM: CHIP_HEAT,
  HIGH: CHIP_DESTRUCTIVE,
  UNKNOWN: CHIP_NEUTRAL,
};

const RISK_LABELS: Record<RiskLevel, string> = {
  LOW: "Low risk",
  MEDIUM: "Medium risk",
  HIGH: "High risk",
  UNKNOWN: "Unknown risk",
};

export function RiskBadge({ level }: { level: RiskLevel }) {
  if (level === "UNKNOWN") return null;
  return <span className={cn(CHIP, RISK_STYLES[level])}>{RISK_LABELS[level]}</span>;
}

export function LabelChip({ label }: { label: LabelDto }) {
  return (
    <span
      className={cn(CHIP, "border-primary/20 bg-primary/10 text-primary")}
      title={label.evidence ? `${label.evidence} (${Math.round(label.confidence * 100)}%${label.source ? ` · ${label.source}` : ""})` : `${Math.round(label.confidence * 100)}% confidence${label.source ? ` · ${label.source}` : ""}`}
    >
      {label.name}
      {label.confidence < 0.6 && <span className="text-[9px] text-muted-foreground">?</span>}
    </span>
  );
}
