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
    <div className="flex shrink-0 items-center gap-2 rounded border border-border/60 bg-background/40 px-3 py-2">
      <span className="terminal-title">{label}</span>
      <AddressChip address={address} name={name} kind={kind} showCopy={false} />
    </div>
  );
}

function Metric({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="text-right">
      <dt className="terminal-title">{label}</dt>
      <dd className="num mt-0.5 text-[12px] font-medium text-foreground">{children}</dd>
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
    <section className="rounded border border-border bg-card p-4 sm:p-5">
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
              {/* Direction chips speak the market ladder's chip step — sign
                  always present, -text tier for the small type. */}
              {legs.map((leg) => (
                <span
                  key={`${leg.direction}-${leg.token ?? "native"}`}
                  title={leg.direction === "out" ? `Sender sent ${leg.amountText} ${leg.symbol}` : `Sender received ${leg.amountText} ${leg.symbol}`}
                  className={cn(
                    "num inline-flex h-6 items-center gap-1 rounded border px-2 text-[11px]",
                    leg.direction === "out"
                      ? "border-negative/25 bg-negative/[0.12] text-negative-text"
                      : "border-positive/25 bg-positive/[0.12] text-positive-text",
                  )}
                >
                  {leg.direction === "out" ? "−" : "+"}
                  {leg.amountText} {leg.symbol}
                </span>
              ))}
              {otherTransferCount > 0 && (
                <span
                  className="num inline-flex h-6 items-center rounded border border-border bg-card/60 px-2 text-[11px] text-muted-foreground"
                  title="Transfers in this transaction that do not involve the sender — see the visual flow below"
                >
                  +{otherTransferCount} more transfer{otherTransferCount === 1 ? "" : "s"}
                </span>
              )}
            </div>
          )}
          <div className="flex w-full items-center" aria-hidden>
            <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", failed ? "bg-destructive/50" : "bg-border")} />
            <span className={cn("h-px min-w-8 flex-1", failed ? "bg-destructive/40" : "bg-border")} />
            <ArrowRight className={cn("-ml-1.5 h-4 w-4 shrink-0", failed ? "text-destructive/60" : "text-muted-foreground")} />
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
    <details open={defaultOpen} className="group overflow-hidden rounded border border-border bg-card">
      <summary className="flex min-h-9 cursor-pointer list-none select-none items-center justify-between gap-3 px-3 py-1.5 transition-colors duration-150 hover:bg-accent/50 [&::-webkit-details-marker]:hidden">
        <span className="flex items-center gap-2">
          <span className="terminal-title">{title}</span>
          {count != null && (
            <span className="num rounded border border-border bg-card/60 px-1 text-[10px] text-muted-foreground">
              {count}
            </span>
          )}
        </span>
        <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground transition-transform duration-150 group-open:rotate-180" />
      </summary>
      <div className="border-t border-border p-3">{children}</div>
    </details>
  );
}
