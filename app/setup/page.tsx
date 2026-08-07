import type { ReactNode } from "react";
import { Metadata } from "next";
import Link from "next/link";
import { PageHeader } from "@/components/layout/PageHeader";
import { SetupClient } from "./SetupClient";

export const metadata: Metadata = {
  title: "Getting started | Nest",
  description: "Set up Nest and connect to the Robinhood Chain data source",
};

/** Env/config identifiers speak mono — the data voice. */
function Code({ children }: { children: ReactNode }) {
  return (
    <code className="rounded bg-muted px-1 font-mono text-[11px] text-foreground">
      {children}
    </code>
  );
}

/**
 * /setup — operator-facing data-source configuration. Aurora Wave 5 grammar
 * pass (docs/AURORA.md → "Rollout waves" WAVE 5): page-header strip,
 * page-enter, mono for everything the machine says — content unchanged.
 */
export default function SetupPage() {
  return (
    <div className="page-enter mx-auto max-w-2xl space-y-4">
      <PageHeader breadcrumb={["System", "Setup"]} title="Getting started" />

      <p className="text-[13px] leading-relaxed text-muted-foreground">
        Nest shows pairs and tokens from the active chain DEX. Configure{" "}
        <Code>ACTIVE_CHAIN</Code> and <Code>RPC_URL</Code> (plus optional{" "}
        <Code>INDEXER_URL</Code>) in <Code>.env.local</Code>, then follow the
        steps below. New to Nest itself? Take the{" "}
        <Link
          href="/first-time"
          className="font-medium text-primary underline-offset-2 hover:underline"
        >
          First Flight
        </Link>{" "}
        instead.
      </p>

      <ol className="list-inside list-decimal space-y-4 text-[13px] leading-relaxed text-foreground">
        <li>
          <strong className="font-semibold">Make sure the app is running.</strong>
          <p className="ml-6 mt-1 text-muted-foreground">
            In a terminal, run <Code>npm run dev</Code> in the Nest folder. You
            should see &ldquo;Ready&rdquo; and a local URL (e.g.{" "}
            <span className="font-mono text-[12px]">http://localhost:3000</span>).
          </p>
        </li>
        <li>
          <strong className="font-semibold">Test the data connection.</strong>
          <p className="ml-6 mt-1 text-muted-foreground">
            Use the check below. If it reports connected, the app can reach the
            configured data source and data should appear on the screener. If
            not, see step 3.
          </p>
        </li>
        <li>
          <strong className="font-semibold">If not connected:</strong>
          <ul className="ml-6 mt-2 list-inside list-disc space-y-1 text-muted-foreground">
            <li>
              Set <Code>ACTIVE_CHAIN</Code> (e.g. <Code>robinhood</Code>,{" "}
              <Code>ethereum</Code>, or <Code>base</Code>).
            </li>
            <li>
              Set <Code>RPC_URL</Code> to a working RPC endpoint for that chain.
            </li>
            <li>
              Optionally set <Code>INDEXER_URL</Code> if you have an
              indexer/analytics API.
            </li>
            <li>
              Create or edit <Code>.env.local</Code> in the project root, then
              restart the dev server.
            </li>
          </ul>
        </li>
        <li>
          <strong className="font-semibold">Open the screener.</strong>
          <p className="ml-6 mt-1 text-muted-foreground">
            Go to the{" "}
            <Link
              href="/screener"
              className="font-medium text-primary underline-offset-2 hover:underline"
            >
              screener
            </Link>
            . If the connection is OK, you&rsquo;ll see pairs and launches (or
            &ldquo;No pairs&rdquo; if the database is empty).
          </p>
        </li>
      </ol>

      <SetupClient />
    </div>
  );
}
