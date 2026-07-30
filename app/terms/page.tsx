import Link from "next/link";

export const metadata = {
  title: "Terms of Service | Nest",
};

const premiumSymbol =
  process.env.NEXT_PUBLIC_PREMIUM_TOKEN_SYMBOL || "NEST";

export default function TermsPage() {
  return (
    <div className="mx-auto max-w-3xl px-4 py-12">
      <Link
        href="/wallet"
        className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground transition-colors mb-8"
      >
        <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <polyline points="15 18 9 12 15 6" />
        </svg>
        Back to Wallet
      </Link>

      <h1 className="text-2xl font-extrabold text-foreground tracking-tight">Terms of Service</h1>
      <p className="mt-2 text-xs text-muted-foreground">
        Last updated: February 16, 2026
      </p>

      <div className="mt-8 space-y-8 text-[13px] text-muted-foreground leading-relaxed">
        {/* 1 */}
        <section>
          <h2 className="text-sm font-bold text-foreground mb-2">1. Acceptance of Terms</h2>
          <p>
            By accessing or using Nest (&ldquo;the Service&rdquo;), you agree to be bound by
            these Terms of Service. If you do not agree with any part of these terms, you must not
            use the Service. Your continued use of the Service constitutes acceptance of any updates
            or changes to these terms.
          </p>
        </section>

        {/* 2 */}
        <section>
          <h2 className="text-sm font-bold text-foreground mb-2">2. Experimental Beta Service</h2>
          <p>
            Nest is provided as an <span className="text-foreground/80 font-medium">experimental beta service</span>.
            Features, functionality, and availability may change, break, or be removed at any time
            without prior notice. You acknowledge that the Service is under active development and
            may contain bugs, errors, incomplete features, and unexpected behavior.
          </p>
        </section>

        {/* 3 */}
        <section>
          <h2 className="text-sm font-bold text-foreground mb-2">3. Use at Your Own Risk</h2>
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
          <h2 className="text-sm font-bold text-foreground mb-2">4. Premium Subscription</h2>
          <p>
            Premium access is granted by sending <span className="text-foreground/80 font-medium">4,000 ${premiumSymbol} tokens</span> to
            the designated Robinhood Chain address. Each payment unlocks premium features for a period of
            30 days from the date of the transaction. Premium status is verified automatically from
            on-chain transaction data.
          </p>
        </section>

        {/* 5 */}
        <section>
          <h2 className="text-sm font-bold text-foreground mb-2">5. No Refunds</h2>
          <p>
            All ${premiumSymbol} token payments for premium access are <span className="text-foreground/80 font-medium">final and non-refundable</span>.
            Once tokens have been sent to the designated address, they cannot be returned under any
            circumstances, including but not limited to: Service downtime, bugs, feature removal,
            dissatisfaction with the Service, accidental overpayment, or early cancellation. By
            sending tokens, you acknowledge and accept this no-refund policy.
          </p>
        </section>

        {/* 6 */}
        <section>
          <h2 className="text-sm font-bold text-foreground mb-2">6. Limitation of Liability</h2>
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
          <h2 className="text-sm font-bold text-foreground mb-2">7. No Financial Advice</h2>
          <p>
            Nothing on Nest constitutes financial, investment, trading, or any other form of
            professional advice. All data, charts, metrics, and information displayed on the Service
            are for informational purposes only. You are solely responsible for your own financial
            decisions. Always do your own research before making any investment or trading decisions.
          </p>
        </section>

        {/* 8 */}
        <section>
          <h2 className="text-sm font-bold text-foreground mb-2">8. Data Accuracy</h2>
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
          <h2 className="text-sm font-bold text-foreground mb-2">9. Service Availability</h2>
          <p>
            We reserve the right to modify, suspend, or discontinue the Service (or any part thereof)
            at any time, with or without notice. We shall not be liable to you or any third party for
            any modification, suspension, or discontinuation of the Service.
          </p>
        </section>

        {/* 10 */}
        <section>
          <h2 className="text-sm font-bold text-foreground mb-2">10. Changes to Terms</h2>
          <p>
            We reserve the right to update or modify these Terms of Service at any time. Changes
            take effect immediately upon posting. It is your responsibility to review these terms
            periodically. Continued use of the Service after changes are posted constitutes
            acceptance of the revised terms.
          </p>
        </section>

        {/* 11 */}
        <section>
          <h2 className="text-sm font-bold text-foreground mb-2">11. Contact</h2>
          <p>
            If you have any questions about these Terms of Service, please reach out through the
            official Nest community channels.
          </p>
        </section>
      </div>

      <div className="mt-10 border-t border-white/[0.06] pt-6">
        <p className="text-[11px] text-muted-foreground/50">
          By using Nest, you acknowledge that you have read, understood, and agree to these Terms of Service.
        </p>
      </div>
    </div>
  );
}
