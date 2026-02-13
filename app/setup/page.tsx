import { Metadata } from "next";
import { SetupClient } from "./SetupClient";

export const metadata: Metadata = {
  title: "Getting started | MoonWatcher",
  description: "Set up MoonWatcher and connect to the GalaChain data source",
};

export default function SetupPage() {
  return (
    <div className="max-w-2xl mx-auto space-y-8">
      <div>
        <h1 className="text-2xl font-bold">Getting started with MoonWatcher</h1>
        <p className="text-muted-foreground mt-2">
          MoonWatcher shows pairs and tokens from the GalaChain DEX. It needs a
          live connection to the <strong>GalaScope API</strong> (the data source).
          Follow the steps below.
        </p>
      </div>

      <ol className="list-decimal list-inside space-y-4 text-sm">
        <li>
          <strong>Make sure the app is running.</strong>
          <p className="text-muted-foreground mt-1 ml-6">
            In a terminal, run <code className="bg-muted px-1 rounded">npm run dev</code> in the
            MoonScreener folder. You should see “Ready” and a local URL (e.g. http://localhost:3000).
          </p>
        </li>
        <li>
          <strong>Test the data connection.</strong>
          <p className="text-muted-foreground mt-1 ml-6">
            Click the button below. If it says “Connected”, the app can reach the
            GalaScope API and data should appear on the home page. If it says
            “Not connected”, see step 3.
          </p>
        </li>
        <li>
          <strong>If “Not connected”:</strong>
          <ul className="list-disc list-inside mt-2 ml-6 text-muted-foreground space-y-1">
            <li>The default API URL is <code className="bg-muted px-1 rounded">http://51.81.209.242:3000</code>. That server may be down or only allowed from certain networks.</li>
            <li>If you have a different GalaScope URL, create a file <code className="bg-muted px-1 rounded">.env.local</code> in the project root with: <code className="block mt-1 bg-muted p-2 rounded">GALASCOPE_API_URL=https://your-url-here</code></li>
            <li>Restart the dev server after changing <code className="bg-muted px-1 rounded">.env.local</code>.</li>
          </ul>
        </li>
        <li>
          <strong>Open the home page.</strong>
          <p className="text-muted-foreground mt-1 ml-6">
            Go to <a href="/" className="text-primary underline">Home</a>. If the
            connection is OK, you’ll see pairs and launches (or “No pairs” if the
            database is empty).
          </p>
        </li>
      </ol>

      <SetupClient />
    </div>
  );
}
