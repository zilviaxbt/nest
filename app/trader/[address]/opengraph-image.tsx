import { ImageResponse } from "next/og";

import { env } from "@/lib/env";
import { nestApiHeaders } from "@/lib/http/nest-api";
import { getProfiles } from "@/lib/profile/store";

/**
 * The share card image — what Discord/X/Telegram render when a trader link is
 * pasted. This IS mandate #3's growth loop: the screenshot that carries
 * "verified on-chain" into other people's feeds, with a number that a
 * receipts page stands behind one click away.
 *
 * Same honesty as everywhere: realized PnL only, coverage shown when partial,
 * and a wallet with no history renders an honest empty card rather than a
 * fabricated flex.
 */

export const runtime = "nodejs";
export const revalidate = 60;
export const alt = "Verified on-chain trading record on Nest";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;

function compactUsd(n: number): string {
  const abs = Math.abs(n);
  const fmt = (v: number, s: string) =>
    `$${v >= 100 ? Math.round(v) : v.toFixed(1).replace(/\.0$/, "")}${s}`;
  if (abs >= 1e9) return fmt(abs / 1e9, "B");
  if (abs >= 1e6) return fmt(abs / 1e6, "M");
  if (abs >= 1e3) return fmt(abs / 1e3, "K");
  return `$${abs.toFixed(abs >= 100 ? 0 : 2)}`;
}

export default async function TraderOgImage({
  params,
}: {
  params: Promise<{ address: string }>;
}) {
  const { address: raw } = await params;
  const address = ADDR_RE.test(raw) ? raw.toLowerCase() : null;

  let name = address ? `${address.slice(0, 6)}…${address.slice(-4)}` : "Unknown wallet";
  let unavailable = false;
  let pnl: number | null = null;
  let winPct: string | null = null;
  let volume: string | null = null;
  let trades: string | null = null;

  if (address) {
    try {
      const [res, profiles] = await Promise.all([
        fetch(`${env.NEST_API_URL}/traders/${address}/pnl?limit=1`, {
          headers: { accept: "application/json", ...nestApiHeaders() },
          next: { revalidate: 60 },
        }),
        getProfiles([address]),
      ]);
      const display = profiles.get(address)?.displayName;
      if (display) name = display;
      if (!res.ok) unavailable = true;
      if (res.ok) {
        const data = (await res.json()) as {
          totals: {
            realizedPnl: number;
            volumeUsd: number;
            tradeCount: number;
            winTokens: number;
            lossTokens: number;
          };
        };
        if (data.totals.tradeCount > 0) {
          pnl = data.totals.realizedPnl;
          const decided = data.totals.winTokens + data.totals.lossTokens;
          winPct = decided > 0 ? `${Math.round((data.totals.winTokens / decided) * 100)}%` : null;
          volume = compactUsd(data.totals.volumeUsd);
          trades = data.totals.tradeCount.toLocaleString("en-US");
        }
      }
    } catch {
      // Failure is "unavailable", never "no history" — that would be a lie
      // about a real trader, cached by every crawler that fetched during a blip.
      unavailable = true;
    }
  }

  const pnlText = unavailable
    ? "Record unavailable"
    : pnl === null
      ? "No indexed history"
      : `${pnl >= 0 ? "+" : "−"}${compactUsd(pnl)}`;
  const pnlColor = pnl === null ? "#8a8f98" : pnl >= 0 ? "#4ade80" : "#f87171";

  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          background: "#0a0b0d",
          padding: "56px 64px",
          fontFamily: "sans-serif",
        }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <div
            style={{
              display: "flex",
              fontSize: 26,
              letterSpacing: "0.18em",
              color: "#8a8f98",
              textTransform: "uppercase",
            }}
          >
            NEST · Verified on-chain
          </div>
          <div style={{ display: "flex", fontSize: 24, color: "#565b64" }}>
            robinhood chain
          </div>
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <div
            style={{
              display: "flex",
              fontSize: 44,
              fontWeight: 700,
              color: "#e7e9ec",
              maxWidth: 1000,
              overflow: "hidden",
            }}
          >
            {name}
          </div>
          <div style={{ display: "flex", fontSize: 108, fontWeight: 800, color: pnlColor }}>
            {pnlText}
          </div>
          <div style={{ display: "flex", fontSize: 26, color: "#8a8f98" }}>
            all-time realized PnL · every number has a receipt
          </div>
        </div>

        <div style={{ display: "flex", gap: 56 }}>
          {[
            ["Tokens up", winPct ?? "—"],
            ["Volume", volume ?? "—"],
            ["Trades", trades ?? "—"],
          ].map(([label, value]) => (
            <div key={label} style={{ display: "flex", flexDirection: "column", gap: 2 }}>
              <div
                style={{
                  display: "flex",
                  fontSize: 22,
                  color: "#565b64",
                  textTransform: "uppercase",
                  letterSpacing: "0.12em",
                }}
              >
                {label}
              </div>
              <div style={{ display: "flex", fontSize: 40, fontWeight: 700, color: "#e7e9ec" }}>
                {value}
              </div>
            </div>
          ))}
        </div>
      </div>
    ),
    {
      ...size,
      // Override next/og's immutable year-long default: a PnL card must be
      // allowed to move, and an "unavailable" render must not be pinned into
      // every crawler cache for a year.
      headers: {
        "cache-control": unavailable
          ? "public, max-age=30"
          : "public, max-age=300, s-maxage=300, stale-while-revalidate=600",
      },
    },
  );
}
