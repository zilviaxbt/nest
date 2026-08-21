import Image from "next/image";
import Link from "next/link";
import type { ReactNode } from "react";
import { NestWordmark } from "@/components/brand/NestWordmark";
import { EggDot, EggGlyph } from "@/components/landing/NestMark";
import { LiveFeedPanel } from "@/components/landing/LiveFeedPanel";
import { MapsDeckDemo } from "@/components/landing/MapsDeckDemo";
import { NestDeckDemo } from "@/components/landing/NestDeckDemo";
import { SwapDeckDemo } from "@/components/landing/SwapDeckDemo";
import { BLOCKS, FEED_ROWS } from "@/components/landing/deck-data";

/* ── Shared panel chrome ─────────────────────────────────────────────── */

const PANEL_BASE =
  "group flex min-h-0 min-w-0 flex-col overflow-hidden rounded-lg border " +
  "motion-safe:animate-[landing-fade-up_0.5s_ease-out_both]";

const DATA_PANEL =
  "border-border bg-card/80 transition-colors duration-200 hover:border-primary/40 " +
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary " +
  "focus-visible:ring-offset-2 focus-visible:ring-offset-background";

function PanelTitleBar({
  title,
  right,
}: {
  title: string;
  right?: ReactNode;
}) {
  return (
    <div className="flex h-7 shrink-0 items-center justify-between gap-2 border-b border-border px-2.5 font-mono text-[10px] uppercase tracking-widest text-muted-foreground">
      <span className="truncate transition-colors group-hover:text-primary">
        {title}
      </span>
      {right ?? <EggDot />}
    </div>
  );
}

function DataPanel({
  title,
  titleRight,
  href,
  ariaLabel,
  className = "",
  delayMs,
  children,
}: {
  title: string;
  titleRight?: ReactNode;
  href: string;
  ariaLabel: string;
  className?: string;
  delayMs: number;
  children: ReactNode;
}) {
  return (
    <Link
      href={href}
      aria-label={ariaLabel}
      className={`${PANEL_BASE} ${DATA_PANEL} ${className}`}
      style={{ animationDelay: `${delayMs}ms` }}
    >
      <PanelTitleBar title={title} right={titleRight} />
      {children}
    </Link>
  );
}

/* ── Explorer panel ──────────────────────────────────────────────────── */

function ExplorerBody() {
  return (
    <div className="flex min-h-0 flex-1 items-stretch gap-1.5 p-1.5">
      {BLOCKS.map((b) => (
        // Newest block carries the platform's one selection gesture — the
        // machined inset heat edge (Wave 6 surgical move 4) — over the
        // selection tint; the border stays a hairline.
        <div
          key={b.num}
          className={`flex min-w-0 flex-1 flex-col justify-center rounded-md border px-2 py-1 ${
            b.newest
              ? "heat-edge-primary border-border bg-primary/10"
              : "border-border bg-secondary/40"
          }`}
        >
          <p
            className={`truncate font-mono text-[10px] font-medium ${
              b.newest ? "text-primary" : "text-foreground"
            }`}
          >
            {b.num}
          </p>
          <p className="truncate font-mono text-[9px] text-muted-foreground">
            {b.tx} · {b.age}
          </p>
        </div>
      ))}
    </div>
  );
}

/* ── Headline panel ──────────────────────────────────────────────────── */

function HeadlinePanel() {
  return (
    <div
      className={`${PANEL_BASE} relative border-primary/25 bg-card shadow-[0_0_60px_-20px_hsl(var(--primary)/0.25)] lg:col-start-1 lg:col-span-5 lg:row-start-3 lg:row-span-5`}
    >
      <PanelTitleBar
        title="NEST OS — ALL MODULES LIVE"
        right={
          <span aria-hidden className="flex items-center gap-1">
            {Array.from({ length: 6 }, (_, i) => (
              <EggDot key={i} className="h-2 w-1.5 text-[hsl(var(--success)/0.9)]" />
            ))}
          </span>
        }
      />
      <div className="flex flex-1 flex-col justify-center p-5 xl:p-6">
        <p className="flex items-center gap-2 font-mono text-[11px] tracking-[0.18em] text-primary">
          <EggGlyph className="h-3 w-2.5 shrink-0" />
          <span className="min-w-0">
            BECAUSE SOMETIMES YOU SHOULD KEEP ALL YOUR EGGS IN ONE BASKET
          </span>
        </p>
        {/* The landing hero headline — a leash-enumerated Clash Display
            surface (docs/AURORA.md → Typography: "64 landing hero, Clash
            600, tracking-tight"); this file is allowlisted in
            scripts/aurora-lint.mjs gate 5. The gradient stays. */}
        <div className="mt-4 flex items-center justify-between gap-4 xl:gap-5">
          <h1 className="min-w-0 font-display text-[40px] font-semibold leading-[1.15] tracking-tight text-foreground xl:text-[64px]">
            <span className="block">Every egg.</span>
            <span className="landing-gradient-text block">One basket.</span>
            <span className="block">On purpose.</span>
          </h1>
          {/* The full lockup as the headline's counterweight — mark over
              wordmark, the same stacking the logo file itself uses, so the
              claim and the brand read as one unit. Decorative: the rail above
              already carries the home link and the accessible name, and the
              headline beside it is the section's actual heading.

              shrink-0 keeps the h1 from stealing its width; the h1 takes
              min-w-0 so a squeezed column shrinks the HEADING rather than
              overflowing the panel's clip. Hidden below sm, where the column
              is too narrow to seat both without the claim wrapping. */}
          <div
            aria-hidden
            className="hidden shrink-0 flex-col items-center gap-1 sm:flex"
          >
            {/* Proportions are the logo file's own, not eyeballed: in the
                lockup the wordmark is 173px tall against a 675px mark (0.256)
                and clears it by 19px (0.028). Hence h-24/h-6 and h-28/h-7 with
                a 4px gap — scaling the pair while holding that ratio.

                Size ceiling is the COLUMN, measured not guessed: the row is
                523px at 1440, the headline needs 370px to keep "One basket."
                on one line, and the gap takes 20px — so the mark cannot pass
                ~128px without the h1 (min-w-0) compressing and wrapping. 112px
                leaves 25px of slack for font-metric drift. */}
            {/* next/image, not the raw <img> the rails use: at 112px the
                128px-native asset resamples soft on a 2x display, and the
                1024px master is 914KB — so the optimizer draws from the master
                and emits a DPR-aware WebP instead of shipping it. Same ruling
                as OneBasketCta. */}
            <Image
              src="/brand/nest-glyph.png"
              alt=""
              width={112}
              height={112}
              className="h-24 w-24 max-w-none xl:h-28 xl:w-28"
            />
            <NestWordmark className="text-[32px] text-foreground xl:text-[37px]" />
          </div>
        </div>
        <p className="mt-4 max-w-md text-sm leading-relaxed text-muted-foreground xl:text-[15px]">
          Screener, swap, explorer, wallet maps, portfolio, live feed — the
          entire on-chain stack for Robinhood Chain + EVM, running in one
          window. Stop tabbing. Start seeing.
        </p>
        {/* Button grammar, lg size (h-11 px-6 text-[14px]); the primary keeps
            .landing-cta-primary — the documented marketing-only shadow
            exception (globals.css). */}
        <div className="mt-6 flex flex-wrap items-center gap-3">
          <Link
            href="/screener"
            className="landing-cta-primary inline-flex h-11 items-center justify-center rounded px-6 text-[14px] font-semibold text-primary-foreground active:translate-y-px focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-2 focus-visible:ring-offset-background"
          >
            Open app →
          </Link>
          <Link
            href="/explorer"
            className="inline-flex h-11 items-center justify-center rounded border border-border bg-secondary/50 px-6 text-[14px] font-semibold text-foreground transition-colors duration-150 hover:bg-secondary active:translate-y-px focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-2 focus-visible:ring-offset-background"
          >
            Watch the chain live
          </Link>
        </div>
        <p className="mt-4 font-mono text-[10px] tracking-widest text-muted-foreground">
          NO INSTALL · NO SIGNUP TO LOOK AROUND
        </p>
      </div>
    </div>
  );
}

/* ── The deck ────────────────────────────────────────────────────────── */

/**
 * Full-viewport six-panel command deck. Every module is visibly running;
 * the headline is embedded as the seventh panel. RSC except LiveFeedPanel.
 */
export function CommandDeckHero() {
  return (
    <section className="relative overflow-hidden border-b border-border">
      <div aria-hidden className="pointer-events-none absolute inset-0">
        <div
          className="absolute inset-0"
          style={{
            backgroundImage:
              "linear-gradient(hsl(var(--border)/0.35) 1px, transparent 1px), linear-gradient(90deg, hsl(var(--border)/0.35) 1px, transparent 1px)",
            backgroundSize: "96px 48px",
          }}
        />
        <div className="absolute left-[-6%] top-[26%] h-[560px] w-[560px] rounded-full bg-primary/10 blur-[120px]" />
      </div>

      <div className="relative z-10 flex flex-col gap-2 p-2 lg:grid lg:h-[calc(100svh-5.75rem)] lg:max-h-[880px] lg:min-h-[640px] lg:grid-cols-12 lg:grid-rows-[repeat(8,minmax(0,1fr))] lg:gap-2 lg:p-3">
        <HeadlinePanel />

        <DataPanel
          title="NEST MAPS — CONTRACT ADDRESS"
          href="/nestmaps"
          ariaLabel="Open Nest Maps — wallet relationship bubblemaps"
          delayMs={120}
          className="lg:col-start-1 lg:col-span-5 lg:row-start-1 lg:row-span-2"
        >
          <MapsDeckDemo />
        </DataPanel>

        <DataPanel
          title="MY NEST — MODULAR DASHBOARD"
          href="/my-nest"
          ariaLabel="Open My Nest — your modular, resizable dashboard"
          delayMs={60}
          className="lg:col-start-6 lg:col-span-7 lg:row-start-1 lg:row-span-5"
        >
          <NestDeckDemo />
        </DataPanel>

        {/* No pulsing egg-dot here anymore (the owner's law; Wave 6 burned
            the aurora-lint pulse allowlist down to zero) — the title bar's
            default static EggDot stands, and the cycling feed rows below
            ARE the liveness proof. */}
        <DataPanel
          title="LIVE FEED"
          href="/social"
          ariaLabel="Open the social live feed"
          delayMs={240}
          className="lg:col-start-6 lg:col-span-3 lg:row-start-6 lg:row-span-3"
        >
          <LiveFeedPanel rows={FEED_ROWS} />
        </DataPanel>

        <DataPanel
          title="SWAP — ROUTE SIM"
          href="/swap"
          ariaLabel="Open the swap"
          delayMs={180}
          className="lg:col-start-9 lg:col-span-4 lg:row-start-6 lg:row-span-3"
        >
          <SwapDeckDemo />
        </DataPanel>

        <DataPanel
          title="EXPLORER — LATEST BLOCKS"
          href="/explorer"
          ariaLabel="Open the block explorer"
          delayMs={300}
          className="hidden lg:flex lg:col-start-1 lg:col-span-5 lg:row-start-8 lg:row-span-1"
        >
          <ExplorerBody />
        </DataPanel>
      </div>
    </section>
  );
}
