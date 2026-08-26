import { describe, expect, it } from "vitest";

import { DASHBOARD_HTML } from "./dashboard";
import { WARROOM_HTML } from "./warroomPage";
import { DB_LOOKUP_HTML } from "./dbLookupPage";

/**
 * The ops pages are giant TypeScript template literals whose inline <script>
 * is authored as a string — so tsc can NOT see syntax errors in the emitted
 * JavaScript. A `\"` inside the outer literal, for example, collapses to `"`
 * and truncates the emitted JS string mid-expression; the browser then kills
 * the ENTIRE script on a SyntaxError and the page renders as a dead shell
 * (2026-08-25: the dashboard went data-blank in production exactly this way).
 *
 * Parsing each inline script with the Function constructor catches that class
 * at test time. Parse only — nothing is executed.
 */
function inlineScripts(html: string): string[] {
  const out: string[] = [];
  const re = /<script>([\s\S]*?)<\/script>/g;
  for (let m = re.exec(html); m; m = re.exec(html)) out.push(m[1]);
  return out;
}

describe("generated ops pages", () => {
  const pages: Array<[string, string]> = [
    ["dashboard", DASHBOARD_HTML],
    ["warroom", WARROOM_HTML],
    ["db-lookup", DB_LOOKUP_HTML],
  ];

  it.each(pages)("%s inline scripts are syntactically valid JavaScript", (_name, html) => {
    const scripts = inlineScripts(html);
    expect(scripts.length).toBeGreaterThan(0);
    for (const src of scripts) {
      // Compiling IS the assertion: `new Function` parses the source and
      // throws SyntaxError on invalid JS without ever executing the body —
      // which is exactly how this test catches a broken inline dashboard
      // script before it ships. The no-implied-eval rule exists to stop
      // untrusted strings becoming code; this string is our own generated
      // HTML, and nothing here is ever called.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      expect(() => new Function(src)).not.toThrow();
    }
  });
});
