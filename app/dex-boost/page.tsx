import { PageHeader } from "@/components/layout/PageHeader";

export const metadata = {
  title: "DEX Boost | Nest",
  description:
    "Boost your token's visibility on Nest DEX Screener. Promote your project to thousands of active traders.",
};

const premiumSymbol =
  process.env.NEXT_PUBLIC_PREMIUM_TOKEN_SYMBOL || "NEST";

/**
 * DEX Boost — Aurora Wave 5 EARN surface (docs/AURORA.md → Rollout waves).
 * Grammar pass: Earn breadcrumb, solid surface, token chrome in the --heat
 * (ember) register — boost IS the "hot ≠ primary" product. The gradient
 * masthead wordmark is the page's sanctioned CTA identity and stays; the
 * pulsing dot, glow shadows, and raw palette tints do not.
 */
export default function DexBoostPage() {
  return (
    <div data-surface="solid" className="page-enter mx-auto max-w-4xl space-y-4">
      <PageHeader breadcrumb={["Earn", "DEX Boost"]}>
        <span className="inline-flex h-6 items-center rounded border border-border bg-card/60 px-2 font-mono text-[11px] text-muted-foreground">
          Coming soon
        </span>
      </PageHeader>

      {/* Masthead — the sanctioned gradient identity of the Boost brand. */}
      <div>
        <h1 className="bg-gradient-to-r from-red-400 via-orange-400 to-yellow-400 bg-clip-text text-xl font-semibold leading-tight text-transparent">
          DEX Boost
        </h1>
        <p className="mt-0.5 text-[11px] text-muted-foreground">
          Promote your token on Nest
        </p>
      </div>

      <p className="max-w-xl text-[13px] leading-relaxed text-muted-foreground">
        Supercharge your token&apos;s visibility on Nest. Get featured on
        the trending bar, promoted placements, and priority in search results so
        thousands of active Robinhood Chain traders discover your project.
      </p>

      {/* Feature cards — L1 panels, heat-tinted icon tiles (the ember voice) */}
      <div className="grid gap-3 sm:grid-cols-2">
        {[
          {
            icon: (
              <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="22 7 13.5 15.5 8.5 10.5 2 17" />
                <polyline points="16 7 22 7 22 13" />
              </svg>
            ),
            title: "Trending placement",
            desc: "Pin your token to the trending banner so every visitor sees it.",
          },
          {
            icon: (
              <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                <rect x="3" y="3" width="18" height="18" rx="2" />
                <path d="M3 9h18" />
                <path d="M9 21V9" />
              </svg>
            ),
            title: "Banner ads",
            desc: "Display your project banner across the screener and pair pages.",
          },
          {
            icon: (
              <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />
              </svg>
            ),
            title: "Priority search",
            desc: "Appear first when traders search for tokens in your category.",
          },
          {
            icon: (
              <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
                <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" />
              </svg>
            ),
            title: "Update token info",
            desc: "Change your token's bio, description, social links, website, and other profile details.",
          },
        ].map((f) => (
          <div
            key={f.title}
            className="flex items-start gap-3 rounded border border-border bg-card p-3.5 transition-colors duration-150 hover:border-foreground/25"
          >
            <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded bg-heat/[0.12] text-heat">
              {f.icon}
            </div>
            <div className="min-w-0">
              <h3 className="text-[12px] font-semibold text-foreground">{f.title}</h3>
              <p className="text-[11px] leading-relaxed text-muted-foreground">{f.desc}</p>
            </div>
          </div>
        ))}
      </div>

      <p className="max-w-xl text-[12px] leading-relaxed text-muted-foreground/70">
        DEX Boost is currently in development. Interested in promoting your
        project?{" "}
        <a href="/contactus" className="text-primary hover:underline">
          Reach out to the Nest team
        </a>{" "}
        to get early access.
      </p>

      {/* ── Premium / burn note ── */}
      <div className="rounded border border-border bg-card p-5">
        <div className="flex items-start gap-4">
          <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded bg-heat/[0.12] text-heat">
            <svg className="h-5 w-5" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
              <path d="M12 23c-4.97 0-9-3.58-9-8 0-3.07 2.1-6.13 4.5-8.25.34-.3.87-.05.87.41 0 1.58.89 3.07 2.13 3.84.2.12.45-.05.4-.28-.27-1.12-.2-2.36.3-3.72C12.07 4.63 14.2 2.44 16 1c.3-.24.74-.02.72.36-.1 1.88.42 3.72 1.53 5.14C19.88 8.56 21 10.86 21 13.5c0 5.28-4.03 9.5-9 9.5z" />
            </svg>
          </div>
          <div>
            <h3 className="text-[13px] font-semibold text-foreground">
              Powered by ${premiumSymbol} burns
            </h3>
            <p className="mt-1.5 text-[12px] leading-relaxed text-muted-foreground">
              Premium features are unlocked by burning{" "}
              <span className="font-mono font-semibold text-foreground">${premiumSymbol}</span> tokens.
              This creates deflationary pressure and benefits all ${premiumSymbol} holders while
              giving your project maximum visibility. More details coming soon.
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
