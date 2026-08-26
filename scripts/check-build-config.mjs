/**
 * Guard for deploy/droplet/*.build.config.
 *
 * These files are SOURCED by the shell in GitHub Actions before `next build`,
 * which makes them executable code, not data. An unquoted value with a space
 * runs as a command — `NEXT_PUBLIC_CHAIN_NAME=Robinhood Chain` failed the
 * first staging deploy with "Chain: command not found" (2026-08-26). And
 * because these files are committed and inlined into shipped JavaScript, a
 * secret here would be published to every visitor.
 *
 * Enforced in CI so neither mistake can reach a deploy again:
 *   1. every assignment is quoted,
 *   2. no obviously-secret key names,
 *   3. NEXT_PUBLIC_PREMIUM_BYPASS never appears (it makes everyone premium),
 *   4. every key is NEXT_PUBLIC_* — anything else belongs in the droplet's
 *      runtime .env.local or in GitHub Secrets.
 */

import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIR = path.join(ROOT, "deploy", "droplet");

const SECRET_HINT = /(SECRET|TOKEN|PASSWORD|PRIVATE|API_KEY|APIKEY|_KEY)$/i;
const problems = [];

for (const file of readdirSync(DIR).filter((f) => f.endsWith(".build.config"))) {
  const rel = path.join("deploy", "droplet", file);
  const lines = readFileSync(path.join(DIR, file), "utf8").split(/\r?\n/);

  lines.forEach((line, i) => {
    const at = `${rel}:${i + 1}`;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) return;

    const m = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!m) {
      problems.push(`${at}: not a KEY=VALUE assignment — the shell would run it`);
      return;
    }
    const [, key, value] = m;

    if (!/^".*"$/.test(value)) {
      problems.push(`${at}: ${key} value must be double-quoted (sourced by the shell)`);
    }
    if (!key.startsWith("NEXT_PUBLIC_")) {
      problems.push(`${at}: ${key} is not NEXT_PUBLIC_* — runtime config belongs on the droplet`);
    }
    if (SECRET_HINT.test(key)) {
      problems.push(`${at}: ${key} looks like a secret — this file ships inside client JS`);
    }
    if (key === "NEXT_PUBLIC_PREMIUM_BYPASS") {
      problems.push(`${at}: NEXT_PUBLIC_PREMIUM_BYPASS must never ship — it makes every visitor premium`);
    }
  });
}

if (problems.length > 0) {
  console.error(`build-config: ${problems.length} problem(s)`);
  for (const p of problems) console.error(`  ${p}`);
  process.exit(1);
}
console.log("build-config: all deploy/droplet/*.build.config files are safe to source");
