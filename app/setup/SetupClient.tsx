"use client";

import { useState } from "react";
import Link from "next/link";

type Health = { ok: boolean; error?: string; detail?: string; url?: string };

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
    <div className="rounded-lg border border-border bg-card p-6 space-y-4">
      <h2 className="font-semibold">Test data connection</h2>
      <p className="text-sm text-muted-foreground">
        This calls the app’s health endpoint, which tries to reach the GalaScope API.
      </p>
      <button
        type="button"
        onClick={runCheck}
        disabled={loading}
        className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
      >
        {loading ? "Checking…" : "Test connection"}
      </button>

      {result && (
        <div
          className={`rounded-md border p-4 text-sm ${
            result.ok
              ? "border-green-600/50 bg-green-500/10 text-green-800 dark:text-green-200"
              : "border-amber-600/50 bg-amber-500/10 text-amber-800 dark:text-amber-200"
          }`}
        >
          {result.ok ? (
            <>
              <p className="font-medium">Connected</p>
              <p className="mt-1 text-muted-foreground">URL: {result.url}</p>
              <Link href="/" className="mt-2 inline-block text-primary underline">
                Go to Home →
              </Link>
            </>
          ) : (
            <>
              <p className="font-medium">Not connected</p>
              <p className="mt-1">{result.error ?? "Unknown error"}</p>
              {result.detail && (
                <p className="mt-2 text-xs break-all" title={result.detail}>
                  {result.detail}
                </p>
              )}
              <p className="mt-2 text-muted-foreground">URL used: {result.url ?? "—"}</p>
            </>
          )}
        </div>
      )}
    </div>
  );
}
