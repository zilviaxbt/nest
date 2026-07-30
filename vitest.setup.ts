import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Point the JSON-backed stores at a throwaway directory for every test run.
 *
 * lib/chat/store, lib/chat/nickname-store, lib/guild/store, lib/social/store and
 * lib/moderation/store all read and write under `nestDataDir()`, which defaults to
 * `<cwd>/data` — the live chat log, nickname registry, guild membership, friend
 * graph and mute/ban list. Tests used to operate on exactly those files, and it
 * cost this repo its moderation.json and the contents of chat-nicknames.json.
 *
 * Individual test files also set NEST_DATA_DIR themselves. This is the backstop
 * that covers the next test someone writes without knowing to do that, so the
 * default can never again be the real directory during a test run.
 *
 * Set before any test module is imported, which matters because the stores cache
 * the resolved directory on first use.
 */
const testDataDir = mkdtempSync(join(tmpdir(), "nest-test-data-"));
process.env.NEST_DATA_DIR = testDataDir;

process.on("exit", () => {
  try {
    rmSync(testDataDir, { recursive: true, force: true });
  } catch {
    // A leftover temp directory is not worth failing a test run over.
  }
});
