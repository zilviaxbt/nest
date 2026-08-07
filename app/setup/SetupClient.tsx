"use client";

import { useState } from "react";
import Link from "next/link";
import { EM_DASH } from "@/lib/format";

type Health = { ok: boolean; error?: string; detail?: string; url?: string };

/**
 * Health-check panel — Aurora Wave 5 grammar pass (docs/AURORA.md →
 * Component grammar): button recipe with the width-locked loading spinner,
 * result panel speaking through the left heat edge (positive confirm /
 * destructive error — the toast severity vocabulary), mono for URLs and
 * error detail. The check itself is unchanged: it calls the app's real
 * health endpoint ("every control is real or absent").
 */
export function SetupClient() {
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<Health | null>(null);

  const runCheck = () => {
    setLoading(true);
    setResult(null);
    fetch("/api/health")
      .then((r) => r.json())
      .then((data: Health) => setResult(data))
      .catch(() => setResult({ ok: false, error: "Request failed" }))
      .finally(() => setLoading(false));
  };

  return (
    <section className="space-y-4 rounded-lg border border-border bg-card/72 p-5">
      <div>
        <h2 className="text-[16px] font-semibold text-foreground">
          Test data connection
        </h2>
        <p className="mt-1 text-[12px] leading-relaxed text-muted-foreground">
          Calls the app&rsquo;s health endpoint, which tries to reach the
          indexer API.
        </p>
      </div>

      <button
        type="button"
        onClick={runCheck}
        disabled={loading}
        className="inline-flex h-9 items-center justify-center gap-2 rounded border border-btn/50 bg-transparent px-4 text-[13px] font-semibold text-btn-ink transition-colors duration-150 hover:border-primary hover:bg-primary/10 hover:text-primary active:translate-y-px disabled:pointer-events-none disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-2 focus-visible:ring-offset-background"
      >
        {loading ? (
          <span
            aria-hidden
            className="h-3.5 w-3.5 rounded-full border-[1.5px] border-primary-foreground/40 border-t-primary-foreground motion-safe:animate-spin"
          />
        ) : null}
        Test connection
      </button>

      {result ? (
        <div
          className={`rounded border border-border bg-card p-4 ${
            result.ok ? "heat-edge-positive" : "heat-edge-destructive"
          }`}
        >
          {result.ok ? (
            <>
              <p className="font-mono text-[10px] uppercase tracking-[0.1em] text-success">
                Connected
              </p>
              <p className="mt-2 break-all font-mono text-[11px] text-muted-foreground">
                {result.url ?? EM_DASH}
              </p>
              <Link
                href="/screener"
                className="mt-2 inline-block text-[13px] font-medium text-primary underline-offset-2 hover:underline"
              >
                Open the screener
              </Link>
            </>
          ) : (
            <>
              <p className="font-mono text-[10px] uppercase tracking-[0.1em] text-destructive">
                Not connected
              </p>
              <p className="mt-2 text-[12px] text-foreground">
                {result.error ?? "Unknown error"}
              </p>
              {result.detail ? (
                <p className="mt-2 break-all font-mono text-[11px] text-muted-foreground">
                  {result.detail}
                </p>
              ) : null}
              <p className="mt-2 break-all font-mono text-[11px] text-muted-foreground">
                URL used: {result.url ?? EM_DASH}
              </p>
            </>
          )}
        </div>
      ) : null}
    </section>
  );
}
