"use client";

/**
 * Deployer dossier client half: the record header (tier + counts + coverage),
 * the launch list with per-token judged status, and Follow — which creates
 * the EXISTING launch-deployer alert through the same CreateAlertDialog every
 * other surface uses (prefilled kind + wallet; no new alert machinery).
 *
 * Copy rules: counts lead, the tier only colors; a clean claim states its
 * coverage first; the criteria come from the DTO (stamped server-side, the
 * same constants the chips publish); behaviour-not-identity closes the page.
 */

import { useState } from "react";
import Link from "next/link";
import { CreateAlertDialog } from "@/components/alerts/CreateAlertDialog";
import { EM_DASH, formatTimeAgo } from "@/lib/format";
import { shortenAddress } from "@/lib/explorer/format";

export interface DeployerDossier {
  deployer: string;
  tier: "first-launch" | "established" | "mixed" | "high-risk";
  launches: number;
  active: number;
  inactive: number;
  collapsed: number;
  totalJudgeable: number;
  rawTotal: number;
  covered: boolean;
  criteria: {
    collapseDrawdownPct: number;
    collapseQuietDays: number;
    collapseMinLiquidityUsd: number;
    inactiveQuietDays: number;
    maturityDays: number;
  };
  items: Array<{
    token: string;
    symbol: string;
    name: string;
    pool: string;
    ts: number;
    txHash: string;
    source: string;
    launchpadName: string;
    status: "active" | "inactive" | "collapsed" | "young" | null;
    drawdownPct: number | null;
  }>;
}

const STATUS_TONE: Record<string, string> = {
  collapsed: "bg-heat/[0.12] text-heat",
  inactive: "bg-muted/40 text-muted-foreground",
  active: "bg-positive/[0.12] text-positive-text",
  young: "bg-muted/30 text-muted-foreground/70",
};

export function DeployerDossierClient({ dossier }: { dossier: DeployerDossier }) {
  const [followOpen, setFollowOpen] = useState(false);
  const c = dossier.criteria;
  const unjudged = Math.max(0, dossier.rawTotal - dossier.launches);

  return (
    <div data-surface="solid" className="page-enter space-y-4">
      {/* ── Header: the record, counts first ── */}
      <section className="space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h1 className="terminal-title text-foreground">Deployer record</h1>
            <p className="break-all font-mono text-[11px] text-muted-foreground">
              <Link href={`/explorer/address/${dossier.deployer}`} className="hover:text-foreground">
                {dossier.deployer}
              </Link>
            </p>
          </div>
          <button
            type="button"
            onClick={() => setFollowOpen(true)}
            className="inline-flex h-8 items-center rounded border border-border bg-secondary/50 px-3 text-[12px] font-medium text-foreground transition-colors duration-150 hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
            title="Alert me whenever this wallet launches a token (one of your 30 alert slots)"
          >
            Follow launches
          </button>
        </div>

        <p className="num text-[12px] text-foreground/90">
          {dossier.launches} judged launch{dossier.launches === 1 ? "" : "es"}:{" "}
          <span className={dossier.collapsed > 0 ? "text-heat" : undefined}>
            {dossier.collapsed} collapsed
          </span>
          {" · "}
          {dossier.active} active · {dossier.inactive} inactive
          {unjudged > 0 ? (
            <span className="text-muted-foreground/70"> · {unjudged} not yet judged</span>
          ) : null}
        </p>
        <p className="num text-[10px] text-muted-foreground/60">
          {dossier.covered
            ? `Complete record: all ${dossier.totalJudgeable} judgeable launches scored.`
            : `Scoring in progress: ${dossier.launches} of ${dossier.totalJudgeable} judgeable launches scored — collapse counts can only be undercounted here, never overcounted.`}
        </p>
      </section>

      {/* ── The launches, newest first, each with its judged outcome ── */}
      <section className="overflow-x-auto rounded border border-border bg-card">
        <table className="screener-table w-full text-[length:var(--table-fs)]">
          <thead>
            <tr className="border-b border-border">
              <th className="terminal-title h-8 px-2 text-left align-middle font-medium whitespace-nowrap">Token</th>
              <th className="terminal-title h-8 px-2 text-left align-middle font-medium whitespace-nowrap">Pad</th>
              <th className="terminal-title h-8 px-2 text-left align-middle font-medium whitespace-nowrap">Launched</th>
              <th className="terminal-title h-8 px-2 text-center align-middle font-medium whitespace-nowrap">Outcome</th>
              <th className="terminal-title h-8 px-2 text-right align-middle font-medium whitespace-nowrap">Drawdown</th>
              <th className="terminal-title h-8 px-2 text-right align-middle font-medium whitespace-nowrap">Receipt</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {dossier.items.map((l) => (
              <tr key={l.token} className="h-[var(--row-h)]">
                <td className="whitespace-nowrap px-2">
                  <Link href={`/pair/${l.pool}`} className="pair-label font-semibold text-foreground hover:text-primary">
                    ${l.symbol || shortenAddress(l.token, 6)}
                  </Link>
                </td>
                <td className="whitespace-nowrap px-2 font-mono text-[9px] uppercase tracking-[0.06em] text-muted-foreground">
                  {l.launchpadName || l.source}
                </td>
                <td className="num whitespace-nowrap px-2 text-muted-foreground">
                  {formatTimeAgo(l.ts * 1000, { minUnit: "m", maxUnit: "mo", invalid: EM_DASH })}
                </td>
                <td className="whitespace-nowrap px-2 text-center">
                  {l.status ? (
                    <span className={`rounded-full px-2 py-0.5 font-mono text-[9px] font-semibold uppercase ${STATUS_TONE[l.status] ?? ""}`}>
                      {l.status}
                    </span>
                  ) : (
                    <span className="text-muted-foreground/50" title="Not scored yet — the outcome job has not reached this token.">
                      {EM_DASH}
                    </span>
                  )}
                </td>
                <td className="num whitespace-nowrap px-2 text-right text-muted-foreground">
                  {l.drawdownPct != null ? `${Math.round(l.drawdownPct)}%` : EM_DASH}
                </td>
                <td className="num whitespace-nowrap px-2 text-right">
                  <Link
                    href={`/explorer/tx/${l.txHash}`}
                    className="text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                    title="The launch transaction"
                  >
                    tx ↗
                  </Link>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      {/* ── The criteria, from the DTO — never re-typed client-side ── */}
      <section className="space-y-1 rounded border border-border/60 bg-card/60 p-3">
        <p className="font-mono text-[9px] font-semibold uppercase tracking-[0.1em] text-muted-foreground/60">
          How outcomes are judged
        </p>
        <p className="text-[11px] leading-relaxed text-muted-foreground">
          Collapsed = price fell ≥{c.collapseDrawdownPct}% from its peak AND the token looks dead
          (no trades for {c.collapseQuietDays} days, or under ${c.collapseMinLiquidityUsd} of
          liquidity). Inactive = no trades for {c.inactiveQuietDays} days without a price collapse.
          Tokens under {c.maturityDays} days old count only once they collapse or outlive that
          window. A recorded collapse only re-judges after the token trades again.
        </p>
        <p className="text-[10px] leading-relaxed text-muted-foreground/70">
          A record of on-chain outcomes — not an identity or intent claim.
        </p>
      </section>

      {followOpen && (
        <CreateAlertDialog
          open={followOpen}
          onClose={() => setFollowOpen(false)}
          poolName={null}
          initialKind="launch-deployer"
          initialWallet={dossier.deployer}
        />
      )}
    </div>
  );
}
