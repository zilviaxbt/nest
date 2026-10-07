import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { SEAPORT_ORDER_FULFILLED_TOPIC } from "./decoders/seaport";
import { venueBySlug } from "./venueRegistry";

/*
 * scripts/backfill-nft-sales.mjs is a standalone operator script (no imports
 * from src/, top-level side effects), so it is driven as a black box: a
 * DRY-RUN, which never connects to a database, against a local fake JSON-RPC
 * that ignores the address filter, read back from the script's DONE line.
 */
const BACKEND = join(__dirname, "..", "..");
const SCRIPT = join(BACKEND, "scripts", "backfill-nft-sales.mjs");
/** While HostDudes' production HOLD marker exists the script refuses to run at all. */
const HOLD = join(BACKEND, "..", "infra", "robinhood-nitro", "HOLD");

const SEAPORT = venueBySlug("seaport")!.settlementContracts[0];
const SELLER = "0x1111111111111111111111111111111111111111";
const BUYER = "0x2222222222222222222222222222222222222222";
const NFT = "0x4444444444444444444444444444444444444444";
const LOOKALIKE = "0x9999999999999999999999999999999999999999";

const word = (v: bigint | string): string =>
  (typeof v === "bigint" ? v.toString(16) : v.slice(2).toLowerCase()).padStart(64, "0");

/** A listing: `seller` offers NFT #1 to the event recipient `buyer` for 1 native unit. */
function listingLog(address: string, logIndex: number, buyer: string, seller: string): Record<string, unknown> {
  const data =
    "0x" +
    "ab".repeat(32) +
    word(buyer) +
    word(4n * 32n) + // offer array offset
    word(9n * 32n) + // consideration array offset
    word(1n) + word(2n) + word(NFT) + word(1n) + word(1n) +
    word(1n) + word(0n) + word("0x" + "0".repeat(40)) + word(0n) + word(10n ** 18n) + word(seller);
  return {
    address,
    topics: [SEAPORT_ORDER_FULFILLED_TOPIC, "0x" + word(seller), "0x" + word("0x" + "7".repeat(40))],
    data,
    blockNumber: "0x5",
    transactionHash: "0x" + logIndex.toString(16).padStart(64, "0"),
    logIndex: "0x" + logIndex.toString(16),
  };
}

const getLogsFilters: unknown[] = [];
let server: Server;
let rpcUrl = "";

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString()));
    req.on("end", () => {
      const msg = JSON.parse(body) as { id: number; method: string; params: unknown[] };
      let result: unknown = null;
      if (msg.method === "eth_blockNumber") result = "0xf";
      if (msg.method === "eth_getLogs") {
        getLogsFilters.push(msg.params[0]);
        result = [
          // A genuine fill, its emitter in checksum-style upper case.
          listingLog("0x" + SEAPORT.slice(2).toUpperCase(), 1, BUYER, SELLER),
          // The seller's mirror leg of an offer accepted through matchAdvancedOrders.
          listingLog(SEAPORT, 2, SELLER, SELLER),
          // A look-alike from another contract; this fake ignores the address filter.
          listingLog(LOOKALIKE, 3, BUYER, SELLER),
        ];
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  rpcUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** Run the script with these arguments; resolves with its exit code and output. */
function runScript(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], {
      cwd: BACKEND,
      // Set, so dotenv cannot fill them from a developer's backend/.env: no
      // real node and no database are ever within reach of this run.
      env: { ...process.env, RPC_URL: "", EXPLORER_DATABASE_URL: "" },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

describe("scripts/backfill-nft-sales.mjs (dry run against a fake node)", () => {
  it.skipIf(existsSync(HOLD))(
    "writes only the registered emitter's fills and skips the seller's mirror legs the live normalizer drops",
    async () => {
      const run = await runScript(["--rpc", rpcUrl, "--from", "0", "--to", "15", "--pace-ms", "0"]);
      expect(run.code, run.stderr).toBe(0);
      const done = run.stdout.split("\n").find((line) => line.startsWith("DONE:")) ?? "";
      const counts = Object.fromEntries([...done.matchAll(/(\w+)=(\d+)/g)].map((m) => [m[1], Number(m[2])]));
      expect(counts).toEqual({ logs: 3, saleRows: 1, undecodable: 0, foreignEmitter: 1, selfTrade: 1 });
      expect(getLogsFilters).toEqual([
        { fromBlock: "0x0", toBlock: "0xf", address: SEAPORT, topics: [[SEAPORT_ORDER_FULFILLED_TOPIC]] },
      ]);
    },
    30_000,
  );
});
