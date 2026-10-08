/**
 * Deterministic fake chain for the Explorer Plan A rehearsal
 * (rehearse-explorer-partitions.mjs). TEST-ONLY: it serves no real chain and
 * never connects to one.
 *
 * Serves, over plain HTTP on 127.0.0.1:
 *   - the JSON-RPC subset the backend roles call through ethers
 *     (HttpChainClient): eth_chainId, net_version, eth_blockNumber,
 *     eth_getBlockByNumber (full or hashes), eth_getBlockReceipts,
 *     eth_getTransactionByHash, eth_getTransactionReceipt, eth_getLogs,
 *     eth_getCode, eth_call, eth_getBalance, eth_syncing, eth_gasPrice,
 *     single and batched;
 *   - GET /api/v2/addresses/:a/transactions, the Blockscout v2 call the
 *     AddressBackfiller makes (EXPLORER_API_URL);
 *   - control endpoints under /__ctl/ for the rehearsal driver.
 *
 * Content is a pure function of the block number (and of the overrides the
 * driver posts), so two stores fed by this chain receive identical rows:
 * the rehearsal's control store and its cutover store compare row for row.
 * Blocks below the history (n < n0) exist and are empty, as on a real
 * chain whose early blocks carried nothing. Block n >= n0 carries 0-4
 * transactions (none inside a driver-set quiet range): ERC-20 transfers with
 * their Transfer logs, native value transfers, contract calls with assorted event logs,
 * ERC-721 transfers, the odd contract creation, and now and then a Seaport
 * OrderFulfilled fill (an NFT sale). Hashes look random (their prefix is a
 * digest) and end in the block number and the transaction index, so a
 * lookup by hash needs no index.
 *
 * Time. Block timestamps follow the rehearsal clock: real time plus an offset
 * this process owns (POST /__ctl/clock moves it) and writes to
 * NEST_REHEARSAL_CLOCK_FILE, where every other process's fake-clock.mjs
 * preload reads it. This process itself must not be preloaded: it adds the
 * offset to real time. History blocks [n0, n0+hist) carry
 * timestamps spread over the past at --hist-rate blocks per second. Live
 * blocks are produced at --rate blocks per real second, each segment of
 * production stamped from the rehearsal clock; a clock jump or a rate change
 * starts a new segment, so timestamps never decrease. The segment list and
 * the overrides persist in --state, so a restart resumes the same chain.
 *
 * Usage (the driver starts it):
 *   node scripts/rehearsal/fake-chain.mjs --port 18545 --state <file> --clock-file <file>
 *     [--n0 1000000 --hist 540000 --hist-rate 2.5 --rate 0]
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";

import { AbiCoder, getCreateAddress } from "ethers";

// --------------------------------- arguments --------------------------------

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(name);
  return i === -1 ? fallback : argv[i + 1];
};
const PORT = Number(arg("--port", "18545"));
const STATE_FILE = arg("--state", "");
const CLOCK_FILE = arg("--clock-file", process.env.NEST_REHEARSAL_CLOCK_FILE ?? "");
const CHAIN_ID = Number(arg("--chain-id", "4663"));
if (!STATE_FILE || !CLOCK_FILE) {
  console.error("fake-chain: --state and --clock-file are required");
  process.exit(2);
}

// ----------------------------------- clock ----------------------------------

// This process owns the offset and adds it to REAL time: run it without fake-clock.mjs,
// which would shift Date a second time and stamp every block hours ahead of the roles.
if (globalThis.__nestRehearsalClockPreloaded) {
  console.error("fake-chain: run me without the fake-clock.mjs preload (I apply the offset myself)");
  process.exit(2);
}

/** The rehearsal clock: real time plus the driver's offset (ms). */
let clockOffsetMs = 0;
function readClock() {
  try {
    const v = JSON.parse(fs.readFileSync(CLOCK_FILE, "utf8"));
    if (Number.isFinite(v.offsetMs)) clockOffsetMs = v.offsetMs;
  } catch {
    /* absent: offset 0 */
  }
}
function writeClock(offsetMs) {
  const tmp = `${CLOCK_FILE}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify({ offsetMs }));
  fs.renameSync(tmp, CLOCK_FILE);
  clockOffsetMs = offsetMs;
}
const realNow = () => Date.now();
const fakeNowSec = () => Math.floor((realNow() + clockOffsetMs) / 1000);

// ----------------------------------- state ----------------------------------

/**
 * segments: live production, each { from, ts0, rate, realStartMs }, newest
 * last. Block n of a segment has ts0 + floor((n - from) / rate); the head of
 * the newest segment grows at `rate` per real second from realStartMs
 * (rate 0 = paused: the head stays at from - 1).
 */
let state = null;
function freshState() {
  const n0 = Number(arg("--n0", "1000000"));
  const hist = Number(arg("--hist", "540000"));
  const histRate = Number(arg("--hist-rate", "2.5"));
  const nowSec = fakeNowSec();
  return {
    seed: Number(arg("--seed", "4663")),
    n0,
    hist,
    histRate,
    histTs0: nowSec - Math.ceil(hist / histRate),
    segments: [{ from: n0 + hist, ts0: nowSec, rate: Number(arg("--rate", "0")), realStartMs: realNow() }],
    overrides: {},
    headAtSave: n0 + hist - 1,
  };
}
function saveState() {
  state.headAtSave = head();
  const tmp = `${STATE_FILE}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(state));
  fs.renameSync(tmp, STATE_FILE);
}
readClock();
if (fs.existsSync(STATE_FILE)) {
  state = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  // A restart resumes at the saved head: the downtime produces no blocks.
  startSegment(state.headAtSave + 1, currentRate());
} else {
  state = freshState();
  saveState();
}

function currentRate() {
  return state.segments[state.segments.length - 1].rate;
}
function lastSegment() {
  return state.segments[state.segments.length - 1];
}
/** The newest block. */
function head() {
  const s = lastSegment();
  if (!(s.rate > 0)) return s.from - 1;
  return s.from - 1 + Math.floor(((realNow() - s.realStartMs) / 1000) * s.rate);
}
/** Close the current segment at head() and start a new one at `from` (default head()+1). */
function startSegment(from, rate) {
  const tsFloor = from > state.n0 ? tsOf(from - 1) : 0;
  state.segments.push({ from, ts0: Math.max(tsFloor, fakeNowSec()), rate, realStartMs: realNow() });
  // Old segments past their end are kept: tsOf looks them up by block.
}
function segmentFor(n) {
  const segs = state.segments;
  for (let i = segs.length - 1; i >= 0; i--) if (n >= segs[i].from) return segs[i];
  return null;
}
/** Block timestamp; history below the first live segment. Monotonic non-decreasing. */
function tsOf(n) {
  if (n < state.n0) return Math.max(0, state.histTs0 - Math.ceil((state.n0 - n) / state.histRate));
  if (n < state.n0 + state.hist) return state.histTs0 + Math.floor((n - state.n0) / state.histRate);
  const s = segmentFor(n);
  if (!s) return state.histTs0;
  return s.rate > 0 ? s.ts0 + Math.floor((n - s.from) / s.rate) : s.ts0;
}

// ------------------------------ deterministic content -----------------------

const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const hexN = (n) => "0x" + BigInt(n).toString(16);
const pad32 = (hex) => "0x" + hex.replace(/^0x/, "").padStart(64, "0");
const topicOf = (addr) => pad32(addr.slice(2));

function mulberry32(a) {
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const skewed = (r, size) => Math.min(size - 1, Math.floor(size * r() * r() * r()));

const POOL = 5_000;
const TOKENS = 60;
const CONTRACTS = 30;
const NFTS = 3;
const TARGETS = 3;
const addrOf = (kind, k) => "0x" + sha(`${kind}:${k}`).slice(0, 40);
const EOA = Array.from({ length: POOL }, (_, k) => addrOf("eoa", k));
const TOKEN = Array.from({ length: TOKENS }, (_, k) => addrOf("tok", k));
const CONTRACT = Array.from({ length: CONTRACTS }, (_, k) => addrOf("ctr", k));
const NFT = Array.from({ length: NFTS }, (_, k) => addrOf("nft", k));
/** Addresses the AddressBackfiller is pointed at: tx 0 of every block n with n % TARGET_EVERY == 0 is theirs. */
const TARGET = Array.from({ length: TARGETS }, (_, k) => addrOf("target", k));
const TARGET_EVERY = 997;
const EOA_SET = new Set([...EOA, ...TARGET]);
const EVENT_TOPICS = Array.from({ length: 16 }, (_, k) => "0x" + sha(`evt:${k}`));
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const SEAPORT = "0x0000000000000068f116a894984e2db1123eb395";
const SEAPORT_TOPIC = "0x9d9af8e38d66c62e2c12f0225249fd9d721c54b83f48d9352c97c6cacdcb6f31";
const SIG_R = "0x" + "11".repeat(32);
const SIG_S = "0x" + "22".repeat(32);
const abi = AbiCoder.defaultAbiCoder();

/** A transaction hash: digest prefix, then the block (16 hex) and index (4 hex). */
function txHash(n, i, salt = "") {
  return "0x" + sha(`tx:${n}:${i}:${salt}`).slice(0, 44) + n.toString(16).padStart(16, "0") + i.toString(16).padStart(4, "0");
}
function parseTxHash(h) {
  if (typeof h !== "string" || h.length !== 66) return null;
  return { n: parseInt(h.slice(46, 62), 16), i: parseInt(h.slice(62), 16) };
}
function blockHash(n) {
  const v = state.overrides[n]?.version ?? 0;
  return "0x" + sha(`blk:${state.seed}:${n}:${v}`);
}

const cache = new Map();
const CACHE_MAX = 30_000;

/** The block's transactions with their logs (block-level log index), by pure function of n plus overrides. */
function contentOf(n) {
  const hit = cache.get(n);
  if (hit) return hit;
  if (n < state.n0) return [];
  const r = mulberry32((state.seed * 2654435761) ^ n);
  const txs = [];
  let count = Math.floor(r() * 5); // 0..4, mean 2
  if (n % TARGET_EVERY === 0 && count === 0) count = 1;
  // A quiet range (driver-set, before any store reads it) carries no transactions at all.
  if ((state.quiet ?? []).some(([a, b]) => n >= a && n < b)) count = 0;
  for (let i = 0; i < count; i++) {
    const from = n % TARGET_EVERY === 0 && i === 0 ? TARGET[(n / TARGET_EVERY) % TARGETS] : EOA[skewed(r, POOL)];
    const kind = r();
    const tx = { hash: txHash(n, i), from, to: null, value: 0n, input: "0x", nonce: Math.floor(r() * 1e6), gas: 21_000 + Math.floor(r() * 300_000), logs: [] };
    if (kind < 0.5) {
      const token = TOKEN[skewed(r, TOKENS)];
      const to = EOA[skewed(r, POOL)];
      const amount = BigInt(1 + Math.floor(r() * 1e6)) * 10n ** 12n;
      tx.to = token;
      tx.input = "0xa9059cbb" + to.slice(2).padStart(64, "0") + amount.toString(16).padStart(64, "0");
      tx.logs.push({ address: token, topics: [TRANSFER_TOPIC, topicOf(from), topicOf(to)], data: pad32(amount.toString(16)) });
      if (r() < 0.15) {
        const fee = TOKEN[skewed(r, TOKENS)];
        const feeTo = EOA[skewed(r, POOL)];
        tx.logs.push({ address: fee, topics: [TRANSFER_TOPIC, topicOf(from), topicOf(feeTo)], data: pad32((amount / 100n + 1n).toString(16)) });
      }
    } else if (kind < 0.75) {
      tx.to = EOA[skewed(r, POOL)];
      tx.value = BigInt(1 + Math.floor(r() * 1e6)) * 10n ** 12n;
    } else if (kind < 0.9) {
      tx.to = CONTRACT[skewed(r, CONTRACTS)];
      tx.input = "0x" + sha(`sel:${Math.floor(r() * 40)}`).slice(0, 8) + sha(`arg:${n}:${i}`);
      const events = Math.floor(r() * 3);
      for (let e = 0; e < events; e++) {
        const extra = Math.floor(r() * 3);
        const topics = [EVENT_TOPICS[Math.floor(r() * EVENT_TOPICS.length)]];
        for (let k = 0; k < extra; k++) topics.push("0x" + sha(`t:${n}:${i}:${e}:${k}`));
        tx.logs.push({ address: tx.to, topics, data: "0x" + sha(`d:${n}:${i}:${e}`).repeat(1 + (e % 2)) });
      }
    } else if (kind < 0.97) {
      const nft = NFT[Math.floor(r() * NFTS)];
      const to = EOA[skewed(r, POOL)];
      const tokenId = BigInt(Math.floor(r() * 5_000));
      tx.to = nft;
      tx.logs.push({ address: nft, topics: [TRANSFER_TOPIC, topicOf(from), topicOf(to), pad32(tokenId.toString(16))], data: "0x" });
      if (r() < 0.5) {
        // A Seaport fill: `from` sells `tokenId` to `to` for native currency.
        tx.to = SEAPORT;
        const price = BigInt(1 + Math.floor(r() * 1_000)) * 10n ** 15n;
        tx.value = price;
        const data = abi.encode(
          ["bytes32", "address", "tuple(uint8,address,uint256,uint256)[]", "tuple(uint8,address,uint256,uint256,address)[]"],
          ["0x" + sha(`order:${n}:${i}`), to, [[2, nft, tokenId, 1n]], [[0, "0x0000000000000000000000000000000000000000", 0n, price, from]]],
        );
        tx.logs.push({ address: SEAPORT, topics: [SEAPORT_TOPIC, topicOf(from), pad32("0")], data });
      }
    } else {
      // Contract creation: no `to`, no logs.
      tx.input = "0x6080604052348015600f57600080fd5b50" + sha(`code:${n}:${i}`).slice(0, 16);
    }
    txs.push(tx);
  }
  const ov = state.overrides[n];
  let out = txs;
  if (ov) {
    if (Array.isArray(ov.remove) && ov.remove.length) out = out.filter((t) => !ov.remove.includes(t.hash));
    if (Array.isArray(ov.add)) {
      for (const a of ov.add) {
        out.push({
          hash: a.hash,
          from: a.from,
          to: a.to ?? null,
          value: BigInt(a.value ?? "0"),
          input: a.input ?? "0x",
          nonce: a.nonce ?? 7,
          gas: a.gas ?? 50_000,
          logs: a.logs ?? [],
        });
      }
    }
  }
  let logIndex = 0;
  const content = out.map((t, idx) => ({ ...t, index: idx, logs: t.logs.map((l) => ({ ...l, logIndex: logIndex++ })) }));
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  cache.set(n, content);
  return content;
}

function txObject(n, t) {
  return {
    hash: t.hash,
    blockHash: blockHash(n),
    blockNumber: hexN(n),
    transactionIndex: hexN(t.index),
    from: t.from,
    to: t.to,
    value: hexN(t.value),
    nonce: hexN(t.nonce),
    gas: hexN(t.gas),
    gasPrice: "0x989680",
    input: t.input,
    type: "0x0",
    chainId: hexN(CHAIN_ID),
    v: "0x1b",
    r: SIG_R,
    s: SIG_S,
  };
}
function logObject(n, t, l) {
  return {
    address: l.address,
    topics: l.topics,
    data: l.data,
    blockNumber: hexN(n),
    blockHash: blockHash(n),
    transactionHash: t.hash,
    transactionIndex: hexN(t.index),
    logIndex: hexN(l.logIndex),
    removed: false,
  };
}
function blockObject(n, full) {
  const txs = contentOf(n);
  return {
    number: hexN(n),
    hash: blockHash(n),
    parentHash: n > 0 ? blockHash(n - 1) : "0x" + "00".repeat(32),
    nonce: "0x0000000000000000",
    sha3Uncles: "0x1dcc4de8dec75d7aab85b567b6ccd41ad312451b948a7413f0a142fd40d49347",
    logsBloom: "0x" + "00".repeat(256),
    transactionsRoot: "0x" + sha(`txr:${n}`),
    stateRoot: "0x" + sha(`str:${n}`),
    receiptsRoot: "0x" + sha(`rcr:${n}`),
    miner: "0xa4b000000000000000000073657175656e636572",
    difficulty: "0x1",
    totalDifficulty: hexN(n),
    extraData: "0x",
    size: hexN(600 + txs.length * 200),
    gasLimit: "0x4000000000000",
    gasUsed: hexN(txs.reduce((s, t) => s + t.gas, 0)),
    timestamp: hexN(tsOf(n)),
    baseFeePerGas: "0x989680",
    mixHash: "0x" + sha(`mix:${n}`),
    transactions: txs.map((t) => (full ? txObject(n, t) : t.hash)),
    uncles: [],
  };
}
function receiptObject(n, t) {
  const created = t.to === null ? getCreateAddress({ from: t.from, nonce: t.nonce }).toLowerCase() : null;
  return {
    transactionHash: t.hash,
    transactionIndex: hexN(t.index),
    blockHash: blockHash(n),
    blockNumber: hexN(n),
    from: t.from,
    to: t.to,
    cumulativeGasUsed: hexN(t.gas),
    gasUsed: hexN(Math.floor(t.gas * 0.7)),
    effectiveGasPrice: "0x989680",
    contractAddress: created,
    logs: t.logs.map((l) => logObject(n, t, l)),
    logsBloom: "0x" + "00".repeat(256),
    status: "0x1",
    type: "0x0",
  };
}

// ------------------------------------ RPC -----------------------------------

function blockTag(tag) {
  const h = head();
  if (tag === undefined || tag === "latest" || tag === "pending" || tag === "safe" || tag === "finalized") return h;
  if (tag === "earliest") return 0;
  const n = Number(BigInt(tag));
  return n;
}
const exists = (n) => Number.isSafeInteger(n) && n >= 0 && n <= head();
const lower = (a) => (typeof a === "string" ? a.toLowerCase() : a);

function getLogs(filter) {
  const from = blockTag(filter.fromBlock ?? "latest");
  const to = Math.min(blockTag(filter.toBlock ?? "latest"), head());
  if (to - from > 20_000) {
    const err = new Error("query exceeds the 20000-block range limit");
    err.code = -32005;
    throw err;
  }
  const addresses = filter.address ? (Array.isArray(filter.address) ? filter.address : [filter.address]).map(lower) : null;
  const topics = filter.topics ?? [];
  const out = [];
  for (let n = Math.max(from, state.n0); n <= to; n++) {
    // (blocks below n0 exist but are empty)
    for (const t of contentOf(n)) {
      for (const l of t.logs) {
        if (addresses && !addresses.includes(l.address.toLowerCase())) continue;
        let ok = true;
        for (let k = 0; k < topics.length && ok; k++) {
          const want = topics[k];
          if (want === null || want === undefined) continue;
          const have = l.topics[k]?.toLowerCase();
          ok = Array.isArray(want) ? want.map(lower).includes(have) : lower(want) === have;
        }
        if (ok) out.push(logObject(n, t, l));
      }
    }
  }
  return out;
}

const counters = { requests: 0, calls: 0, byMethod: {} };

function call(method, params = []) {
  counters.calls += 1;
  counters.byMethod[method] = (counters.byMethod[method] ?? 0) + 1;
  switch (method) {
    case "eth_chainId":
      return hexN(CHAIN_ID);
    case "net_version":
      return String(CHAIN_ID);
    case "eth_blockNumber":
      return hexN(head());
    case "eth_gasPrice":
      return "0x989680";
    case "eth_syncing":
      return false;
    case "eth_getBlockByNumber": {
      const n = blockTag(params[0]);
      return exists(n) ? blockObject(n, params[1] === true) : null;
    }
    case "eth_getBlockReceipts": {
      const n = blockTag(params[0]);
      return exists(n) ? contentOf(n).map((t) => receiptObject(n, t)) : null;
    }
    case "eth_getTransactionByHash":
    case "eth_getTransactionReceipt": {
      const p = parseTxHash(lower(params[0]));
      if (!p || !exists(p.n)) return null;
      const t = contentOf(p.n).find((x) => x.hash === lower(params[0]));
      if (!t) return null;
      return method === "eth_getTransactionByHash" ? txObject(p.n, t) : receiptObject(p.n, t);
    }
    case "eth_getLogs":
      return getLogs(params[0] ?? {});
    case "eth_getCode":
      return EOA_SET.has(lower(params[0])) ? "0x" : "0x6080604052348015600f57600080fd5b50";
    case "eth_call":
      return "0x";
    case "eth_getBalance":
      return "0x0";
    default: {
      const err = new Error(`the method ${method} does not exist/is not available`);
      err.code = -32601;
      throw err;
    }
  }
}

function answer(req) {
  try {
    return { jsonrpc: "2.0", id: req.id ?? null, result: call(req.method, req.params) };
  } catch (err) {
    return { jsonrpc: "2.0", id: req.id ?? null, error: { code: err.code ?? -32603, message: err.message } };
  }
}

// ------------------------------- Blockscout v2 ------------------------------

/** Newest-first blocks holding a target address's transactions, 50 per page. */
function blockscoutTransactions(address, query) {
  const k = TARGET.indexOf(address.toLowerCase());
  if (k < 0) return { items: [], next_page_params: null };
  const h = head();
  let n = query.get("block_number") ? Number(query.get("block_number")) - 1 : h;
  const items = [];
  for (; n >= state.n0 && items.length < 50; n--) {
    if (n % TARGET_EVERY !== 0 || (n / TARGET_EVERY) % TARGETS !== k) continue;
    const t = contentOf(n)[0];
    if (t && t.from === TARGET[k]) items.push({ hash: t.hash, block_number: n });
  }
  const last = items[items.length - 1];
  return { items, next_page_params: items.length === 50 && last ? { block_number: last.block_number } : null };
}

// ----------------------------------- control --------------------------------

function control(path, body) {
  switch (path) {
    case "/__ctl/state":
      return {
        head: head(),
        n0: state.n0,
        hist: state.hist,
        rate: currentRate(),
        clockOffsetMs,
        fakeNowSec: fakeNowSec(),
        headTs: tsOf(head()),
        targets: TARGET,
        tokens: TOKEN.slice(0, 5),
        eoas: EOA.slice(0, 20),
        nfts: NFT,
        counters,
      };
    case "/__ctl/rate": {
      const h = head();
      startSegment(h + 1, Math.max(0, Number(body.rate ?? 0)));
      saveState();
      return { head: h, rate: currentRate() };
    }
    case "/__ctl/clock": {
      // A clock jump: every process's preload reads the new offset within ~250 ms;
      // blocks produced from here on carry the new time.
      const h = head();
      const offsetMs = body.offsetMs !== undefined ? Number(body.offsetMs) : clockOffsetMs + Number(body.advanceMs ?? 0);
      writeClock(offsetMs);
      startSegment(h + 1, currentRate());
      saveState();
      return { head: h, clockOffsetMs, fakeNowSec: fakeNowSec() };
    }
    case "/__ctl/advance": {
      // Instant head jump of `blocks`, all stamped now; production then continues at the current rate.
      const h = head();
      const rate = currentRate();
      const blocks = Math.max(0, Number(body.blocks ?? 0));
      state.segments.push({ from: h + 1, ts0: Math.max(tsOf(h), fakeNowSec()), rate: 1e12, realStartMs: realNow() });
      state.segments.push({ from: h + 1 + blocks, ts0: Math.max(tsOf(h), fakeNowSec()), rate, realStartMs: realNow() });
      saveState();
      return { from: h + 1, head: head() };
    }
    case "/__ctl/override": {
      const n = Number(body.block);
      const prev = state.overrides[n] ?? {};
      state.overrides[n] = {
        version: body.version ?? prev.version ?? 0,
        add: body.add ?? prev.add ?? [],
        remove: body.remove ?? prev.remove ?? [],
      };
      cache.delete(n);
      saveState();
      return { block: n, override: state.overrides[n], content: contentOf(n).map((t) => t.hash) };
    }
    case "/__ctl/quiet": {
      // [from, to): empty blocks, so a rehearsal can move the head a million blocks in minutes.
      const from = Number(body.from);
      const to = Number(body.to);
      if (!(Number.isSafeInteger(from) && Number.isSafeInteger(to) && from < to)) return { error: "bad range" };
      if (from <= head()) return { error: `range starts at or below the head ${head()}: blocks already served cannot change` };
      state.quiet = [...(state.quiet ?? []), [from, to]];
      for (const k of cache.keys()) if (k >= from && k < to) cache.delete(k);
      saveState();
      return { quiet: state.quiet };
    }
    case "/__ctl/content": {
      const n = Number(body.block);
      return { block: n, ts: tsOf(n), hash: blockHash(n), txs: contentOf(n).map((t) => ({ hash: t.hash, from: t.from, to: t.to, logs: t.logs.length })) };
    }
    default:
      return null;
  }
}

// ----------------------------------- server ---------------------------------

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  const reply = (status, obj) => {
    const body = JSON.stringify(obj);
    res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
    res.end(body);
  };
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    counters.requests += 1;
    try {
      if (req.method === "GET" && url.pathname.startsWith("/api/v2/addresses/")) {
        const m = /^\/api\/v2\/addresses\/(0x[0-9a-fA-F]{40})\/transactions$/.exec(url.pathname);
        return reply(m ? 200 : 404, m ? blockscoutTransactions(m[1], url.searchParams) : { message: "not found" });
      }
      const text = Buffer.concat(chunks).toString("utf8");
      if (url.pathname.startsWith("/__ctl/")) {
        const out = control(url.pathname, text ? JSON.parse(text) : {});
        return reply(out ? 200 : 404, out ?? { error: "unknown control" });
      }
      const body = JSON.parse(text);
      return reply(200, Array.isArray(body) ? body.map(answer) : answer(body));
    } catch (err) {
      return reply(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: String(err?.message ?? err) } });
    }
  });
});
server.keepAliveTimeout = 60_000;
server.listen(PORT, "127.0.0.1", () => {
  console.log(JSON.stringify({ fakeChain: "listening", port: PORT, head: head(), n0: state.n0, hist: state.hist }));
});
setInterval(() => {
  readClock();
  saveState();
}, 1_000).unref();
process.on("SIGTERM", () => {
  saveState();
  process.exit(0);
});
process.on("SIGINT", () => {
  saveState();
  process.exit(0);
});
