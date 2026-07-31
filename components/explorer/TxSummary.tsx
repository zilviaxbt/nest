import type { ReactNode } from "react";
import { ArrowRight, ChevronDown } from "lucide-react";
import type { TransferDto } from "@/lib/explorer/types";
import { humanizeTx, summarizeAssetLegs, type HumanizeTxInput } from "@/lib/explorer/humanize";
import { formatNative } from "@/lib/explorer/format";
import { cn } from "@/lib/utils";
import { AddressChip } from "./ui/AddressChip";
import { BlockAge } from "./ui/BlockAge";
import { StatusBadge } from "./ui/badges";

/**
 * Human-first transaction hero: the plain-English action is the headline, a
 * failure is never buried, and the from→to strip shows what the sender gave
 * and got. Sits ABOVE the visual flow graph; echoes its language (call/deploy
 * labels, in/out color semantics) without touching it.
 */
export interface TxSummaryProps {
  from: string;
  fromName?: string | null;
  to: string | null;
  toName?: string | null;
  createdContract?: string | null;
  methodName?: string | null;
  category?: string | null;
  /** Native value in wei. */
  value: string;
  /** Total fee in wei, when the receipt is indexed. */
  fee?: string | null;
  status: number | null;
  /** Indexed revert reason — optional, older backends omit it. */
  error?: string | null;
  ts: number;
  tokenTransfers: TransferDto[];
  nativeSymbol?: string;
}

function Endpoint({
  label,
  address,
  name,
  kind = "address",
}: {
  label: string;
  address: string | null;
  name?: string | null;
  kind?: "address" | "contract";
}) {
  return (
    <div className="flex shrink-0 items-center gap-2 rounded-lg border border-border/60 bg-background/40 px-3 py-2">
      <span className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">{label}</span>
      <AddressChip address={address} name={name} kind={kind} showCopy={false} />
    </div>
  );
}

function Metric({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="text-right">
      <dt className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 text-xs font-medium tabular-nums text-foreground">{children}</dd>
    </div>
  );
}

export function TxSummary(props: TxSummaryProps) {
  const nativeSymbol = props.nativeSymbol ?? "ETH";
  const input: HumanizeTxInput = {
    from: props.from,
    to: props.to,
    toName: props.toName,
    createdContract: props.createdContract,
    methodName: props.methodName,
    category: props.category,
    value: props.value,
    status: props.status,
    tokenTransfers: props.tokenTransfers,
    nativeSymbol,
  };
  const action = humanizeTx(input);
  const { legs, otherTransferCount } = summarizeAssetLegs(input);
  const failed = props.status === 0;
  const isDeploy = Boolean(props.createdContract);
  const counterparty = props.createdContract ?? props.to;
  const arrowLabel = isDeploy ? "deploys" : props.methodName ? `${props.methodName}()` : legs.length > 0 ? "transfer" : "calls";

  return (
    <section className="rounded-xl border border-border bg-card/50 p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
        <div className="min-w-0 flex-1 basis-64">
          <StatusBadge status={props.status} />
          {failed ? (
            <>
              <h2 className="mt-2 break-words text-lg font-semibold text-destructive sm:text-xl">
                Failed{props.error ? `: ${props.error}` : ""}
              </h2>
              <p className="mt-1 text-sm text-muted-foreground">
                {action.text} — it reverted, so no assets moved (the gas fee was still spent).
              </p>
            </>
          ) : (
            <h2 className="mt-2 break-words text-lg font-semibold text-foreground sm:text-xl">{action.text}</h2>
          )}
        </div>
        <dl className="flex shrink-0 items-start gap-5">
          <Metric label="Value">{formatNative(props.value, nativeSymbol, 5)}</Metric>
          <Metric label="Fee">{props.fee ? formatNative(props.fee, nativeSymbol, 8) : "—"}</Metric>
          <Metric label="Time">
            <BlockAge ts={props.ts} />
          </Metric>
        </dl>
      </div>

      {/* From → to strip: token amounts ride the arrow, colored by direction. */}
      <div className="mt-4 flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-3">
        <Endpoint label="From" address={props.from} name={props.fromName} />
        <div className="flex min-w-0 flex-1 flex-col items-stretch justify-center gap-1 px-1">
          {(legs.length > 0 || otherTransferCount > 0) && (
            <div className="flex flex-wrap items-center justify-center gap-1.5">
              {legs.map((leg) => (
                <span
                  key={`${leg.direction}-${leg.token ?? "native"}`}
                  title={leg.direction === "out" ? `Sender sent ${leg.amountText} ${leg.symbol}` : `Sender received ${leg.amountText} ${leg.symbol}`}
                  className={cn(
                    "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium tabular-nums ring-1",
                    leg.direction === "out"
                      ? "bg-red-500/10 text-red-400 ring-red-500/20"
                      : "bg-green-500/10 text-green-400 ring-green-500/20",
                  )}
                >
                  {leg.direction === "out" ? "−" : "+"}
                  {leg.amountText} {leg.symbol}
                </span>
              ))}
              {otherTransferCount > 0 && (
                <span
                  className="rounded-full bg-muted px-2 py-0.5 text-[11px] tabular-nums text-muted-foreground"
                  title="Transfers in this transaction that do not involve the sender — see the visual flow below"
                >
                  +{otherTransferCount} more transfer{otherTransferCount === 1 ? "" : "s"}
                </span>
              )}
            </div>
          )}
          <div className="flex w-full items-center" aria-hidden>
            <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", failed ? "bg-destructive/50" : "bg-border")} />
            <span
              className={cn(
                "h-px min-w-8 flex-1",
                failed ? "bg-destructive/40" : "bg-gradient-to-r from-border via-border to-primary/50",
              )}
            />
            <ArrowRight className={cn("-ml-1.5 h-4 w-4 shrink-0", failed ? "text-destructive/60" : "text-primary/70")} />
          </div>
          <span className="text-center font-mono text-[10px] text-muted-foreground">{arrowLabel}</span>
        </div>
        <Endpoint
          label={isDeploy ? "New contract" : "To"}
          address={counterparty}
          name={isDeploy ? null : props.toName}
          kind={isDeploy ? "contract" : "address"}
        />
      </div>
    </section>
  );
}

/**
 * Server-rendered collapsible section in the SectionCard idiom (native
 * <details>, no client JS). Used for progressive disclosure on detail pages:
 * everything stays present, the rarely-needed starts closed.
 */
export function CollapsibleCard({
  title,
  count,
  defaultOpen = false,
  children,
}: {
  title: string;
  count?: number;
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  return (
    <details open={defaultOpen} className="group overflow-hidden rounded-xl border border-border bg-card/50">
      <summary className="flex cursor-pointer list-none select-none items-center justify-between gap-2 px-4 py-3 transition-colors hover:bg-accent/40 [&::-webkit-details-marker]:hidden">
        <span className="flex items-center gap-2 text-sm font-semibold text-foreground">
          {title}
          {count != null && (
            <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-normal tabular-nums text-muted-foreground">
              {count}
            </span>
          )}
        </span>
        <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-180" />
      </summary>
      <div className="border-t border-border p-4">{children}</div>
    </details>
  );
}
