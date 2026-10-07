/**
 * SERVER-ONLY. Robinhood Stock Token identity for the swap region block.
 *
 * A token is a Stock Token when, keyed by (chainId, lower-case address) exactly
 * like tokenKey():
 *   1. it is in the committed registry swap/config/stock-tokens.json (generated
 *      by scripts/stock-tokens/generate.mjs from the issuer factory's Deployed
 *      log plus Robinhood's official API; entries are only ever added), or
 *   2. it is in the add-only SWAP_STOCK_TOKENS_EXTRA env list, or
 *   3. keccak256 of its runtime code is one of the registry's issuer proxy
 *      codehashes for that chain (catches an issuer token listed after the
 *      registry was generated, at zero extra RPC cost: the resolver already
 *      fetched the code).
 *
 * symbol() and name() are never read for identity: deployers control them (74
 * impostors carry the "• Robinhood Token" suffix). The rule only ever BLOCKS; a
 * byte-identical copy of the issuer proxy deployed by someone else is
 * over-blocked, which is the safe direction.
 */

import { z } from "zod";
import { regionTicker } from "@/lib/swap/region-copy";
import registryJson from "../config/stock-tokens.json";
import { getRegionConfig } from "../config/region-config";
import { swapLogger } from "../observability/logger";
import { isNativeAddress } from "./native-token";
import { tokenKey, type TokenRef } from "./token-ref";

export type StockSource = "list" | "extra" | "codehash";

export interface StockVerdict {
  readonly isStock: boolean;
  /** Which rule matched; null when the token is not a Stock Token. */
  readonly source: StockSource | null;
  /** Registry or env symbol (issuer-emitted). Null for codehash-only matches: display falls back to the on-chain symbol. */
  readonly symbol: string | null;
}

const HEX40 = /^0x[0-9a-f]{40}$/;
const HEX64 = /^0x[0-9a-f]{64}$/;

const registrySchema = z
  .object({
    version: z.literal(1),
    generatedAt: z.string(),
    sources: z.object({ api: z.string(), rpc: z.string() }),
    chains: z.record(
      z.string().regex(/^\d+$/, "chain keys are chain ids"),
      z
        .object({
          factory: z.string().regex(HEX40).optional(),
          factoryEventTopic0: z.string().regex(HEX64).optional(),
          beacon: z.string().regex(HEX40).optional(),
          issuerCodehashes: z.array(z.string().regex(HEX64, "codehashes are lower-case hex64")),
          scannedToBlock: z.number().int().nonnegative().optional(),
          tokens: z.record(
            z.string().regex(HEX40, "token keys are lower-case addresses"),
            z
              .object({
                symbol: z.string().min(1).max(32),
                uid: z.string().regex(HEX64),
                listed: z.boolean(),
              })
              .strict()
          ),
        })
        .strict()
    ),
  })
  .strict();

export type StockTokenRegistry = z.infer<typeof registrySchema>;

/** Validate a registry document. Throws a readable error; a malformed committed file must fail loudly at load. */
export function parseStockTokenRegistry(raw: unknown): StockTokenRegistry {
  const parsed = registrySchema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new Error(
      `swap/config/stock-tokens.json is invalid at ${first?.path.join(".") || "(root)"}: ${first?.message ?? "unknown error"}`
    );
  }
  return parsed.data;
}

export const STOCK_TOKEN_REGISTRY: StockTokenRegistry = parseStockTokenRegistry(registryJson);

const LISTED = new Map<number, ReadonlyMap<string, { symbol: string; listed: boolean }>>();
const CODEHASHES = new Map<number, ReadonlySet<string>>();
for (const [cid, chain] of Object.entries(STOCK_TOKEN_REGISTRY.chains)) {
  LISTED.set(Number(cid), new Map(Object.entries(chain.tokens)));
  CODEHASHES.set(Number(cid), new Set(chain.issuerCodehashes));
}

const NOT_STOCK: StockVerdict = { isStock: false, source: null, symbol: null };

/**
 * Classify one side of a swap. Pure in-memory lookups: the only I/O behind a
 * codehash is the getCode the TokenResolver already performed (and cached).
 */
export function classifyStockToken(
  chainId: number,
  address: string,
  codeHash?: string | null
): StockVerdict {
  if (isNativeAddress(address)) return NOT_STOCK;
  const key = tokenKey(chainId, address);
  const lower = key.slice(key.indexOf(":") + 1);

  const listed = LISTED.get(chainId)?.get(lower);
  if (listed) return { isStock: true, source: "list", symbol: listed.symbol };

  const extra = getRegionConfig().stockTokenExtras.get(key);
  if (extra) return { isStock: true, source: "extra", symbol: extra.symbol };

  if (codeHash && CODEHASHES.get(chainId)?.has(codeHash.toLowerCase())) {
    return { isStock: true, source: "codehash", symbol: null };
  }
  return NOT_STOCK;
}

/** Addresses already reported this process. Bounded: cleared when full. */
const noted = new Set<string>();
const MAX_NOTED = 1000;

/**
 * Log, once per address per process, an issuer token that only the codehash
 * caught: the registry is behind and should be regenerated
 * (`node scripts/stock-tokens/generate.mjs`). Logged whatever the requester's
 * country, so the signal does not depend on who asked.
 */
export function noteUnlistedStockToken(token: Pick<TokenRef, "chainId" | "address" | "symbol">, stock: StockVerdict): void {
  if (stock.source !== "codehash") return;
  const key = tokenKey(token.chainId, token.address);
  if (noted.has(key)) return;
  if (noted.size >= MAX_NOTED) noted.clear();
  noted.add(key);
  swapLogger.warn("stock_token.unlisted", {
    chainId: token.chainId,
    address: key.slice(key.indexOf(":") + 1),
    symbol: regionTicker(token.symbol),
  });
}

/** Test-only: forget which unlisted tokens were already reported. */
export function resetUnlistedStockTokenNotes(): void {
  noted.clear();
}
