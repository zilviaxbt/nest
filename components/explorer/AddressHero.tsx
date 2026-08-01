"use client";

import { useState, type ReactNode } from "react";
import Link from "next/link";
import { ChevronDown, ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";
import type { EntityType, LabelDto, RiskLevel } from "@/lib/explorer/types";
import type { PublicProfile } from "@/lib/profile/types";
import { formatBalanceEth, formatBalanceUsd } from "@/lib/explorer/balance-display";
import { shortenHash } from "@/lib/explorer/format";
import { EntityBadge, RiskBadge, LabelChip } from "./ui/badges";
import { BlockAge } from "./ui/BlockAge";
import { CopyButton } from "./ui/CopyButton";
import { AddressChip } from "./ui/AddressChip";
import { ProfileBadge } from "./ProfileBadge";
import { AddFriendButton } from "./AddFriendButton";
import { SendMessageButton } from "./SendMessageButton";

/** Contract-specific facts surfaced in the hero's third card. */
export interface AddressHeroContractFacts {
  creator: string | null;
  creationTx: string | null;
  isProxy: boolean;
  tokenStandard: string | null;
  verified: boolean;
}

export interface AddressHeroProps {
  nativeSymbol: string;
  /** Native balance in wei (string), as returned by the backend. */
  nativeBalance: string | null;
  /** USD value of the native balance; null/undefined when unpriced. */
  nativeUsd?: number | null;
  holdingsCount: number;
  /** Estimated USD total of priced holdings (lib/explorer/holdings). */
  holdingsUsd: number | null;
  transactionCount: number | null;
  uniqueCounterparties: number | null;
  createdContracts: number | null;
  firstSeenTs: number | null;
  lastSeenTs: number | null;
  entityType: EntityType;
  riskLevel?: RiskLevel;
  labels: LabelDto[];
  /** id of the element wrapping the page <Tabs>, for the holdings jump. */
  tabsId: string;
  contract?: AddressHeroContractFacts;
  /** Claimed social profile — turns the Profile card into the social identity. */
  profile?: PublicProfile | null;
}

/**
 * Etherscan-style overview hero for address/contract pages. Three cards under
 * the page title: the native balance (the number visitors come for — biggest
 * on the page, raw wei one click away), activity stats, and the consolidated
 * identity/provenance facts. Purely a re-hierarchization: everything shown
 * here also survives in the tabs below.
 */
export function AddressHero(props: AddressHeroProps) {
  const c = props.contract;
  return (
    <div className="grid gap-3 lg:grid-cols-3">
      <BalanceCard {...props} />

      <HeroCard label="Activity">
        <p className="text-xl font-semibold tabular-nums text-foreground">
          {props.transactionCount != null ? props.transactionCount.toLocaleString("en-US") : "—"}
          <span className="ml-1.5 text-xs font-normal text-muted-foreground">transactions</span>
        </p>
        <dl className="mt-2.5 space-y-1.5">
          <HeroRow label="Counterparties">
            {props.uniqueCounterparties != null ? props.uniqueCounterparties.toLocaleString("en-US") : "—"}
          </HeroRow>
          <HeroRow label="Contracts created">
            {props.createdContracts != null ? props.createdContracts.toLocaleString("en-US") : "—"}
          </HeroRow>
          {/* No static timestamp hint: BlockAge follows the global age⇄absolute
              toggle and its tooltip always carries the other representation —
              a fixed hint duplicated the value whenever absolute mode was on. */}
          <HeroRow label="First seen">
            {props.firstSeenTs ? <BlockAge ts={props.firstSeenTs} /> : "—"}
          </HeroRow>
          <HeroRow label="Last active">{props.lastSeenTs ? <BlockAge ts={props.lastSeenTs} /> : "—"}</HeroRow>
        </dl>
      </HeroCard>

      <HeroCard label={c ? "Contract" : "Profile"}>
        {/* Claimed wallets lead with the social identity; entity/risk badges
            move beneath it. Contracts keep the provenance card unchanged. */}
        {!c && props.profile && (
          <>
            <ProfileBadge profile={props.profile} className="mb-3" />
            {/* Visitor→owner social actions. The claimed wallet address rides
                on the profile itself, so the hero's prop contract is untouched.
                "Send message" ignores friend state by design — non-friend
                messages land in the recipient's message requests. */}
            <div className="mb-3 flex flex-wrap items-start gap-2">
              <AddFriendButton profileAddress={props.profile.address} />
              <SendMessageButton profileAddress={props.profile.address} />
            </div>
          </>
        )}
        <div className="flex flex-wrap items-center gap-1.5">
          <EntityBadge type={props.entityType} />
          {props.riskLevel && <RiskBadge level={props.riskLevel} />}
          {c?.isProxy && (
            <span className="rounded-full bg-fuchsia-500/10 px-2 py-0.5 text-[10px] font-semibold uppercase text-fuchsia-400 ring-1 ring-fuchsia-500/30">
              Proxy
            </span>
          )}
          {c && (
            <span
              className={cn(
                "rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase ring-1",
                c.verified
                  ? "bg-success/10 text-success ring-success/30"
                  : "bg-yellow-500/10 text-yellow-400 ring-yellow-500/30",
              )}
              title={c.verified ? "Verified source code" : "No verified source code for this contract"}
            >
              {c.verified ? "Verified" : "Unverified"}
            </span>
          )}
          {c?.tokenStandard && (
            <span className="rounded-full bg-purple-500/10 px-2 py-0.5 text-[10px] font-semibold uppercase text-purple-400 ring-1 ring-purple-500/30">
              {c.tokenStandard}
            </span>
          )}
        </div>
        {props.labels.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-1.5">
            {props.labels.map((l) => (
              <LabelChip key={l.name} label={l} />
            ))}
          </div>
        )}
        {c ? (
          <dl className="mt-2.5 space-y-1.5">
            <HeroRow label="Creator">
              {c.creator ? <AddressChip address={c.creator} showCopy={false} /> : "—"}
            </HeroRow>
            <HeroRow label="Creation tx">
              {c.creationTx ? (
                <Link href={`/explorer/tx/${c.creationTx}`} className="font-mono text-primary hover:underline">
                  {shortenHash(c.creationTx)}
                </Link>
              ) : (
                "—"
              )}
            </HeroRow>
          </dl>
        ) : (
          !props.profile && (
            <>
              {props.labels.length === 0 && (
                <p className="mt-2.5 text-xs text-muted-foreground">
                  No labels for this address yet. Labels appear as the indexer classifies on-chain behavior.
                </p>
              )}
              {/* Only wallets can claim (a claim is a wallet signature) — don't
                  invite routers/pools/tokens viewed via the address page. */}
              {(props.entityType === "WALLET" || props.entityType === "UNKNOWN") && (
                <p className="mt-2.5 text-xs text-muted-foreground">
                  Is this your wallet?{" "}
                  <Link href="/social" className="text-primary hover:underline">
                    Claim your profile in Social
                  </Link>
                </p>
              )}
            </>
          )
        )}
      </HeroCard>
    </div>
  );
}

/** The top-left card: the balance is the biggest number on the page. */
function BalanceCard({
  nativeSymbol,
  nativeBalance,
  nativeUsd,
  holdingsCount,
  holdingsUsd,
  tabsId,
}: AddressHeroProps) {
  const [showWei, setShowWei] = useState(false);
  return (
    <HeroCard label={`${nativeSymbol} balance`}>
      {nativeBalance != null ? (
        <button
          type="button"
          onClick={() => setShowWei((v) => !v)}
          aria-expanded={showWei}
          title={showWei ? "Hide raw wei balance" : "Show raw wei balance"}
          className="group -mx-1.5 -my-1 flex items-baseline gap-1.5 rounded-lg px-1.5 py-1 text-left transition-colors hover:bg-accent/40"
        >
          <span className="break-all text-3xl font-bold leading-tight tabular-nums text-foreground">
            {formatBalanceEth(nativeBalance)}
          </span>
          <span className="text-sm font-semibold text-muted-foreground">{nativeSymbol}</span>
          <ChevronDown
            className={cn(
              "h-3.5 w-3.5 shrink-0 self-center text-muted-foreground/70 transition-transform group-hover:text-foreground",
              showWei && "rotate-180",
            )}
          />
        </button>
      ) : (
        <p className="text-3xl font-bold leading-tight text-muted-foreground">—</p>
      )}
      <p className="mt-0.5 text-sm tabular-nums text-muted-foreground" title="USD value at the current native price">
        {formatBalanceUsd(nativeUsd)}
      </p>
      {showWei && nativeBalance != null && (
        <div className="mt-2 flex items-center gap-1.5 rounded-lg border border-border/60 bg-background/40 px-2 py-1.5">
          <span className="shrink-0 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">Wei</span>
          <span className="min-w-0 flex-1 break-all font-mono text-xs text-foreground">{nativeBalance}</span>
          <CopyButton value={nativeBalance} label="Copy wei balance" />
        </div>
      )}
      <button
        type="button"
        onClick={() => jumpToTab(tabsId, "holdings")}
        title="View token holdings"
        className="group mt-3 flex w-full items-center justify-between gap-2 rounded-lg border border-border/60 bg-background/40 px-2.5 py-2 text-left text-sm transition-colors hover:border-primary/40 hover:bg-accent/40"
      >
        <span className="text-muted-foreground">
          Token holdings:{" "}
          <span className="font-medium tabular-nums text-foreground">
            {holdingsCount.toLocaleString("en-US")} token{holdingsCount === 1 ? "" : "s"}
          </span>
          {holdingsUsd != null && (
            <>
              {" · "}
              <span className="font-medium tabular-nums text-foreground">~{formatBalanceUsd(holdingsUsd)}</span>
            </>
          )}
        </span>
        <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:text-primary" />
      </button>
    </HeroCard>
  );
}

/**
 * Activate the tab with the given id inside the wrapper with id `tabsId`, then
 * scroll it into view. The Tabs switcher is client-state only, so the hero
 * drives it through its rendered buttons — instant, no navigation. Targeted by
 * the data-tab-id contract on Tabs buttons, not by visible label text, so a
 * copy change cannot silently break the jump.
 */
function jumpToTab(tabsId: string, tabId: string) {
  const host = document.getElementById(tabsId);
  if (!host) return;
  const target = host.querySelector<HTMLButtonElement>(`[data-tab-id="${tabId}"]`);
  target?.click();
  host.scrollIntoView({ behavior: "smooth", block: "start" });
}

function HeroCard({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="rounded-xl border border-border bg-card/50 p-4">
      <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{label}</p>
      <div className="mt-2">{children}</div>
    </div>
  );
}

function HeroRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <dt className="shrink-0 text-xs text-muted-foreground">{label}</dt>
      <dd className="min-w-0 text-right text-sm tabular-nums text-foreground">{children}</dd>
    </div>
  );
}
