import type { TargetConfig } from "../config/schema.js";
import type { RfbClient } from "../rfb/client.js";
import { openRfbConnection, type RfbConnection, type RfbConnections } from "./target.js";

export interface RfbPoolOptions {
  /** How long an unused connection stays open. */
  idleMs?: number;
  /** Polled while a connection is open; true closes every connection at once. */
  isKilled: () => boolean;
  killPollMs?: number;
  /** How long a reused connection may take to answer before it is replaced. */
  probeTimeoutMs?: number;
}

interface PoolEntry {
  configKey: string;
  connection: RfbConnection | null;
  queue: Promise<void>;
  pending: number;
  lastUsedMs: number;
}

/**
 * Keeps one authenticated Screen Sharing connection per target open between actions, so only the
 * first action pays for the SSH tunnel and login. Actions on the same target run one at a time.
 */
export class RfbPool implements RfbConnections {
  private readonly entries = new Map<string, PoolEntry>();
  private readonly idleMs: number;
  private readonly killPollMs: number;
  private readonly probeTimeoutMs: number;
  private readonly isKilled: () => boolean;
  private monitor: NodeJS.Timeout | null = null;
  private draining = false;

  constructor(options: RfbPoolOptions) {
    this.idleMs = options.idleMs ?? 120_000;
    this.killPollMs = options.killPollMs ?? 500;
    this.probeTimeoutMs = options.probeTimeoutMs ?? 2000;
    this.isKilled = options.isKilled;
  }

  async use<T>(target: TargetConfig, fn: (client: RfbClient) => Promise<T>): Promise<T> {
    let entry = this.entries.get(target.id);
    if (!entry) {
      entry = { configKey: "", connection: null, queue: Promise.resolve(), pending: 0, lastUsedMs: 0 };
      this.entries.set(target.id, entry);
    }
    const turn = entry;
    const run = turn.queue.then(() => this.runTurn(turn, target, fn));
    turn.pending += 1;
    turn.queue = run.then(
      () => undefined,
      () => undefined,
    );
    try {
      return await run;
    } finally {
      turn.pending -= 1;
      if (this.draining && turn.pending === 0) this.disconnect(turn);
    }
  }

  /** Closes idle connections now and busy ones as soon as their queued actions finish. */
  drain(): void {
    this.draining = true;
    for (const entry of this.entries.values()) {
      if (entry.pending === 0) this.disconnect(entry);
    }
  }

  /** Closes every connection, interrupting actions in progress. */
  closeAll(): void {
    for (const entry of this.entries.values()) this.disconnect(entry);
  }

  private async runTurn<T>(
    entry: PoolEntry,
    target: TargetConfig,
    fn: (client: RfbClient) => Promise<T>,
  ): Promise<T> {
    if (this.isKilled()) {
      this.closeAll();
      throw new Error("Kill switch is active; refusing to control the Mac.");
    }
    const { client } = await this.connect(entry, target);
    try {
      const result = await fn(client);
      await client.confirmInput();
      entry.lastUsedMs = Date.now();
      return result;
    } catch (err) {
      this.disconnect(entry);
      throw err;
    }
  }

  private async connect(entry: PoolEntry, target: TargetConfig): Promise<RfbConnection> {
    const configKey = JSON.stringify(target);
    if (entry.connection && entry.configKey === configKey && entry.connection.client.isConnected()) {
      try {
        await entry.connection.client.roundTrip(this.probeTimeoutMs);
        return entry.connection;
      } catch {
        // The link died while idle, for example because the Mac slept.
      }
    }
    this.disconnect(entry);
    const connection = await openRfbConnection(target);
    if (this.isKilled()) {
      connection.close();
      throw new Error("Kill switch is active; refusing to control the Mac.");
    }
    entry.connection = connection;
    entry.configKey = configKey;
    this.monitor ??= setInterval(() => this.checkOpenConnections(), this.killPollMs);
    return connection;
  }

  private disconnect(entry: PoolEntry): void {
    entry.connection?.close();
    entry.connection = null;
    if (this.monitor && [...this.entries.values()].every((e) => e.connection === null)) {
      clearInterval(this.monitor);
      this.monitor = null;
    }
  }

  private checkOpenConnections(): void {
    if (this.isKilled()) {
      this.closeAll();
      return;
    }
    for (const entry of this.entries.values()) {
      if (entry.pending === 0 && Date.now() - entry.lastUsedMs >= this.idleMs) this.disconnect(entry);
    }
  }
}
