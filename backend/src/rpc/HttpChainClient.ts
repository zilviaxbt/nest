import { Agent as HttpAgent } from "node:http";
import { Agent as HttpsAgent } from "node:https";

import { FetchRequest, JsonRpcProvider, Network, toQuantity } from "ethers";

import type { IChainClient, ILogger, IMetrics, LogFilter, SyncStatus } from "../interfaces";
import { urlRedactor } from "../shared/redact";
import type { ChainNetwork, Log, RpcBlock, RpcReceipt, RpcTransaction } from "../types";
import { RateLimiter, Semaphore } from "../utils";

/**
 * The only error {@link HttpChainClient} lets escape. Its message has been
 * scrubbed of the client's endpoint URL (a hosted provider's API key is a path
 * segment), and it deliberately carries no `cause`: an ethers error holds the
 * URL in its own message, in `info.requestUrl` and behind its `request`.
 *
 * `code` is "CALL_EXCEPTION" exactly when the raw error was classified as a
 * deterministic revert, and nothing otherwise; {@link isDeterministicRevert}
 * reads it instead of the message. No other ethers code may cross: Contracts
 * reads the decode-layer codes (BAD_DATA, BUFFER_OVERRUN, NUMERIC_FAULT,
 * INVALID_ARGUMENT, UNEXPECTED_ARGUMENT) as "the contract answered bytes that
 * do not decode" and persists a fallback such as decimals 18, but ethers raises
 * those same codes for a provider reply that never reached a contract: a
 * gateway rejection with `id: null` is BAD_DATA "missing response", a
 * `result: null` is INVALID_ARGUMENT.
 */
export class RpcCallError extends Error {
  public readonly code: "CALL_EXCEPTION" | undefined;

  constructor(message: string, code: "CALL_EXCEPTION" | undefined) {
    super(message);
    this.name = "RpcCallError";
    this.code = code;
  }
}

export interface HttpChainClientOptions {
  readonly url: string;
  readonly chainId?: number | undefined;
  /** Max attempts per RPC call before giving up. */
  readonly maxRetries?: number;
  /** Base backoff between retries (ms). */
  readonly retryDelayMs?: number;
  /** Max concurrent in-flight RPC requests (protects rate-limited endpoints). */
  readonly maxConcurrency?: number;
  /**
   * Sustained average RPC calls per second, evenly paced across ALL callers.
   * This is the primary defence against the endpoint's token-bucket rate limit:
   * even pacing at/below this rate avoids 429s entirely, whereas bursts (which a
   * concurrency cap alone permits) trigger a punishing 429 storm.
   *
   * 0 disables pacing entirely (self-hosted node): request rate is the wrong
   * knob against a local node — there is no token bucket to appease, and even
   * pacing only adds artificial latency. The concurrency semaphore (which
   * bounds the actual in-flight load on the node) stays as the only governor.
   */
  readonly maxRps?: number;
  /**
   * Burst ceiling: how many calls may fire back-to-back after an idle gap
   * before even pacing resumes. Defaults to 24, tuned against Dwellir's burst
   * tolerance; raise it for endpoints with real burst headroom. Irrelevant when
   * `maxRps` is 0 (unpaced).
   */
  readonly maxBurst?: number;
  /**
   * ethers `batchMaxCount` — how many JSON-RPC calls may share one HTTP
   * request. Defaults to 1 (batching OFF): geth-lineage servers execute a
   * batch's items sequentially in a single handler, so batching can REDUCE
   * parallelism vs. concurrent single calls. Benchmark knob only.
   */
  readonly batchMaxCount?: number;
  /** Extra backoff applied when the endpoint returns HTTP 429. */
  readonly rateLimitDelayMs?: number;
  /**
   * Per-request HTTP timeout (ms). ethers' FetchRequest defaults to 300_000 —
   * five minutes — which is calibrated for flaky public gateways, not for a
   * node one WireGuard hop away. A blackholed WG peer sends no RST, so without
   * a real timeout every in-flight request (up to maxConcurrency of them)
   * silently hangs for the full five minutes before the retry layer even
   * learns anything went wrong. 30s is generous for an endpoint whose p95 is
   * ~62ms and whose slowest legitimate call (a full getLogs chunk) is ~5s.
   */
  readonly requestTimeoutMs?: number;
}

/**
 * HTTP-based {@link IChainClient} built on ethers' `JsonRpcProvider`.
 *
 * This is the right transport for Robinhood Chain, which exposes HTTPS RPC but no
 * WebSocket. Instead of fetching every transaction of every block, the indexer
 * pulls only the logs it cares about via `getLogs` — dramatically cheaper.
 *
 * Every call is wrapped in bounded retry-with-backoff so transient RPC hiccups
 * (timeouts, 429s, brief 5xx) don't crash the indexer.
 */
export class HttpChainClient implements IChainClient {
  private readonly provider: JsonRpcProvider;
  private readonly logger: ILogger;
  private readonly maxRetries: number;
  private readonly retryDelayMs: number;
  private readonly rateLimitDelayMs: number;
  private readonly semaphore: Semaphore;
  /** Paces every outgoing request evenly so bursts never trip the rate limit. */
  private readonly rateLimiter: RateLimiter;
  /**
   * False when maxRps is 0: every acquire site skips the limiter entirely, so
   * no call — including retries and the getBlockReceipts probe — ever waits on
   * a pacing slot. The semaphore is then the only governor (the right knob for
   * a self-hosted node, which has no rate limit to appease).
   */
  private readonly paced: boolean;

  /**
   * In-memory cache of block number -> unix timestamp (seconds). Values are
   * PROMISES so concurrent misses for the same block coalesce into a single
   * getBlock instead of each paying a full paced round trip.
   */
  private readonly timestampCache = new Map<number, Promise<number>>();

  /**
   * Micro-cache for the chain head. ~A dozen independent loops poll
   * getBlockNumber (DEX live tail, every waitWhileDexLiveLagHigh gate, swap
   * archive, explorer core indexer, receipt enricher, ...); one in-flight
   * promise coalesces concurrent callers and a short TTL absorbs near-
   * simultaneous polls. Staleness is safe for every consumer: they only ever
   * SUBTRACT from the head (confirmations, lag-gate thresholds), so a value up
   * to ~300ms (≈3 blocks here) old merely makes them marginally more
   * conservative — it can never claim a block past the true head.
   */
  private headPromise: Promise<number> | undefined;
  /** When {@link headPromise} resolved (epoch ms); undefined while in flight. */
  private headResolvedAt: number | undefined;
  private static readonly HEAD_CACHE_TTL_MS = 300;

  /** Tri-state support flag for eth_getBlockReceipts (probed on first use). */
  private blockReceiptsSupported: boolean | undefined;
  /** Tri-state support flag for eth_syncing (probed on first use). */
  private syncStatusSupported: boolean | undefined;

  /** Optional metrics sink; when absent, calls are simply not recorded. */
  private readonly metrics: IMetrics | undefined;

  /** Scrubs this client's endpoint URL (and its key) out of any text that leaves the class. */
  private readonly redact: (text: string) => string;

  /**
   * Shared 429 cooldown (paced mode only). Each rate-limited answer that
   * arrives after the current cooldown has ended doubles the next one, from
   * `rateLimitDelayMs` up to {@link RATE_LIMIT_COOLDOWN_MAX_MS}; answers that
   * arrive during a cooldown were sent before it and join it. Any success ends
   * the episode.
   */
  private rateLimitStreak = 0;
  private rateLimitCooldownUntil = 0;

  constructor(options: HttpChainClientOptions, logger: ILogger, metrics?: IMetrics) {
    this.logger = logger.child("http-client");
    this.metrics = metrics;
    this.redact = urlRedactor(options.url);
    this.maxRetries = options.maxRetries ?? 8;
    this.retryDelayMs = options.retryDelayMs ?? 500;
    // With even pacing (below) 429s are rare; when one slips through, a short
    // cooldown is enough. The old 12s default stacked per-call and collapsed the
    // whole pipeline the moment the endpoint pushed back even once.
    this.rateLimitDelayMs = options.rateLimitDelayMs ?? 2000;
    const maxConcurrency = Math.max(1, options.maxConcurrency ?? 3);
    // 0 = unpaced (see the option's doc): rate is the wrong knob against a
    // self-hosted node; the concurrency semaphore is the right one.
    const maxRps = Math.max(0, options.maxRps ?? 25);
    this.paced = maxRps > 0;
    this.semaphore = new Semaphore(maxConcurrency);
    // Idle catch-up burst so we refill the pipe after sleeps. The ceiling was
    // hardcoded to 24 for Dwellir (nominal burst 500, but multi-process bursts
    // above ~24 recreated 429 storms); maxBurst raises it for endpoints with
    // real headroom. Still constructed when unpaced — the acquire sites skip it
    // via `paced`, which also lets tests swap in a counting fake.
    const maxBurst = Math.min(Math.max(1, options.maxBurst ?? 24), Math.max(8, Math.round(maxRps * 0.2)));
    this.rateLimiter = new RateLimiter(Math.max(1, maxRps), maxBurst);
    // Surface the effective per-process RPC budget. With the role split this is a
    // SLICE of the endpoint's total budget (see resolveRpcBudget in config/env),
    // so the aggregate across indexer+explorer+api stays under the global limit.
    this.logger.info("RPC budget", { maxRps, maxConcurrency, paced: this.paced });

    // ethers' Node transport only reuses TCP connections when an explicit agent
    // is supplied, and the engines range permits Node 18 where the global agent
    // does NOT keep-alive by default — at archive-node request rates that is
    // hundreds of TCP(+TLS) handshakes per second of pure churn. Pin a
    // keep-alive agent via the sanctioned hook; maxSockets matches the
    // semaphore because more sockets than concurrent requests can never be used.
    const agent = /^https:/i.test(options.url)
      ? new HttpsAgent({ keepAlive: true, maxSockets: maxConcurrency })
      : new HttpAgent({ keepAlive: true, maxSockets: maxConcurrency });
    const connection = new FetchRequest(options.url);
    connection.getUrlFunc = FetchRequest.createGetUrlFunc({ agent });
    // See the option doc: ethers' 300s default turns a dead WireGuard tunnel
    // into a 5-minute full-pipeline stall. Fail fast; withRetry handles the rest.
    connection.timeout = Math.max(1_000, options.requestTimeoutMs ?? 30_000);
    // ethers retries an HTTP 429 itself, up to 12 times with random backoff
    // inside ONE call: requests the pacer never sees, sent into the very rate
    // limit they wait on, and a refusal that surfaces only as the request
    // timeout. A paced client is talking to a rate-limited provider, so it
    // takes every 429 straight to withRetry, where the shared cooldown quiets
    // all of its callers. Unpaced (a self-hosted node) keeps ethers' default.
    if (this.paced) connection.retryFunc = () => Promise.resolve(false);

    // Providing a static network avoids an extra round-trip per call and prevents
    // ethers from auto-detecting on every request.
    const network =
      options.chainId !== undefined ? Network.from(options.chainId) : undefined;
    this.provider = new JsonRpcProvider(connection, network, {
      staticNetwork: network ?? undefined,
      // Batching defaults OFF (1): geth-lineage servers run a batch's items
      // sequentially in one handler, so batching can REDUCE parallelism.
      // Tunable purely as a benchmark experiment against the archive node.
      batchMaxCount: Math.max(1, options.batchMaxCount ?? 1),
    });
  }

  public async getBlockNumber(): Promise<number> {
    if (this.headPromise !== undefined) {
      const fresh =
        this.headResolvedAt === undefined || // still in flight — always share
        Date.now() - this.headResolvedAt < HttpChainClient.HEAD_CACHE_TTL_MS;
      if (fresh) return this.headPromise;
    }

    // Fail-fast budget (at most 1 retry, never above the configured ceiling):
    // see withRetry's doc — the head fetch re-fires every poll tick, so giving
    // up in ~60s worst-case beats freezing every coalesced caller for the full
    // gauntlet.
    const fetch = this.withRetry(
      "getBlockNumber",
      () => this.provider.getBlockNumber(),
      Math.min(1, this.maxRetries),
    );
    this.headPromise = fetch;
    this.headResolvedAt = undefined;
    fetch.then(
      () => {
        // TTL runs from resolution, not issuance, so a slow (retried) fetch
        // keeps coalescing callers instead of spawning a second one mid-flight.
        if (this.headPromise === fetch) this.headResolvedAt = Date.now();
      },
      () => {
        // Drop a rejected fetch so the next caller retries immediately rather
        // than replaying the failure for the rest of the TTL.
        if (this.headPromise === fetch) {
          this.headPromise = undefined;
          this.headResolvedAt = undefined;
        }
      },
    );
    return fetch;
  }

  public async getLogs(filter: LogFilter): Promise<Log[]> {
    return this.withRetry("getLogs", () =>
      this.provider.getLogs({
        fromBlock: filter.fromBlock,
        toBlock: filter.toBlock,
        topics: filter.topics as (string | string[] | null)[] | undefined,
        address: filter.address,
      }),
    );
  }

  public async getBlockTimestamp(blockNumber: number): Promise<number> {
    const cached = this.timestampCache.get(blockNumber);
    if (cached !== undefined) return cached;

    // Cache the promise BEFORE it settles so concurrent misses for the same
    // block (e.g. adjacent log batches sharing a boundary block) share one
    // getBlock instead of each issuing their own.
    //
    // A null block (node briefly behind / mid-sync / pruned) is a FAILURE, not
    // a timestamp: the null check sits INSIDE the retry op so it gets the same
    // bounded backoff as a network error, and after the retry budget the
    // promise REJECTS — callers already handle rejection (LogPoller's range
    // retry loops, backfillers' catch-and-continue). It must never be papered
    // over with Date.now(): that stamped historical blocks as "now" AND cached
    // the fabrication, permanently folding a replayed range's volume into
    // today's candle/hourly buckets.
    const fetch = this.withRetry("getBlock", async () => {
      const block = await this.provider.getBlock(blockNumber);
      if (block == null) {
        throw new Error(`block ${blockNumber} not found (node behind or pruned?)`);
      }
      return block.timestamp;
    });
    this.timestampCache.set(blockNumber, fetch);
    fetch.catch(() => {
      // Evict on rejection so neither a transient RPC failure nor a null block
      // is cached — the next caller retries with a fresh fetch.
      if (this.timestampCache.get(blockNumber) === fetch) {
        this.timestampCache.delete(blockNumber);
      }
    });
    // Keep the cache from growing without bound during long backfills.
    if (this.timestampCache.size > 20000) {
      const oldest = this.timestampCache.keys().next().value;
      if (oldest !== undefined) this.timestampCache.delete(oldest);
    }
    return fetch;
  }

  public async call(to: string, data: string): Promise<string> {
    return this.withRetry("call", () => this.provider.call({ to, data }));
  }

  public async getBalance(address: string): Promise<bigint> {
    return this.withRetry("getBalance", () => this.provider.getBalance(address));
  }

  public async getNetwork(): Promise<ChainNetwork> {
    const net = await this.withRetry("getNetwork", () => this.provider.getNetwork());
    return { chainId: Number(net.chainId), name: net.name };
  }

  /**
   * The endpoint's own `eth_chainId`, read from the wire. {@link getNetwork}
   * cannot answer this: with a configured chainId the provider runs on a static
   * network and returns it without asking the endpoint. Same short retry
   * budget as the head fetch; an answer that is not a positive integer rejects.
   */
  public async getChainId(): Promise<number> {
    const raw: unknown = await this.withRetry(
      "getChainId",
      () => this.provider.send("eth_chainId", []) as Promise<unknown>,
      Math.min(1, this.maxRetries),
    );
    const id =
      typeof raw === "string" && /^0x[0-9a-f]+$/i.test(raw)
        ? Number.parseInt(raw, 16)
        : typeof raw === "number"
          ? raw
          : Number.NaN;
    if (!Number.isSafeInteger(id) || id <= 0) {
      throw new RpcCallError('RPC "getChainId" answered something that is not a chain id', undefined);
    }
    return id;
  }

  /** Full block plus its transactions (used by the explorer core indexer). */
  public async getBlockWithTransactions(blockNumber: number): Promise<RpcBlock | null> {
    const block = await this.withRetry("getBlockFull", () =>
      this.provider.getBlock(blockNumber, true),
    );
    if (!block) return null;
    if (block.timestamp != null) {
      this.timestampCache.set(block.number, Promise.resolve(block.timestamp));
    }

    const txs: RpcTransaction[] = [];
    for (const tx of block.prefetchedTransactions) {
      txs.push({
        hash: tx.hash,
        from: tx.from,
        to: tx.to ?? null,
        value: tx.value,
        nonce: tx.nonce,
        gasLimit: tx.gasLimit,
        gasPrice: tx.gasPrice ?? null,
        maxFeePerGas: tx.maxFeePerGas ?? null,
        maxPriorityFeePerGas: tx.maxPriorityFeePerGas ?? null,
        type: tx.type ?? null,
        data: tx.data,
        index: tx.index,
      });
    }

    return {
      number: block.number,
      hash: block.hash ?? "",
      parentHash: block.parentHash ?? null,
      timestamp: block.timestamp,
      miner: block.miner ?? null,
      gasUsed: block.gasUsed,
      gasLimit: block.gasLimit,
      baseFeePerGas: block.baseFeePerGas ?? null,
      transactions: txs,
    };
  }

  /** Transaction receipt normalized to the transport-agnostic shape. */
  public async getTransactionReceipt(hash: string): Promise<RpcReceipt | null> {
    const receipt = await this.withRetry("getReceipt", () =>
      this.provider.getTransactionReceipt(hash),
    );
    if (!receipt) return null;
    return {
      hash: receipt.hash,
      blockNumber: receipt.blockNumber,
      status: receipt.status,
      gasUsed: receipt.gasUsed,
      effectiveGasPrice: receipt.gasPrice ?? null,
      contractAddress: receipt.contractAddress ?? null,
      logs: receipt.logs.map((l) => ({
        address: l.address,
        topics: [...l.topics],
        data: l.data,
        index: l.index,
      })),
    };
  }

  /** Deployed bytecode at an address ("0x" for EOAs). */
  public async getCode(address: string): Promise<string> {
    return this.withRetry("getCode", () => this.provider.getCode(address));
  }

  /**
   * Sender of a transaction (eth_getTransactionByHash), null when unknown.
   * Standard retry/pacing applies — used by launch synthesis off the hot path.
   */
  public async getTransactionSender(hash: string): Promise<string | null> {
    const tx = await this.withRetry("getTransaction", () => this.provider.getTransaction(hash));
    return tx?.from ?? null;
  }

  /**
   * Raw calldata of a transaction (eth_getTransactionByHash), null when
   * unknown. Same retry/pacing as the sender read — off the hot path.
   */
  public async getTransactionInput(hash: string): Promise<string | null> {
    const tx = await this.withRetry("getTransaction", () => this.provider.getTransaction(hash));
    return tx?.data ?? null;
  }

  /**
   * All receipts for a block via `eth_getBlockReceipts` — one round trip instead
   * of one per transaction. Returns null (so the caller falls back to per-tx
   * receipts) when the endpoint doesn't support it or the call fails transiently.
   * Deliberately does NOT use the long retry loop: a single miss just falls back.
   */
  public async getBlockReceipts(blockNumber: number): Promise<RpcReceipt[] | null> {
    if (this.blockReceiptsSupported === false) return null;
    if (this.paced) await this.rateLimiter.acquire();
    const release = await this.semaphore.acquire();
    const startedAt = Date.now();
    try {
      const raw = (await this.provider.send("eth_getBlockReceipts", [
        toQuantity(blockNumber),
      ])) as RawReceipt[] | null;
      this.metrics?.recordRpc("getBlockReceipts", true, Date.now() - startedAt);
      this.blockReceiptsSupported = true;
      if (!Array.isArray(raw)) return null;
      return raw.map(mapRawReceipt);
    } catch (err) {
      this.metrics?.recordRpc("getBlockReceipts", false, Date.now() - startedAt);
      if (this.blockReceiptsSupported === undefined && isMethodUnsupported(err)) {
        this.blockReceiptsSupported = false;
        this.logger.warn(
          "eth_getBlockReceipts not supported by RPC; using per-transaction receipts",
        );
      }
      return null;
    } finally {
      release();
    }
  }

  /**
   * The node's `eth_syncing` answer (see IChainClient.getSyncStatus). One
   * attempt, no retry loop: the caller samples on its own cadence and a miss
   * just means "unknown this round". A method-not-found answer is remembered
   * so an endpoint without the method is not asked again every sample.
   */
  public async getSyncStatus(): Promise<SyncStatus | false | null> {
    if (this.syncStatusSupported === false) return null;
    if (this.paced) await this.rateLimiter.acquire();
    const release = await this.semaphore.acquire();
    const startedAt = Date.now();
    try {
      const raw: unknown = await this.provider.send("eth_syncing", []);
      this.metrics?.recordRpc("getSyncStatus", true, Date.now() - startedAt);
      this.syncStatusSupported = true;
      return parseSyncStatus(raw);
    } catch (err) {
      this.metrics?.recordRpc("getSyncStatus", false, Date.now() - startedAt);
      if (this.syncStatusSupported === undefined && isMethodUnsupported(err)) {
        this.syncStatusSupported = false;
        this.logger.warn("eth_syncing not supported by RPC; node sync state will read unknown");
      }
      return null;
    } finally {
      release();
    }
  }

  /**
   * Run an async RPC op through the concurrency limiter with bounded backoff.
   * HTTP 429 responses get a longer, dedicated cooldown so we respect the
   * endpoint's rate limit instead of hammering it. When paced, that cooldown
   * is shared and escalating (see {@link rateLimitCooldownMs}): every caller
   * of the endpoint waits it out, not only the call that was refused.
   *
   * `maxRetries` overrides the instance budget for latency-critical calls.
   * The head fetch uses 1: it re-fires every poll tick anyway, and its promise
   * is COALESCED — with the full budget (8 retries × 30s timeout + exponential
   * backoff ≈ 7–11 min) one black-holed head request parked every subsystem in
   * the process at 0% CPU for the duration (2026-08-21 box wedge post-mortem).
   */
  private async withRetry<T>(
    label: string,
    op: () => Promise<T>,
    maxRetries: number = this.maxRetries,
  ): Promise<T> {
    const startedAt = Date.now();
    let lastErr: unknown;
    let deterministic = false;
    let attemptsMade = 0;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      // Pace first: every request (including retries) takes an evenly-spaced
      // slot so concurrent callers never burst past the endpoint's rate limit.
      // Unpaced mode (maxRps 0, self-hosted node) skips the slot entirely.
      if (this.paced) await this.rateLimiter.acquire();
      // Hold a concurrency slot only for the actual request — never during the
      // backoff sleep, otherwise a rate-limited call would block other callers
      // (e.g. the live poller) for the entire cooldown and stall the pipeline.
      const release = await this.semaphore.acquire();
      attemptsMade++;
      try {
        const result = await op();
        this.metrics?.recordRpc(label, true, Date.now() - startedAt);
        if (this.rateLimitStreak > 0) this.endRateLimitEpisode(label);
        return result;
      } catch (err) {
        lastErr = err;
      } finally {
        release();
      }

      // A contract revert is deterministic — retrying only wastes time (and, with
      // backoff, can stall the pipeline for minutes). Fail fast so callers that
      // probe for a feature (e.g. V2 getReserves vs V3 slot0) resolve instantly.
      deterministic = isDeterministicRevert(lastErr);
      if (deterministic) break;

      const rateLimited = isRateLimit(lastErr);
      // Taken before the last-attempt exit: a call that gives up on a 429
      // still quiets the client for everyone else.
      const cooldownMs = rateLimited ? this.rateLimitCooldownMs(label) : 0;
      if (attempt === maxRetries) break;
      if (rateLimited) this.metrics?.recordRpcRateLimit(label);
      const delay = rateLimited ? cooldownMs : this.retryDelayMs * 2 ** attempt;
      this.logger.debug(rateLimited ? "RPC rate-limited; cooling down" : "RPC call failed; retrying", {
        op: label,
        attempt: attempt + 1,
        delayMs: delay,
      });
      await sleep(delay);
    }
    // A deterministic revert is a legitimate on-chain ANSWER (pair discovery
    // probes slot0/getReserves on non-pairs all day) — record it under its own
    // metric so the "RPC calls failing" rate alert reflects only transport and
    // server failures. Total-call accounting stays intact either way.
    if (deterministic) {
      if (this.metrics?.recordRpcRevert) {
        this.metrics.recordRpcRevert(label, Date.now() - startedAt);
      } else {
        // Fallback for sinks without the revert channel: keep the call counted
        // without polluting the error rate.
        this.metrics?.recordRpc(label, true, Date.now() - startedAt);
      }
    } else {
      this.metrics?.recordRpc(label, false, Date.now() - startedAt);
    }
    // Classification above ran on the RAW error; only the scrubbed copy leaves.
    throw new RpcCallError(
      this.redact(`RPC "${label}" failed after ${attemptsMade} attempt(s): ${describeFailure(lastErr, deterministic)}`),
      deterministic ? "CALL_EXCEPTION" : undefined,
    );
  }

  /**
   * The wait a rate-limited call sleeps before its retry. Unpaced (a
   * self-hosted node, which has no rate limit) it is the fixed
   * `rateLimitDelayMs`, as it always was. Paced, the endpoint is a rate-limited
   * provider and the wait is shared: the first 429 after a cooldown has ended
   * opens the next one, twice as long as the last (capped), and pauses the
   * pacer so no call to this endpoint starts until it ends. A 429 that arrives
   * inside the cooldown answers a request sent before it and only waits out
   * what is left.
   */
  private rateLimitCooldownMs(label: string): number {
    if (!this.paced) return this.rateLimitDelayMs;
    const now = Date.now();
    if (now >= this.rateLimitCooldownUntil) {
      this.rateLimitStreak++;
      const cooldown = Math.min(
        this.rateLimitDelayMs * 2 ** (this.rateLimitStreak - 1),
        Math.max(this.rateLimitDelayMs, RATE_LIMIT_COOLDOWN_MAX_MS),
      );
      this.rateLimitCooldownUntil = now + cooldown;
      this.rateLimiter.pause(cooldown);
      const meta = { op: label, cooldownMs: cooldown, cooldowns: this.rateLimitStreak };
      if (this.rateLimitStreak === 1) {
        this.logger.warn("RPC rate-limited (429); pausing every call to this endpoint", meta);
      } else {
        this.logger.debug("RPC still rate-limited; longer pause", meta);
      }
    }
    return Math.max(0, this.rateLimitCooldownUntil - now);
  }

  private endRateLimitEpisode(label: string): void {
    this.logger.info("RPC rate limit cleared; pacing resumes", { op: label, cooldowns: this.rateLimitStreak });
    this.rateLimitStreak = 0;
  }
}

/** Longest shared 429 cooldown of a paced client, however long the endpoint keeps refusing. */
export const RATE_LIMIT_COOLDOWN_MAX_MS = 30_000;

/**
 * The message detail of an {@link RpcCallError}. ethers words every JSON-RPC
 * error answer to eth_call as a revert ("missing revert data ... CALL_EXCEPTION"),
 * so a transient answer is described by the reply's own code and message
 * instead: a reader of the log, or anything matching revert phrases in the
 * text, must not take a quota rejection or a damaged trie for a revert.
 */
function describeFailure(err: unknown, deterministic: boolean): string {
  const rpc = deterministic ? undefined : attachedJsonRpcError(err);
  if (rpc !== undefined) {
    const code = rpc.code !== undefined ? ` ${rpc.code}` : "";
    return `JSON-RPC error${code}: ${rpc.message || "(no message)"}`;
  }
  return err instanceof Error ? err.message : String(err);
}

/** The `error` member of a JSON-RPC reply, normalised. */
interface JsonRpcErrorReply {
  readonly code: number | undefined;
  readonly message: string;
  readonly data: unknown;
}

/**
 * The JSON-RPC `error` member behind an ethers error, or undefined when the
 * failure carries none. ethers 6.17's getRpcError attaches it as `info.error`
 * (beside `info.payload`, the request) on the CALL_EXCEPTION it builds for any
 * eth_call/estimateGas error answer, and as `error` (beside `payload`) on the
 * UNKNOWN_ERROR it builds for other methods. FetchResponse's SERVER_ERROR also
 * has an `error` property, but that one is a transport Error or undefined.
 */
function attachedJsonRpcError(holder: unknown): JsonRpcErrorReply | undefined {
  if (holder === null || typeof holder !== "object") return undefined;
  for (const box of [(holder as { info?: unknown }).info, holder]) {
    if (box === null || typeof box !== "object" || !("error" in box)) continue;
    const { error: member, payload } = box as { error: unknown; payload?: unknown };
    if (member instanceof Error) continue;
    if (typeof member === "string") return { code: undefined, message: member, data: undefined };
    if (member !== null && typeof member === "object" && ("code" in member || "message" in member)) {
      const m = member as { code?: unknown; message?: unknown; data?: unknown };
      return {
        code: toRpcCode(m.code),
        message: typeof m.message === "string" ? m.message : "",
        data: m.data,
      };
    }
    // ethers rejects on `"error" in reply`, so `error: null` beside a request
    // payload is still an error answer, and one with nothing to read.
    if (payload !== null && typeof payload === "object" && typeof (payload as { method?: unknown }).method === "string") {
      return { code: undefined, message: "", data: undefined };
    }
  }
  return undefined;
}

function toRpcCode(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isInteger(v)) return v;
  if (typeof v === "string" && /^-?\d+$/.test(v)) return Number(v);
  return undefined;
}

/**
 * Codes a provider uses for its own failures, whatever data or text rides
 * along: EIP-1474 -32005 "limit exceeded" (quota, rate limit) and -32603
 * internal error.
 */
const TRANSIENT_RPC_CODES: ReadonlySet<number> = new Set([-32005, -32603]);

/**
 * Node and gateway failure text: quotas and rate limits, request timeouts, a
 * block the serving node does not have yet, and on-disk state damage (missing
 * or unexpected trie nodes, pruned or unavailable state).
 */
const TRANSIENT_RPC_MESSAGE =
  /limit exceeded|rate limit|too many requests|request count|quota|timed out|timeout|deadline exceeded|header not found|trie node|\bstate\b.*\bnot available|internal error/i;

/**
 * True when a JSON-RPC error answer is the contract reverting: code 3 (geth's
 * revert-with-data), a revert message, or non-empty revert data, and none of
 * the transient shapes above. Every other error answer is the node or a
 * gateway failing, which retrying or another endpoint can fix.
 */
function isRevertAnswer(rpc: JsonRpcErrorReply): boolean {
  if (rpc.code !== undefined && TRANSIENT_RPC_CODES.has(rpc.code)) return false;
  // A code-3 message is "execution reverted: <reason>" where the reason is
  // whatever text the contract chose, e.g. require(ok, "rate limit").
  if (rpc.code !== 3 && TRANSIENT_RPC_MESSAGE.test(rpc.message)) return false;
  return rpc.code === 3 || /revert/i.test(rpc.message) || hasRevertData(rpc.data);
}

function hasRevertData(data: unknown): boolean {
  const hex = typeof data === "string" ? data : (data as { data?: unknown } | null | undefined)?.data;
  return typeof hex === "string" && /^0x[0-9a-f]+$/i.test(hex);
}

/** Raw JSON-RPC receipt shape returned by eth_getBlockReceipts (hex-encoded). */
interface RawReceipt {
  transactionHash: string;
  status?: string | null;
  gasUsed: string;
  effectiveGasPrice?: string | null;
  contractAddress?: string | null;
  logs: Array<{ address: string; topics: string[]; data: string; logIndex: string }>;
}

/** Normalize a raw hex receipt into the transport-agnostic {@link RpcReceipt}. */
function mapRawReceipt(r: RawReceipt): RpcReceipt {
  return {
    hash: r.transactionHash,
    status: r.status != null ? Number(BigInt(r.status)) : null,
    gasUsed: BigInt(r.gasUsed),
    effectiveGasPrice: r.effectiveGasPrice != null ? BigInt(r.effectiveGasPrice) : null,
    contractAddress: r.contractAddress ?? null,
    logs: r.logs.map((l) => ({
      address: l.address,
      topics: [...l.topics],
      data: l.data,
      index: Number(BigInt(l.logIndex)),
    })),
  };
}

/**
 * Decode an `eth_syncing` result. `false` stays false; an object must carry all
 * four Nitro fields as non-negative integers (JSON number, 0x-hex or decimal
 * string) — anything else, including geth's currentBlock/highestBlock shape,
 * is null so a caller can never mistake an unrecognised answer for progress.
 * Exported for the parser tests.
 */
export function parseSyncStatus(raw: unknown): SyncStatus | false | null {
  if (raw === false) return false;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const blockNum = toQuantityNumber(o.blockNum);
  const consensusMaxMessageCount = toQuantityNumber(o.consensusMaxMessageCount);
  const executionSyncTarget = toQuantityNumber(o.executionSyncTarget);
  const messageOfLastBlock = toQuantityNumber(o.messageOfLastBlock);
  if (
    blockNum === null ||
    consensusMaxMessageCount === null ||
    executionSyncTarget === null ||
    messageOfLastBlock === null
  ) {
    return null;
  }
  return { blockNum, consensusMaxMessageCount, executionSyncTarget, messageOfLastBlock };
}

function toQuantityNumber(v: unknown): number | null {
  let n: number;
  if (typeof v === "number") {
    n = v;
  } else if (typeof v === "string" && /^0x[0-9a-f]+$/i.test(v)) {
    n = parseInt(v, 16);
  } else if (typeof v === "string" && /^\d+$/.test(v)) {
    n = parseInt(v, 10);
  } else {
    return null;
  }
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

/** Detect a "method not found / unsupported" JSON-RPC error (code -32601). */
function isMethodUnsupported(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  if (code === -32601 || code === "-32601") return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /method not found|not supported|unsupported method|does not exist\/is not available/i.test(msg);
}

/**
 * Detect an HTTP-429 / rate-limit error from ethers' wrapped error shape. An
 * eth_call error answer's own message is only in `info.error`, never in the
 * ethers message, so it is read separately.
 */
function isRateLimit(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  const rpcMessage = attachedJsonRpcError(err)?.message ?? "";
  return /429|rate limit|too many requests/i.test(`${msg} ${rpcMessage}`);
}

/**
 * Detect a deterministic contract revert (as opposed to a transient network/RPC
 * failure). These never succeed on retry, so we should give up immediately.
 *
 * When the provider answered with a JSON-RPC error, the answer alone decides
 * (see {@link isRevertAnswer}): ethers 6.17 turns ANY error answer to eth_call
 * into a CALL_EXCEPTION, so a quota rejection, an internal error or a node
 * with missing trie nodes would otherwise read as the contract reverting, and
 * PairService and TokenMetadataService record that as a fact about the
 * contract. Errors without an attached answer keep the code and phrase checks.
 *
 * Exported for the failover wrapper: a revert would fail identically on the
 * fallback endpoint, so it must be rethrown — not treated as primary ill-health.
 * For an {@link RpcCallError} the code is the classification already made on
 * the raw error, so its message is not read.
 */
export function isDeterministicRevert(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 4 && current; depth++) {
    if (current instanceof RpcCallError) return current.code === "CALL_EXCEPTION";
    const answer = attachedJsonRpcError(current);
    if (answer !== undefined) return isRevertAnswer(answer);
    const e = current as {
      code?: string | number;
      message?: string;
      shortMessage?: string;
      info?: { error?: unknown };
      error?: unknown;
    };
    if (e.code === "CALL_EXCEPTION") return true;
    const msg = `${e.shortMessage ?? ""} ${e.message ?? ""} ${typeof current === "string" ? current : ""}`;
    if (/execution reverted|require\(false\)|missing revert data|no data present/i.test(msg)) {
      return true;
    }
    current = e.info?.error ?? e.error;
  }
  return false;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
