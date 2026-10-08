import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Explorer Plan A PR-4's two shell scripts, run for real in bash:
 *
 * - scripts/ops/plan-a-guard.sh, the A4 deploy guard (reviews back-1, back-2,
 *   book-3, book-4): it judges the commit about to be built from its
 *   git-tracked files, never from a dist/ directory; it refuses a commit
 *   without PR-1 to PR-3 while any table is partitioned or carries a cutover
 *   CHECK; and as the first line of the live checkout's post-merge hook it
 *   undoes a merge it refuses before anything is rebuilt.
 * - backend/scripts/explorer-copyback-act.sh, the act of paste F2 (reviews
 *   book-1, book-2): the explorer is stopped only after the pre-stop check
 *   passes, stays stopped only on exit 11, and is started on every other exit.
 *
 * On Windows the suite needs Git for Windows' bash (or NEST_TEST_BASH); CI's
 * Linux runner has bash and git.
 */

const BACKEND = join(__dirname, "..", "..");
const GUARD = join(BACKEND, "..", "scripts", "ops", "plan-a-guard.sh");
const ACT = join(BACKEND, "scripts", "explorer-copyback-act.sh");

function findBash(): string | null {
  const candidates =
    process.platform === "win32"
      ? [process.env.NEST_TEST_BASH, "C:\\Program Files\\Git\\bin\\bash.exe", "C:\\Program Files (x86)\\Git\\bin\\bash.exe"]
      : [process.env.NEST_TEST_BASH, "bash"];
  for (const c of candidates) {
    if (!c) continue;
    if (process.platform === "win32" && !existsSync(c)) continue;
    const r = spawnSync(c, ["-c", "command -v git >/dev/null && echo ok"], { encoding: "utf8" });
    if (r.status === 0 && r.stdout.trim() === "ok") return c;
  }
  return null;
}
const BASH = findBash();
const posix = (p: string) => p.replace(/\\/g, "/");

let work: string;
beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), "plan-a-shell-"));
});
afterAll(() => {
  if (work) rmSync(work, { recursive: true, force: true });
});

/** A copy of a repo script with LF line endings (a Windows checkout may carry CRLF). */
function lf(src: string, name: string): string {
  const out = join(work, name);
  writeFileSync(out, readFileSync(src, "utf8").replace(/\r\n/g, "\n"));
  return posix(out);
}
function bash(script: string, env: Record<string, string> = {}, cwd = work) {
  const r = spawnSync(BASH!, ["-c", script], { cwd, env: { ...process.env, ...env }, encoding: "utf8" });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}
function write(root: string, rel: string, text: string) {
  const p = join(root, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, text);
}

const OLD_SCHEMA = ["logs", "token_transfers", "native_transfers", "transactions"]
  .map((t) => `CREATE TABLE IF NOT EXISTS ${t} (\n  block_number BIGINT NOT NULL,\n  tx_hash TEXT NOT NULL,\n  PRIMARY KEY (tx_hash)\n);\nCREATE INDEX IF NOT EXISTS idx_${t}_block ON ${t}(block_number DESC);\nALTER TABLE ${t} SET (autovacuum_vacuum_cost_delay = 10);\n`)
  .join("\n");
const OLD_ROSTER = "export const ROLE_ROSTER_KEY_PREFIX = \"monitor:roster:\";\n";
const REAL = {
  schema: readFileSync(join(BACKEND, "db", "postgres", "schema-explorer.sql"), "utf8"),
  manager: readFileSync(join(BACKEND, "src", "services", "ExplorerPartitionManager.ts"), "utf8"),
  roster: readFileSync(join(BACKEND, "src", "monitoring", "RoleRosterReporter.ts"), "utf8"),
};

describe.skipIf(!BASH)("plan-a-guard.sh (A4 deploy guard)", { timeout: 60_000 }, () => {
  let repo: string;
  let guard: string;
  const sha: Record<string, string> = {};
  const git = (args: string, cwd = repo) => {
    const r = bash(`git -c user.name=t -c user.email=t@example.invalid -c core.autocrlf=false ${args}`, {}, cwd);
    if (r.code !== 0) throw new Error(`git ${args}: ${r.out}`);
    return r.out.trim();
  };
  const commit = (name: string, files: Record<string, string | null>) => {
    for (const [rel, text] of Object.entries(files)) {
      if (text === null) rmSync(join(repo, rel), { force: true });
      else write(repo, rel, text);
    }
    git("add -A");
    git(`commit -q -m ${name}`);
    sha[name] = git("rev-parse HEAD");
  };
  const run = (args: string, env: Record<string, string> = {}) => bash(`bash "${guard}" ${args}`, env);

  beforeAll(() => {
    guard = lf(GUARD, "plan-a-guard.sh");
    repo = join(work, "repo");
    mkdirSync(repo);
    git("init -q -b main");
    write(repo, ".gitignore", "backend/dist/\n");
    // Before PR-1: today's plain schema, no manager, no capability.
    commit("old", { "backend/db/postgres/schema-explorer.sql": OLD_SCHEMA, "backend/src/monitoring/RoleRosterReporter.ts": OLD_ROSTER });
    // PR-2 without PR-3: the capability, but today's boot DDL and no manager (review back-2 (a)).
    commit("pr2", { "backend/src/monitoring/RoleRosterReporter.ts": REAL.roster });
    // This checkout's files: PR-1 to PR-3.
    commit("new", {
      "backend/db/postgres/schema-explorer.sql": REAL.schema,
      "backend/src/services/ExplorerPartitionManager.ts": REAL.manager,
    });
    // A revert of PR-3 and PR-2 on top of it.
    commit("revert", {
      "backend/db/postgres/schema-explorer.sql": OLD_SCHEMA,
      "backend/src/monitoring/RoleRosterReporter.ts": OLD_ROSTER,
      "backend/src/services/ExplorerPartitionManager.ts": null,
    });
    // An untracked dist/ left over from a PR-3 build: tsc keeps orphaned outputs (review book-3).
    write(repo, "backend/dist/services/ExplorerPartitionManager.js", 'logger.error("A role runs a build without explorer-storage/2 while a table is partitioned");\n');
    write(repo, "backend/dist/monitoring/RoleRosterReporter.js", 'exports.EXPLORER_STORAGE_CAPABILITY = "explorer-storage/2";\n');
  }, 120_000);

  it("lets every commit deploy while the four tables are plain with no cutover CHECK", () => {
    for (const c of ["old", "pr2", "new", "revert"]) {
      const r = run(`"${posix(repo)}" ${sha[c]}`, { PLAN_A_GUARD_STATE: "0 0" });
      expect(r.code, r.out).toBe(0);
      expect(r.out).toMatch(/PLAN_A_GUARD: ok .*plain, with no cutover CHECK/);
    }
  });

  it("once a table is partitioned, refuses every commit without PR-1 to PR-3 in its tracked files, whatever dist/ holds", () => {
    const ok = run(`"${posix(repo)}" ${sha.new}`, { PLAN_A_GUARD_STATE: "1 0" });
    expect(ok.code, ok.out).toBe(0);
    // The guard this replaces grepped the whole dist/ for the string: the orphaned outputs pass it.
    expect(bash("grep -rqF explorer-storage/2 backend/dist", {}, repo).code).toBe(0);
    // The revert and the pre-PR-1 commit are refused all the same.
    for (const c of ["revert", "old"]) {
      const r = run(`"${posix(repo)}" ${sha[c]}`, { PLAN_A_GUARD_STATE: "1 0" });
      expect(r.code, r.out).toBe(1);
      expect(r.out).toMatch(/refusing .*1 history table\(s\) partitioned/);
      for (const t of ["logs", "token_transfers", "native_transfers", "transactions"]) expect(r.out).toContain(`does not declare ${t} as a PARTITION BY RANGE`);
      expect(r.out).toContain("ExplorerPartitionManager.ts is missing");
      expect(r.out).toContain("does not advertise explorer-storage/2");
    }
    // A PR-2-only build advertises the capability, yet its boot DDL crash-loops on a partitioned parent.
    const pr2 = run(`"${posix(repo)}" ${sha.pr2}`, { PLAN_A_GUARD_STATE: "4 0" });
    expect(pr2.code, pr2.out).toBe(1);
    expect(pr2.out).not.toContain("does not advertise explorer-storage/2");
    expect(pr2.out).toContain("does not declare logs as a PARTITION BY RANGE");
  });

  it("with only cutover CHECKs, refuses a pre-PR-3 commit too, and says how to roll back", () => {
    const r = run(`"${posix(repo)}" ${sha.pr2}`, { PLAN_A_GUARD_STATE: "0 2" });
    expect(r.code, r.out).toBe(1);
    expect(r.out).toMatch(/0 history table\(s\) partitioned and 2 carrying a cutover CHECK/);
    expect(r.out).toContain("abort --table all --write first");
  });

  it("reads the catalog through docker exec nest-pg psql, and refuses when it cannot", () => {
    const stubs = join(work, "docker-stub");
    write(stubs, "docker", '#!/usr/bin/env bash\necho "$*" >> "$(dirname "$0")/calls"\n[ -n "${STUB_FAIL:-}" ] && exit 1\necho "2 0"\n');
    const withStub = (args: string, env: Record<string, string> = {}) =>
      bash(`chmod +x "${posix(stubs)}/docker"; export PATH="$(cd "${posix(stubs)}" && pwd):$PATH"; bash "${guard}" ${args}`, env);
    const ok = withStub(`"${posix(repo)}" ${sha.new}`);
    expect(ok.code, ok.out).toBe(0);
    expect(ok.out).toMatch(/ok .*2 partitioned, 0 with a cutover CHECK/);
    expect(readFileSync(join(stubs, "calls"), "utf8")).toMatch(/exec -i nest-pg psql -U nest -d nest -tAX -v ON_ERROR_STOP=1 -c SELECT/);
    const old = withStub(`"${posix(repo)}" ${sha.old}`);
    expect(old.code).toBe(1);
    const down = withStub(`"${posix(repo)}" ${sha.new}`, { STUB_FAIL: "1" });
    expect(down.code).toBe(1);
    expect(down.out).toContain("cannot read the catalog");
  });

  it("refuses an unknown commit, a garbled catalog answer, and anything under PLAN_A_GUARD_FORCE=refuse (the wiring test)", () => {
    expect(run(`"${posix(repo)}" 0123456789abcdef0123456789abcdef01234567`, { PLAN_A_GUARD_STATE: "0 0" }).code).toBe(1);
    expect(run(`"${posix(repo)}" ${sha.new}`, { PLAN_A_GUARD_STATE: "x y" }).code).toBe(1);
    const forced = run(`"${posix(repo)}" ${sha.new}`, { PLAN_A_GUARD_STATE: "0 0", PLAN_A_GUARD_FORCE: "refuse" });
    expect(forced.code).toBe(1);
    expect(forced.out).toContain("PLAN_A_GUARD_FORCE=refuse");
    expect(run("", {}).code).toBe(2);
  });

  it("as the post-merge hook's first line, undoes a refused merge before any rebuild and keeps dist/ fresh", () => {
    const live = join(work, "live");
    const cloned = bash(`git -c core.autocrlf=false clone -q "${posix(repo)}" "${posix(live)}" && git -C "${posix(live)}" config core.autocrlf false && git -C "${posix(live)}" checkout -q -B main ${sha.new}`);
    expect(cloned.code, cloned.out).toBe(0);
    write(live, "backend/dist/index.js", "// the running build\n");
    const marker = join(live, "rebuilt");
    write(live, ".git/hooks/post-merge", `#!/usr/bin/env bash\nbash "${guard}" --post-merge "${posix(live)}" || exit 0\necho rebuilt > "${posix(marker)}"\n`);
    bash(`chmod +x "${posix(live)}/.git/hooks/post-merge"`);
    const head = () => bash(`git -C "${posix(live)}" rev-parse HEAD`).out.trim();

    // Partitioned: pulling the revert is undone; no rebuild; src is not newer than dist/index.js.
    const refused = bash(`git -C "${posix(live)}" merge -q --ff-only ${sha.revert}`, { PLAN_A_GUARD_STATE: "1 0" });
    expect(refused.code, refused.out).toBe(0);
    expect(refused.out).toMatch(/is back at ORIG_HEAD/);
    expect(head()).toBe(sha.new);
    const unix = (s: string) => s.split("\r\n").join("\n");
    expect(unix(readFileSync(join(live, "backend/db/postgres/schema-explorer.sql"), "utf8"))).toBe(unix(REAL.schema));
    expect(existsSync(join(live, "backend/src/services/ExplorerPartitionManager.ts"))).toBe(true);
    expect(existsSync(marker)).toBe(false);
    const dist = statSync(join(live, "backend/dist/index.js")).mtimeMs;
    for (const rel of ["backend/db/postgres/schema-explorer.sql", "backend/src/monitoring/RoleRosterReporter.ts"]) {
      expect(statSync(join(live, rel)).mtimeMs).toBeLessThanOrEqual(dist + 1);
    }

    // Plain store: the same merge stands and the hook goes on to its rebuild.
    const allowed = bash(`git -C "${posix(live)}" merge -q --ff-only ${sha.revert}`, { PLAN_A_GUARD_STATE: "0 0" });
    expect(allowed.code, allowed.out).toBe(0);
    expect(head()).toBe(sha.revert);
    expect(existsSync(marker)).toBe(true);
  });
});

describe.skipIf(!BASH)("explorer-copyback-act.sh (paste F2)", { timeout: 60_000 }, () => {
  let act: string;
  let stubs: string;
  beforeAll(() => {
    act = lf(ACT, "explorer-copyback-act.sh");
    stubs = join(work, "act-stubs");
    const logCall = 'echo "$(basename "$0") $*" >> "$STUB_LOG"';
    write(stubs, "pm2", `#!/usr/bin/env bash\n${logCall}\nexit 0\n`);
    // systemctl is-active --quiet exits 0 while the unit is active.
    write(stubs, "systemctl", `#!/usr/bin/env bash\n${logCall}\n[ "\${STUB_DUMP:-inactive}" = active ] && exit 0\nexit 3\n`);
    write(
      stubs,
      "node",
      [
        "#!/usr/bin/env bash",
        logCall,
        'case "$*" in',
        '  *"--phase rest --write"*) exit "${STUB_REST:-0}" ;;',
        '  *"--phase swap,suffix --write"*) exit "${STUB_SWAP:-0}" ;;',
        '  *"--phase swap,suffix"*) exit "${STUB_PRECHECK:-0}" ;;',
        "esac",
        "exit 99",
        "",
      ].join("\n"),
    );
  });
  const PLAN = "transactions@84000000,logs@84000000";
  function runAct(env: Record<string, string>, plan: string = PLAN) {
    const log = join(work, `act-${Math.random().toString(36).slice(2)}.log`);
    writeFileSync(log, "");
    const r = bash(`chmod +x "${posix(stubs)}"/*; export PATH="$(cd "${posix(stubs)}" && pwd):$PATH"; bash "${act}" "${plan}"`, { STUB_LOG: posix(log), ...env });
    const calls = readFileSync(log, "utf8").trim().split("\n").filter(Boolean);
    return { ...r, calls };
  }
  const has = (calls: string[], re: RegExp) => calls.some((c) => re.test(c));

  it("refuses an unset plan before touching anything", () => {
    for (const p of ["", "__SET_ME__"]) {
      const r = runAct({}, p);
      expect(r.code).toBe(2);
      expect(r.calls).toEqual([]);
    }
  });

  it("never stops the explorer while the dump runs or when the pre-stop check refuses", () => {
    const dump = runAct({ STUB_DUMP: "active" });
    expect(dump.code).toBe(1);
    expect(has(dump.calls, /^pm2 /)).toBe(false);
    const pre = runAct({ STUB_PRECHECK: "1" });
    expect(pre.code).toBe(1);
    expect(pre.calls).toEqual([`systemctl is-active --quiet nest-pg-dump.service`, `node scripts/explorer-partition-cutover.mjs copyback --plan ${PLAN} --phase swap,suffix`]);
  });

  it("exit 0: stop, swap and suffix, start, then the background rest, in that order", () => {
    const r = runAct({});
    expect(r.code, r.out).toBe(0);
    expect(r.calls.slice(1)).toEqual([
      `node scripts/explorer-partition-cutover.mjs copyback --plan ${PLAN} --phase swap,suffix`,
      "pm2 stop nest-explorer",
      `node scripts/explorer-partition-cutover.mjs copyback --plan ${PLAN} --phase swap,suffix --write`,
      "pm2 start nest-explorer",
      `node scripts/explorer-partition-cutover.mjs copyback --plan ${PLAN} --phase rest --write`,
    ]);
  });

  it("exit 11 alone keeps the explorer stopped", () => {
    const r = runAct({ STUB_SWAP: "11" });
    expect(r.code).toBe(11);
    expect(has(r.calls, /^pm2 start/)).toBe(false);
    expect(has(r.calls, /--phase rest/)).toBe(false);
    expect(r.out).toMatch(/EXPLORER LEFT STOPPED/);
    expect(r.out).toMatch(/run paste F2 again with the same PLAN/);
  });

  it.each([
    ["10", false],
    ["1", true],
    ["2", false],
  ])("exit %s: the explorer is started again (rest runs: %s)", (rc, rest) => {
    const r = runAct({ STUB_SWAP: rc });
    expect(r.code).toBe(Number(rc));
    expect(has(r.calls, /^pm2 start nest-explorer$/)).toBe(true);
    expect(has(r.calls, /--phase rest --write/)).toBe(rest);
  });
});
