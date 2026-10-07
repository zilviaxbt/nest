/**
 * TEST-ONLY clock for the Explorer Plan A rehearsal: preloaded into every
 * process of a rehearsal (`node --import ./scripts/rehearsal/fake-clock.mjs
 * ...`), it shifts Date.now() and `new Date()` by the offset the fake chain
 * writes to NEST_REHEARSAL_CLOCK_FILE, re-read every 250 ms. Timers, the
 * monotonic clock and Postgres's own now() are untouched.
 *
 * It lets one rehearsal run "inside 12:00-20:00Z" at any real hour and jump a
 * day ahead to retire a legacy leaf, while every role, the fake chain and the
 * cutover script agree on the time. It refuses to load unless
 * EXPLORER_DATABASE_URL names a database ending in _rehearsal: a process
 * pointed at any other database exits before it starts.
 */
import fs from "node:fs";

const url = process.env.EXPLORER_DATABASE_URL ?? "";
let dbName = "";
try {
  dbName = decodeURIComponent(new URL(url).pathname.replace(/^\//, ""));
} catch {
  dbName = "";
}
if (!dbName.endsWith("_rehearsal")) {
  console.error("fake-clock: refusing to load: EXPLORER_DATABASE_URL must name a *_rehearsal database");
  process.exit(3);
}
const file = process.env.NEST_REHEARSAL_CLOCK_FILE;
if (!file) {
  console.error("fake-clock: NEST_REHEARSAL_CLOCK_FILE is not set");
  process.exit(3);
}

const RealDate = Date;
let offsetMs = 0;
function read() {
  try {
    const v = JSON.parse(fs.readFileSync(file, "utf8"));
    if (Number.isFinite(v.offsetMs)) offsetMs = v.offsetMs;
  } catch {
    /* mid-rename or absent: keep the last offset */
  }
}
read();

function FakeDate(...args) {
  if (!new.target) return new RealDate(RealDate.now() + offsetMs).toString();
  return args.length === 0 ? new RealDate(RealDate.now() + offsetMs) : new RealDate(...args);
}
Object.setPrototypeOf(FakeDate, RealDate);
FakeDate.prototype = RealDate.prototype;
FakeDate.now = () => RealDate.now() + offsetMs;
FakeDate.parse = RealDate.parse;
FakeDate.UTC = RealDate.UTC;
globalThis.Date = FakeDate;
// fake-chain.mjs computes the rehearsal time itself (real time + the offset it owns) and refuses this preload.
globalThis.__nestRehearsalClockPreloaded = true;

setInterval(read, 250).unref();
