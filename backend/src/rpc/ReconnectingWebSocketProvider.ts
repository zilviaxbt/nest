import { WebSocketProvider } from "ethers";
import WebSocket from "ws";

import type { IBlockchainProvider, BlockListener, ILogger } from "../interfaces";
import type { Block, ChainNetwork, ReconnectConfig, TransactionReceipt } from "../types";

/**
 * An {@link IBlockchainProvider} backed by ethers' `WebSocketProvider` that
 * transparently reconnects when the socket drops.
 *
 * ethers does not reconnect on its own, so we own the WebSocket lifecycle:
 *  - We create the raw `ws` socket ourselves and hand ethers a factory for it.
 *  - We watch the socket's `close`/`error` events and, on an unexpected drop,
 *    rebuild the provider with exponential backoff.
 *  - Registered block listeners are stored and re-attached to every new provider
 *    instance, so subscriptions survive reconnects (requirement: keep receiving
 *    new blocks even after a disconnect).
 */
export class ReconnectingWebSocketProvider implements IBlockchainProvider {
  private provider: WebSocketProvider | undefined;
  private socket: WebSocket | undefined;

  private readonly blockListeners: BlockListener[] = [];
  private reconnectAttempts = 0;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private shuttingDown = false;

  private readonly logger: ILogger;

  constructor(
    private readonly url: string,
    private readonly reconnect: ReconnectConfig,
    logger: ILogger,
  ) {
    this.logger = logger.child("ws-provider");
  }

  /** Establish the initial connection. Never rejects fatally: on failure it
   * schedules a reconnect and returns, so the app keeps trying to come up. */
  public async connect(): Promise<void> {
    this.shuttingDown = false;
    try {
      await this.createProvider();
    } catch (err) {
      this.logger.error("Initial connection failed", { error: describeError(err) });
      this.scheduleReconnect();
    }
  }

  public async disconnect(): Promise<void> {
    this.shuttingDown = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    await this.destroyCurrentProvider();
    this.logger.info("Disconnected (reconnect disabled)");
  }

  public onBlock(listener: BlockListener): void {
    this.blockListeners.push(listener);
    // Attach to the live provider immediately if we already have one.
    this.provider?.on("block", listener);
  }

  public async getBlock(blockNumber: number, prefetchTransactions = false): Promise<Block | null> {
    return this.requireProvider().getBlock(blockNumber, prefetchTransactions);
  }

  public async getTransactionReceipt(txHash: string): Promise<TransactionReceipt | null> {
    return this.requireProvider().getTransactionReceipt(txHash);
  }

  public async getNetwork(): Promise<ChainNetwork> {
    const network = await this.requireProvider().getNetwork();
    return { chainId: Number(network.chainId), name: network.name };
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  private requireProvider(): WebSocketProvider {
    if (!this.provider) {
      throw new Error("WebSocket provider is not connected yet");
    }
    return this.provider;
  }

  /** Build a fresh socket + provider and wait until it is usable. */
  private async createProvider(): Promise<void> {
    const socket = new WebSocket(this.url);
    this.socket = socket;

    // Watch for drops. We compare against `this.socket` so a stale socket that
    // we intentionally replaced cannot trigger a spurious reconnect.
    socket.addEventListener("close", () => {
      if (this.socket === socket && !this.shuttingDown) {
        this.logger.warn("WebSocket closed unexpectedly");
        this.scheduleReconnect();
      }
    });
    socket.addEventListener("error", (event: WebSocket.ErrorEvent) => {
      this.logger.error("WebSocket error", { error: event?.message ?? String(event) });
    });

    // Hand ethers our pre-created socket. ethers manages the JSON-RPC framing.
    const provider = new WebSocketProvider(() => socket as unknown as WebSocket);
    this.provider = provider;

    // Re-attach every block subscription to the new provider.
    for (const listener of this.blockListeners) {
      provider.on("block", listener);
    }

    await this.waitUntilReady(provider);
    this.reconnectAttempts = 0;
    const network = await this.getNetwork().catch(() => undefined);
    this.logger.info("Connected", {
      url: redactUrl(this.url),
      chainId: network?.chainId,
    });
  }

  /** Resolve once the provider can answer requests, or reject on timeout. */
  private waitUntilReady(provider: WebSocketProvider): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Socket not ready within ${this.reconnect.readyTimeoutMs}ms`));
      }, this.reconnect.readyTimeoutMs);

      provider
        .getNetwork()
        .then(() => {
          clearTimeout(timer);
          resolve();
        })
        .catch((err: unknown) => {
          clearTimeout(timer);
          reject(err instanceof Error ? err : new Error(String(err)));
        });
    });
  }

  private scheduleReconnect(): void {
    if (this.shuttingDown || this.reconnectTimer) return;

    if (this.reconnect.maxRetries > 0 && this.reconnectAttempts >= this.reconnect.maxRetries) {
      this.logger.error("Max reconnect attempts reached; giving up", {
        attempts: this.reconnectAttempts,
      });
      return;
    }

    const delay = Math.min(
      this.reconnect.baseDelayMs * 2 ** this.reconnectAttempts,
      this.reconnect.maxDelayMs,
    );
    this.reconnectAttempts += 1;
    this.logger.warn("Scheduling reconnect", { attempt: this.reconnectAttempts, delayMs: delay });

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.reconnectNow();
    }, delay);
  }

  private async reconnectNow(): Promise<void> {
    await this.destroyCurrentProvider();
    try {
      await this.createProvider();
    } catch (err) {
      this.logger.error("Reconnect attempt failed", { error: describeError(err) });
      this.scheduleReconnect();
    }
  }

  private async destroyCurrentProvider(): Promise<void> {
    const provider = this.provider;
    const socket = this.socket;
    this.provider = undefined;
    this.socket = undefined;

    if (provider) {
      try {
        await provider.destroy();
      } catch {
        /* ignore teardown errors */
      }
    }
    if (socket && socket.readyState === WebSocket.OPEN) {
      try {
        socket.close();
      } catch {
        /* ignore teardown errors */
      }
    }
  }
}

/** Strip any credentials embedded in the URL before logging it. */
function redactUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.password) parsed.password = "***";
    if (parsed.username) parsed.username = "***";
    return parsed.toString();
  } catch {
    return url;
  }
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
