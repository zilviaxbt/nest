import { Metadata } from "next";
import Link from "next/link";
import { SetupClient } from "./SetupClient";

export const metadata: Metadata = {
  title: "Getting started | Nest",
  description: "Set up Nest and connect to the Robinhood Chain data source",
};

export default function SetupPage() {
  return (
    <div className="max-w-2xl mx-auto space-y-8">
      <div>
        <h1 className="text-2xl font-bold">Getting started with Nest</h1>
        <p className="text-muted-foreground mt-2">
          Nest shows pairs and tokens from the active chain DEX. Configure{" "}
          <code className="bg-muted px-1 rounded">ACTIVE_CHAIN</code> and{" "}
          <code className="bg-muted px-1 rounded">RPC_URL</code> (plus optional{" "}
          <code className="bg-muted px-1 rounded">INDEXER_URL</code>) in{" "}
          <code className="bg-muted px-1 rounded">.env.local</code>, then follow the steps below.
        </p>
      </div>

      <ol className="list-decimal list-inside space-y-4 text-sm">
        <li>
          <strong>Make sure the app is running.</strong>
          <p className="text-muted-foreground mt-1 ml-6">
            In a terminal, run <code className="bg-muted px-1 rounded">npm run dev</code> in the
            Nest folder. You should see “Ready” and a local URL (e.g. http://localhost:3000).
          </p>
        </li>
        <li>
          <strong>Test the data connection.</strong>
          <p className="text-muted-foreground mt-1 ml-6">
            Click the button below. If it says “Connected”, the app can reach the
            configured data source and data should appear on the home page. If it says
            “Not connected”, see step 3.
          </p>
        </li>
        <li>
          <strong>If “Not connected”:</strong>
          <ul className="list-disc list-inside mt-2 ml-6 text-muted-foreground space-y-1">
            <li>Set <code className="bg-muted px-1 rounded">ACTIVE_CHAIN</code> (e.g. <code className="bg-muted px-1 rounded">robinhood</code>, <code className="bg-muted px-1 rounded">ethereum</code>, or <code className="bg-muted px-1 rounded">base</code>).</li>
            <li>Set <code className="bg-muted px-1 rounded">RPC_URL</code> to a working RPC endpoint for that chain.</li>
            <li>Optionally set <code className="bg-muted px-1 rounded">INDEXER_URL</code> if you have an indexer/analytics API.</li>
            <li>Create or edit <code className="bg-muted px-1 rounded">.env.local</code> in the project root, then restart the dev server.</li>
          </ul>
        </li>
        <li>
          <strong>Open the home page.</strong>
          <p className="text-muted-foreground mt-1 ml-6">
            Go to <Link href="/" className="text-primary underline">Home</Link>. If the
            connection is OK, you’ll see pairs and launches (or “No pairs” if the
            database is empty).
          </p>
        </li>
      </ol>

      <SetupClient />
    </div>
  );
}
