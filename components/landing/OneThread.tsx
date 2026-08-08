import Link from "next/link";
import { SectionKicker } from "@/components/landing/SectionKicker";
import { THREAD_STEPS } from "@/components/landing/deck-data";

/**
 * "02 / ONE THREAD" — one token followed through four instruments. The dashed
 * gold thread passes behind the cards and shows only in the gaps.
 */
export function OneThread() {
  return (
    <section className="mx-auto max-w-6xl px-5 py-20 sm:px-8">
      <SectionKicker num="02" title="ONE THREAD" />
      <h2 className="mt-3 max-w-2xl text-3xl font-bold tracking-tight text-foreground sm:text-4xl">
        Follow one token through multiple instruments.
      </h2>
      <p className="mt-3 max-w-2xl text-muted-foreground">
        Every module shares one data spine. What you notice and what you do
        about it are never more than one screen apart.
      </p>

      <div className="relative mt-10">
        <div
          aria-hidden
          className="absolute left-8 right-8 top-14 hidden border-t border-dashed border-primary/40 lg:block"
        />
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
          {THREAD_STEPS.map((step) => (
            <Link
              key={step.num}
              href={step.href}
              className="group relative flex min-h-[150px] flex-col gap-2 rounded-lg border border-border bg-card p-5 transition-colors hover:border-primary/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:ring-offset-background"
            >
              <p className="flex items-center gap-2 font-mono text-xs tracking-widest">
                <span className="text-primary">{step.num}</span>
                <span className="text-foreground">{step.name}</span>
              </p>
              <p className="text-sm leading-relaxed text-muted-foreground">
                {step.body}
              </p>
              <p className="mt-auto font-mono text-[11px] text-primary/80 transition-colors group-hover:text-primary">
                {step.footer}
              </p>
            </Link>
          ))}
        </div>
      </div>
    </section>
  );
}
