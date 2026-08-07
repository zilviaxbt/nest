import Link from "next/link";
import { PageHeader } from "@/components/layout/PageHeader";

export const metadata = {
  title: "Terms of Service | Nest",
};

const premiumSymbol =
  process.env.NEXT_PUBLIC_PREMIUM_TOKEN_SYMBOL || "NEST";

/**
 * /terms — Wave 6 grammar pass: page-header grammar (mono breadcrumb, 20px
 * Satoshi 600 title), section headings on the 16px Satoshi 600 step,
 * sentence case throughout, mono timestamp, tokens only (the raw
 * border-white hairline is gone). Legal copy unchanged.
 */

const SECTION_H = "mb-2 text-base font-semibold text-foreground";

export default function TermsPage() {
  return (
    <div data-surface="solid" className="page-enter mx-auto w-full max-w-3xl space-y-4">
      <PageHeader breadcrumb={["System", "Terms"]} title="Terms of service" />

      <div className="flex items-center justify-between gap-4">
        <p className="font-mono text-[11px] text-muted-foreground">
          Last updated: February 16, 2026
        </p>
        <Link
          href="/wallet"
          className="inline-flex h-8 items-center gap-1 rounded px-2 text-[12px] font-semibold text-muted-foreground transition-colors duration-150 hover:bg-muted/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          <svg
            className="h-3.5 w-3.5"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden
          >
            <polyline points="15 18 9 12 15 6" />
          </svg>
          Back to wallet
        </Link>
      </div>

      <div className="space-y-8 text-[13px] leading-relaxed text-muted-foreground">
        {/* 1 */}
        <section>
          <h2 className={SECTION_H}>1. Acceptance of terms</h2>
          <p>
            By accessing or using Nest (&ldquo;the Service&rdquo;), you agree to be bound by
            these Terms of Service. If you do not agree with any part of these terms, you must not
            use the Service. Your continued use of the Service constitutes acceptance of any updates
            or changes to these terms.
          </p>
        </section>

        {/* 2 */}
        <section>
          <h2 className={SECTION_H}>2. Experimental beta service</h2>
          <p>
            Nest is provided as an <span className="font-medium text-foreground/80">experimental beta service</span>.
            Features, functionality, and availability may change, break, or be removed at any time
            without prior notice. You acknowledge that the Service is under active development and
            may contain bugs, errors, incomplete features, and unexpected behavior.
          </p>
        </section>

        {/* 3 */}
        <section>
          <h2 className={SECTION_H}>3. Use at your own risk</h2>
          <p>
            You use Nest entirely at your own risk. The Service is provided on an
            &ldquo;as-is&rdquo; and &ldquo;as-available&rdquo; basis without warranties of any kind,
            whether express or implied, including but not limited to warranties of merchantability,
            fitness for a particular purpose, accuracy, or non-infringement. We do not guarantee that
            the Service will be uninterrupted, error-free, secure, or free of harmful components.
          </p>
        </section>

        {/* 4 */}
        <section>
          <h2 className={SECTION_H}>4. Premium subscription</h2>
          <p>
            Premium access is granted by sending <span className="font-medium text-foreground/80">4,000 ${premiumSymbol} tokens</span> to
            the designated Robinhood Chain address. Each payment unlocks premium features for a period of
            30 days from the date of the transaction. Premium status is verified automatically from
            on-chain transaction data.
          </p>
        </section>

        {/* 5 */}
        <section>
          <h2 className={SECTION_H}>5. No refunds</h2>
          <p>
            All ${premiumSymbol} token payments for premium access are <span className="font-medium text-foreground/80">final and non-refundable</span>.
            Once tokens have been sent to the designated address, they cannot be returned under any
            circumstances, including but not limited to: Service downtime, bugs, feature removal,
            dissatisfaction with the Service, accidental overpayment, or early cancellation. By
            sending tokens, you acknowledge and accept this no-refund policy.
          </p>
        </section>

        {/* 6 */}
        <section>
          <h2 className={SECTION_H}>6. Limitation of liability</h2>
          <p>
            To the fullest extent permitted by applicable law, Nest, its creators,
            contributors, and affiliates shall not be liable for any direct, indirect, incidental,
            special, consequential, or punitive damages arising from or related to your use of the
            Service. This includes, without limitation, damages for loss of profits, data, tokens,
            digital assets, goodwill, or other intangible losses, even if we have been advised of the
            possibility of such damages.
          </p>
        </section>

        {/* 7 */}
        <section>
          <h2 className={SECTION_H}>7. No financial advice</h2>
          <p>
            Nothing on Nest constitutes financial, investment, trading, or any other form of
            professional advice. All data, charts, metrics, and information displayed on the Service
            are for informational purposes only. You are solely responsible for your own financial
            decisions. Always do your own research before making any investment or trading decisions.
          </p>
        </section>

        {/* 8 */}
        <section>
          <h2 className={SECTION_H}>8. Data accuracy</h2>
          <p>
            While we strive to provide accurate and up-to-date information, we make no guarantees
            regarding the accuracy, completeness, or timeliness of any data displayed on the Service.
            Blockchain data, token prices, trading volumes, and other metrics may be delayed,
            incomplete, or incorrect. You should not rely solely on the Service for any
            time-sensitive or critical decisions.
          </p>
        </section>

        {/* 9 */}
        <section>
          <h2 className={SECTION_H}>9. Service availability</h2>
          <p>
            We reserve the right to modify, suspend, or discontinue the Service (or any part thereof)
            at any time, with or without notice. We shall not be liable to you or any third party for
            any modification, suspension, or discontinuation of the Service.
          </p>
        </section>

        {/* 10 */}
        <section>
          <h2 className={SECTION_H}>10. Changes to terms</h2>
          <p>
            We reserve the right to update or modify these Terms of Service at any time. Changes
            take effect immediately upon posting. It is your responsibility to review these terms
            periodically. Continued use of the Service after changes are posted constitutes
            acceptance of the revised terms.
          </p>
        </section>

        {/* 11 */}
        <section>
          <h2 className={SECTION_H}>11. Contact</h2>
          <p>
            If you have any questions about these Terms of Service, please reach out through the
            official Nest community channels.
          </p>
        </section>
      </div>

      <div className="border-t border-border/60 pt-6">
        <p className="text-[11px] text-muted-foreground/50">
          By using Nest, you acknowledge that you have read, understood, and agree to these Terms of Service.
        </p>
      </div>
    </div>
  );
}
