#!/usr/bin/env node
/**
 * Robinhood Stock Token registry: generator and drift check.
 *
 * Builds swap/config/stock-tokens.json, the committed list the swap region block
 * (swap/domain/stock-tokens.ts) treats as Stock Tokens. Two sources, and every
 * entry is proven by the chain before it is written:
 *
 *   1. The issuer factory's `Deployed(bytes32 indexed uid, address stock, string
 *      name, string symbol)` log, address-filtered to the factory. Each new token's
 *      runtime code must hash (keccak256) to one of the file's issuer codehashes.
 *   2. Robinhood's official asset API. A listed address the factory never emitted
 *      is added only if its code hashes to a known issuer codehash; a listed
 *      address we already know must carry the same uid as its factory log.
 *
 * The list only ever grows. A token that leaves the API stays, with
 * `listed: false`. Trust anchors (factory, event topic, beacon, issuer codehashes)
 * are never derived from the network: they come from the committed file, or from
 * SEED below when the file does not exist yet. A new beacon or factory is a human
 * decision, verified against https://docs.robinhood.com/chain/contracts.
 *
 *   node scripts/stock-tokens/generate.mjs           incremental: factory logs since scannedToBlock, merge the API, write
 *   node scripts/stock-tokens/generate.mjs --full    rescan from block 0 and re-verify every token's code (never removes entries)
 *   node scripts/stock-tokens/generate.mjs --check   no write; exit 1 on drift or a FAIL, 2 on network failure, 0 clean
 *     [--rpc <url>]      Robinhood Chain RPC (default: the public endpoint)
 *     [--api <url>]      official asset API (default: https://api.robinhood.com/rhj/assets)
 *     [--eth-rpc <url>]  Ethereum RPC, needed only once the file lists a chain-1 issuer codehash
 *                        (falls back to ETHEREUM_RPC_URL)
 *
 * Gentle with the public RPC, which is also Nest's explorer heal fallback: calls
 * are sequential with a pause between them, and getLogs ranges stay at or under
 * 5,000,000 blocks (the endpoint rejects address-filtered ranges over 10,000,000).
 */

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, decodeEventLog, http, keccak256, parseAbiItem, toEventSelector } from "viem";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const REGISTRY_PATH = path.join(ROOT, "swap", "config", "stock-tokens.json");

const DEFAULT_RPC = "https://rpc.mainnet.chain.robinhood.com";
const DEFAULT_API = "https://api.robinhood.com/rhj/assets";
const CONTRACTS_PAGE = "https://docs.robinhood.com/chain/contracts";

const ROBINHOOD_CHAIN_ID = 4663;
const ETHEREUM_CHAIN_ID = 1;
/** Chains whose API deployments are considered. Must match swap/domain/chains.ts. */
const SUPPORTED_CHAIN_IDS = [ETHEREUM_CHAIN_ID, ROBINHOOD_CHAIN_ID];

const DEPLOYED_EVENT = parseAbiItem(
  "event Deployed(bytes32 indexed uid, address stock, string name, string symbol)"
);
const BEACON_SELECTOR = "0x59659e90"; // beacon()

const MAX_LOG_RANGE = 5_000_000;
/** Incremental scans re-read this many blocks below scannedToBlock, in case the tail reorged. */
const RESCAN_OVERLAP = 10_000;
const PAUSE_MS = 150;
/** Mirrors swap/domain/stock-tokens.ts: the app refuses to load a symbol outside this. */
const MAX_SYMBOL_LENGTH = 32;

/**
 * Trust anchors for a registry that does not exist yet. Verified 2026-10-07
 * against the chain: factory.beacon() returns the beacon below, and keccak256 of
 * NVDA's and WEEK's 283-byte runtime code is the codehash below. An existing file
 * always wins over these, so a human-added codehash survives every run.
 */
const SEED = {
  [ROBINHOOD_CHAIN_ID]: {
    factory: "0x4783c67b63de2b358ac5951a7d41f47a38f3c046",
    factoryEventTopic0: "0xd9b0c6a1c0de228715ad0fa09f3259686ee84f8cc675e03ef7e47a9cdafa76d6",
    beacon: "0xe10b6f6b275de231345c20d14ab812db62151b00",
    issuerCodehashes: ["0x6c1fdd40002dcb440c7fff6a84171404d279ccb057803b65826f7546acd65630"],
  },
};

const HEX40 = /^0x[0-9a-f]{40}$/;
const HEX64 = /^0x[0-9a-f]{64}$/;

class NetworkError extends Error {}
class UsageError extends Error {}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A URL fit to print or commit: no credentials, no query, and no path for RPCs (keyed RPC URLs carry the key there). */
function publicUrl(url, keepPath) {
  try {
    const u = new URL(url);
    return keepPath ? `${u.origin}${u.pathname}` : u.origin;
  } catch {
    return "(unparseable url)";
  }
}

function parseArgs(argv) {
  const out = {
    full: false,
    check: false,
    rpc: DEFAULT_RPC,
    api: DEFAULT_API,
    ethRpc: process.env.ETHEREUM_RPC_URL?.trim() || null,
  };
  const value = (i, flag) => {
    const v = argv[i];
    if (!v || v.startsWith("--")) throw new UsageError(`${flag} needs a value`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--full") out.full = true;
    else if (a === "--check") out.check = true;
    else if (a === "--rpc") out.rpc = value(++i, a);
    else if (a === "--api") out.api = value(++i, a);
    else if (a === "--eth-rpc") out.ethRpc = value(++i, a);
    else throw new UsageError(`unknown argument: ${a}`);
  }
  return out;
}

/* ── Registry file ──────────────────────────────────────────────────────── */

function assertRegistryShape(raw) {
  const bad = (msg) => {
    throw new Error(`${path.relative(ROOT, REGISTRY_PATH)} is malformed: ${msg}`);
  };
  if (!raw || typeof raw !== "object") bad("not an object");
  if (raw.version !== 1) bad("version must be 1");
  if (!raw.chains || typeof raw.chains !== "object") bad("chains missing");
  for (const [cid, chain] of Object.entries(raw.chains)) {
    if (!/^\d+$/.test(cid)) bad(`chain key ${cid} is not a chain id`);
    if (!Array.isArray(chain.issuerCodehashes) || chain.issuerCodehashes.length === 0) {
      bad(`chain ${cid}: issuerCodehashes must be a non-empty array`);
    }
    for (const h of chain.issuerCodehashes) if (!HEX64.test(h)) bad(`chain ${cid}: codehash ${h} is not lower-case hex64`);
    for (const f of ["factory", "beacon"]) {
      if (chain[f] !== undefined && !HEX40.test(chain[f])) bad(`chain ${cid}: ${f} is not lower-case hex40`);
    }
    if (chain.factoryEventTopic0 !== undefined && !HEX64.test(chain.factoryEventTopic0)) {
      bad(`chain ${cid}: factoryEventTopic0 is not lower-case hex64`);
    }
    if (chain.scannedToBlock !== undefined && !Number.isSafeInteger(chain.scannedToBlock)) {
      bad(`chain ${cid}: scannedToBlock is not an integer`);
    }
    for (const [addr, t] of Object.entries(chain.tokens ?? {})) {
      if (!HEX40.test(addr)) bad(`chain ${cid}: token key ${addr} is not lower-case hex40`);
      if (!validSymbol(t.symbol)) bad(`chain ${cid}: ${addr} has an invalid symbol`);
      if (!HEX64.test(t.uid)) bad(`chain ${cid}: ${addr} uid is not lower-case hex64`);
      if (typeof t.listed !== "boolean") bad(`chain ${cid}: ${addr} listed is not a boolean`);
    }
  }
}

function validSymbol(s) {
  return (
    typeof s === "string" &&
    s.length >= 1 &&
    s.length <= MAX_SYMBOL_LENGTH &&
    // No control or format characters (bidi overrides included): symbols are issuer-emitted, but still data.
    !/[\p{Cc}\p{Cf}]/u.test(s) &&
    s.trim() === s
  );
}

function loadRegistry() {
  if (!existsSync(REGISTRY_PATH)) return null;
  const raw = JSON.parse(readFileSync(REGISTRY_PATH, "utf8"));
  assertRegistryShape(raw);
  return raw;
}

/** Deterministic: fixed key order, tokens sorted by address, one token per line. */
function serialize(registry) {
  const s = JSON.stringify;
  const lines = [
    "{",
    `  "version": 1,`,
    `  "generatedAt": ${s(registry.generatedAt)},`,
    `  "sources": { "api": ${s(registry.sources.api)}, "rpc": ${s(registry.sources.rpc)} },`,
    `  "chains": {`,
  ];
  const chainIds = Object.keys(registry.chains).sort((a, b) => Number(a) - Number(b));
  chainIds.forEach((cid, ci) => {
    const c = registry.chains[cid];
    lines.push(`    ${s(cid)}: {`);
    if (c.factory !== undefined) lines.push(`      "factory": ${s(c.factory)},`);
    if (c.factoryEventTopic0 !== undefined) lines.push(`      "factoryEventTopic0": ${s(c.factoryEventTopic0)},`);
    if (c.beacon !== undefined) lines.push(`      "beacon": ${s(c.beacon)},`);
    lines.push(`      "issuerCodehashes": [${[...c.issuerCodehashes].sort().map((h) => s(h)).join(", ")}],`);
    if (c.scannedToBlock !== undefined) lines.push(`      "scannedToBlock": ${c.scannedToBlock},`);
    const addrs = Object.keys(c.tokens).sort();
    if (addrs.length === 0) {
      lines.push(`      "tokens": {}`);
    } else {
      lines.push(`      "tokens": {`);
      addrs.forEach((a, i) => {
        const t = c.tokens[a];
        const comma = i < addrs.length - 1 ? "," : "";
        lines.push(`        ${s(a)}: { "symbol": ${s(t.symbol)}, "uid": ${s(t.uid)}, "listed": ${t.listed} }${comma}`);
      });
      lines.push(`      }`);
    }
    lines.push(`    }${ci < chainIds.length - 1 ? "," : ""}`);
  });
  lines.push("  }", "}", "");
  return lines.join("\n");
}

/* ── Network ─────────────────────────────────────────────────────────────── */

function rpcClient(url) {
  return createPublicClient({ transport: http(url, { timeout: 60_000, retryCount: 2, retryDelay: 1_000 }) });
}

async function rpc(client, method, params) {
  try {
    const result = await client.request({ method, params });
    await sleep(PAUSE_MS);
    return result;
  } catch (e) {
    throw new NetworkError(`${method} failed: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
  }
}

async function codeHash(client, address) {
  const code = await rpc(client, "eth_getCode", [address, "latest"]);
  if (typeof code !== "string" || code === "0x") return null;
  return keccak256(code).toLowerCase();
}

async function fetchApiAssets(url) {
  let res;
  try {
    res = await fetch(url, {
      headers: { accept: "application/json", "user-agent": "nest-stock-token-registry/1" },
      signal: AbortSignal.timeout(30_000),
    });
  } catch (e) {
    throw new NetworkError(`asset API unreachable: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!res.ok) throw new NetworkError(`asset API answered HTTP ${res.status}`);
  let json;
  try {
    json = await res.json();
  } catch {
    throw new NetworkError("asset API returned invalid JSON");
  }
  if (!json || !Array.isArray(json.assets)) throw new NetworkError("asset API response has no assets[] array");
  return json.assets;
}

/* ── Generation ──────────────────────────────────────────────────────────── */

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const existing = loadRegistry();
  const fails = [];
  const notes = [];

  // Working copy. Trust anchors always come from the file (or SEED); tokens start
  // empty for --full so every one of them is re-proven, then the old entries are
  // carried back in (the list never shrinks).
  const chains = new Map();
  const configIds = new Set([
    ...Object.keys(existing?.chains ?? {}).map(Number),
    ...(existing ? [] : Object.keys(SEED).map(Number)),
  ]);
  for (const cid of configIds) {
    const src = existing?.chains?.[cid] ?? SEED[cid];
    chains.set(cid, {
      factory: src.factory,
      factoryEventTopic0: src.factoryEventTopic0,
      beacon: src.beacon,
      issuerCodehashes: new Set(src.issuerCodehashes.map((h) => h.toLowerCase())),
      scannedToBlock: args.full ? undefined : src.scannedToBlock,
      tokens: new Map(args.full ? [] : Object.entries(src.tokens ?? {}).map(([a, t]) => [a, { ...t }])),
    });
  }

  const rh = rpcClient(args.rpc);
  const eth = args.ethRpc ? rpcClient(args.ethRpc) : null;
  const clientFor = (cid) => (cid === ROBINHOOD_CHAIN_ID ? rh : cid === ETHEREUM_CHAIN_ID ? eth : null);

  const head = Number(BigInt(await rpc(rh, "eth_blockNumber", [])));
  console.log(`stock-tokens: Robinhood Chain head ${head.toLocaleString("en-US")} via ${publicUrl(args.rpc, false)}`);

  // 1. Factory logs (Robinhood Chain; a chain-1 factory would need its own head).
  for (const [cid, c] of chains) {
    if (!c.factory || !c.factoryEventTopic0) continue;
    if (cid !== ROBINHOOD_CHAIN_ID) {
      fails.push(`chain ${cid}: factory scanning is only implemented for chain ${ROBINHOOD_CHAIN_ID}`);
      continue;
    }
    const topic = toEventSelector(DEPLOYED_EVENT).toLowerCase();
    if (topic !== c.factoryEventTopic0) {
      fails.push(`chain ${cid}: factoryEventTopic0 ${c.factoryEventTopic0} is not Deployed(bytes32,address,string,string) (${topic})`);
      continue;
    }
    if (c.beacon) {
      const ret = await rpc(rh, "eth_call", [{ to: c.factory, data: BEACON_SELECTOR }, "latest"]);
      const beacon = typeof ret === "string" && ret.length >= 66 ? `0x${ret.slice(-40)}`.toLowerCase() : null;
      if (beacon !== c.beacon) {
        fails.push(
          `chain ${cid}: factory.beacon() is ${beacon ?? "unreadable"}, the file says ${c.beacon}. ` +
            `Verify the new beacon on ${CONTRACTS_PAGE}, then update beacon and issuerCodehashes by hand.`
        );
      }
    }

    const from = c.scannedToBlock === undefined ? 0 : Math.max(0, c.scannedToBlock + 1 - RESCAN_OVERLAP);
    const seen = new Map();
    for (let start = from; start <= head; start += MAX_LOG_RANGE) {
      const end = Math.min(head, start + MAX_LOG_RANGE - 1);
      const logs = await rpc(rh, "eth_getLogs", [
        { address: c.factory, topics: [topic], fromBlock: `0x${start.toString(16)}`, toBlock: `0x${end.toString(16)}` },
      ]);
      for (const log of logs) {
        let decoded;
        try {
          decoded = decodeEventLog({ abi: [DEPLOYED_EVENT], data: log.data, topics: log.topics, strict: true });
        } catch {
          fails.push(`chain ${cid}: undecodable Deployed log in tx ${log.transactionHash}`);
          continue;
        }
        const stock = decoded.args.stock.toLowerCase();
        const uid = decoded.args.uid.toLowerCase();
        const prior = seen.get(stock);
        if (prior && prior.uid !== uid) fails.push(`chain ${cid}: ${stock} was deployed twice with different uids`);
        seen.set(stock, { uid, symbol: decoded.args.symbol });
      }
    }
    console.log(
      `stock-tokens: chain ${cid}: ${seen.size} Deployed log(s) in blocks ${from.toLocaleString("en-US")}..${head.toLocaleString("en-US")}`
    );

    for (const [stock, d] of seen) {
      if (!validSymbol(d.symbol)) {
        fails.push(`chain ${cid}: ${stock} emitted a symbol the app cannot load (empty, over ${MAX_SYMBOL_LENGTH} chars, or control characters)`);
        continue;
      }
      const known = c.tokens.get(stock);
      if (known) {
        if (known.uid !== d.uid) fails.push(`chain ${cid}: ${stock} uid ${d.uid} in the log, ${known.uid} in the file`);
        known.symbol = d.symbol; // the issuer-emitted symbol is authoritative
        continue;
      }
      const hash = await codeHash(rh, stock);
      if (!hash || !c.issuerCodehashes.has(hash)) {
        fails.push(`chain ${cid}: factory token with unknown code: ${stock} (${d.symbol}) hashes to ${hash ?? "no code"}`);
        continue;
      }
      c.tokens.set(stock, { symbol: d.symbol, uid: d.uid, listed: false });
    }
    c.scannedToBlock = head;
  }

  // 2. Official API.
  const assets = await fetchApiAssets(args.api);
  const listedKeys = new Set();
  let apiDeployments = 0;
  for (const asset of assets) {
    const id = typeof asset?.id === "string" ? asset.id.toLowerCase() : "";
    const symbol = asset?.tokenSymbol;
    for (const dep of Array.isArray(asset?.deployments) ? asset.deployments : []) {
      const cid = Number(dep?.chainId);
      if (!SUPPORTED_CHAIN_IDS.includes(cid)) continue;
      apiDeployments++;
      const addr = typeof dep.contractAddress === "string" ? dep.contractAddress.toLowerCase() : "";
      if (!HEX40.test(addr) || !HEX64.test(id)) {
        fails.push(`API asset ${JSON.stringify(symbol)} has a malformed id or contract address`);
        continue;
      }
      listedKeys.add(`${cid}:${addr}`);
      const c = chains.get(cid);
      const known = c?.tokens.get(addr);
      if (known) {
        if (known.uid !== id) fails.push(`chain ${cid}: ${addr} uid ${known.uid} in the registry, ${id} in the API`);
        if (known.symbol !== symbol) notes.push(`chain ${cid}: ${addr} is ${known.symbol} on-chain and ${symbol} in the API (registry keeps the issuer-emitted symbol)`);
        continue;
      }
      const unknownCode =
        `API token with unknown code: ${addr} (${symbol}) on chain ${cid}: new beacon? ` +
        `Verify on ${CONTRACTS_PAGE} and add its codehash`;
      if (!c || c.issuerCodehashes.size === 0) {
        fails.push(`${unknownCode} (the file has no issuer codehash for chain ${cid})`);
        continue;
      }
      const client = clientFor(cid);
      if (!client) {
        fails.push(`chain ${cid}: ${addr} (${symbol}) needs --eth-rpc (or ETHEREUM_RPC_URL) to verify its code`);
        continue;
      }
      if (!validSymbol(symbol)) {
        fails.push(`chain ${cid}: API symbol for ${addr} cannot be loaded by the app`);
        continue;
      }
      const hash = await codeHash(client, addr);
      if (!hash || !c.issuerCodehashes.has(hash)) {
        fails.push(`${unknownCode} (it hashes to ${hash ?? "no code"})`);
        continue;
      }
      c.tokens.set(addr, { symbol, uid: id, listed: true });
    }
  }

  // An outage page or an emptied response must not read as "everything was delisted".
  const previouslyListed = existing
    ? Object.values(existing.chains).reduce((n, ch) => n + Object.values(ch.tokens ?? {}).filter((t) => t.listed).length, 0)
    : 0;
  if (apiDeployments === 0 || apiDeployments < previouslyListed / 2) {
    throw new NetworkError(
      `asset API listed ${apiDeployments} deployment(s) on supported chains against ${previouslyListed} listed in the file; refusing to treat that as delisting`
    );
  }

  // 3. listed flags, then (for --full) carry back anything the rescan did not re-find.
  for (const [cid, c] of chains) {
    for (const [addr, t] of c.tokens) t.listed = listedKeys.has(`${cid}:${addr}`);
  }
  if (args.full && existing) {
    for (const [cidStr, oldChain] of Object.entries(existing.chains)) {
      const cid = Number(cidStr);
      const c = chains.get(cid);
      for (const [addr, t] of Object.entries(oldChain.tokens ?? {})) {
        if (c.tokens.has(addr)) continue;
        const client = clientFor(cid);
        const hash = client ? await codeHash(client, addr) : null;
        if (!hash || !c.issuerCodehashes.has(hash)) {
          fails.push(`chain ${cid}: registry token ${addr} (${t.symbol}) is no longer proven: code hashes to ${hash ?? "no code / no RPC"}`);
        }
        notes.push(`chain ${cid}: ${addr} (${t.symbol}) kept from the file; neither the log nor the API produced it`);
        c.tokens.set(addr, { ...t, listed: listedKeys.has(`${cid}:${addr}`) });
      }
    }
  }

  const next = {
    version: 1,
    generatedAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    sources: { api: publicUrl(args.api, true), rpc: publicUrl(args.rpc, false) },
    chains: Object.fromEntries(
      [...chains].map(([cid, c]) => [
        String(cid),
        {
          factory: c.factory,
          factoryEventTopic0: c.factoryEventTopic0,
          beacon: c.beacon,
          issuerCodehashes: [...c.issuerCodehashes],
          scannedToBlock: c.scannedToBlock,
          tokens: Object.fromEntries(c.tokens),
        },
      ])
    ),
  };

  const drift = diff(existing, next);
  report(next, drift, fails, notes);

  if (fails.length > 0) {
    console.error(`stock-tokens: ${fails.length} FAIL(s); ${args.check ? "drift check failed" : "nothing written"}`);
    return 1;
  }
  if (args.check) {
    if (drift.length > 0) {
      console.error(
        `stock-tokens: DRIFT: ${drift.length} change(s) vs the committed file. ` +
          "Run `node scripts/stock-tokens/generate.mjs`, review the diff and open a PR to staging."
      );
      return 1;
    }
    console.log("stock-tokens: no drift");
    return 0;
  }
  const tmp = `${REGISTRY_PATH}.tmp`;
  writeFileSync(tmp, serialize(next));
  renameSync(tmp, REGISTRY_PATH);
  console.log(`stock-tokens: wrote ${path.relative(ROOT, REGISTRY_PATH)} (${drift.length} semantic change(s))`);
  return 0;
}

/** Semantic changes only: token set, symbols, uids, listed flags and codehashes. Ignores generatedAt and scannedToBlock. */
function diff(before, after) {
  const out = [];
  const chainIds = new Set([...Object.keys(before?.chains ?? {}), ...Object.keys(after.chains)]);
  for (const cid of chainIds) {
    const b = before?.chains?.[cid];
    const a = after.chains[cid];
    const bh = new Set(b?.issuerCodehashes ?? []);
    const ah = new Set(a?.issuerCodehashes ?? []);
    for (const h of ah) if (!bh.has(h)) out.push(`chain ${cid}: + codehash ${h}`);
    for (const h of bh) if (!ah.has(h)) out.push(`chain ${cid}: - codehash ${h}`);
    const bt = b?.tokens ?? {};
    const at = a?.tokens ?? {};
    for (const [addr, t] of Object.entries(at)) {
      const old = bt[addr];
      if (!old) {
        out.push(`chain ${cid}: + ${addr} ${t.symbol} (${t.listed ? "listed" : "unlisted"})`);
        continue;
      }
      if (old.symbol !== t.symbol) out.push(`chain ${cid}: ~ ${addr} symbol ${old.symbol} -> ${t.symbol}`);
      if (old.uid !== t.uid) out.push(`chain ${cid}: ~ ${addr} uid ${old.uid} -> ${t.uid}`);
      if (old.listed !== t.listed) out.push(`chain ${cid}: ~ ${addr} ${t.symbol} listed ${old.listed} -> ${t.listed}`);
    }
    // Never expected (the list only grows); reported so a bug here cannot pass silently.
    for (const addr of Object.keys(bt)) if (!at[addr]) out.push(`chain ${cid}: - ${addr} ${bt[addr].symbol} (REMOVED)`);
  }
  return out;
}

function report(next, drift, fails, notes) {
  for (const [cid, c] of Object.entries(next.chains)) {
    const tokens = Object.values(c.tokens);
    const listed = tokens.filter((t) => t.listed).length;
    console.log(
      `stock-tokens: chain ${cid}: ${tokens.length} tokens (${listed} listed, ${tokens.length - listed} unlisted); ` +
        `codehashes ${c.issuerCodehashes.join(", ")}; scannedToBlock ${c.scannedToBlock ?? "-"}`
    );
  }
  for (const line of drift) console.log(`  ${line}`);
  for (const line of notes) console.log(`  note: ${line}`);
  for (const line of fails) console.error(`  FAIL ${line}`);
}

main()
  .then((code) => process.exit(code))
  .catch((e) => {
    if (e instanceof UsageError) {
      console.error(`stock-tokens: ${e.message}`);
      console.error("usage: node scripts/stock-tokens/generate.mjs [--full] [--check] [--rpc <url>] [--api <url>] [--eth-rpc <url>]");
      process.exit(2);
    }
    if (e instanceof NetworkError) {
      console.error(`stock-tokens: network failure: ${e.message}`);
      process.exit(2);
    }
    console.error(`stock-tokens: FAIL ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  });
