import { EventEmitter } from "node:events";
import type { TargetConfig } from "../config/schema.js";
import { RfbClient, type RfbFrame } from "../rfb/client.js";
import { resolveSecret } from "../security/secrets.js";
import { openSshTunnel, type ManagedSshTunnel } from "../transport/ssh.js";
import { assertRfbTransportAllowed, defaultLocalUsername } from "../transport/target.js";

export interface StreamFramePayload {
  seq: number;
  timestamp: number;
  width: number;
  height: number;
  pngBase64: string;
  desktopName: string;
}

export interface ReconnectEvent {
  attempt: number;
  delayMs: number;
  reason: string;
}

export interface TargetSessionOptions {
  autoReconnect?: boolean;
  initialReconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
  isKilled?: () => boolean;
}

const INPUT_RELEASE_TIMEOUT_MS = 1500;

/**
 * Maintains a persistent SSH tunnel + persistent incremental RFB connection per target Mac.
 * Eliminates per-action reconnect overhead (drops input latency from ~2.5s to <150ms on LAN),
 * broadcasts incremental updates to subscribed UI viewers without polling idle desktops,
 * automatically reconnects with bounded exponential backoff when Wi-Fi/SSH drops,
 * and supports instant kill-switch teardown with automatic modifier/button release.
 */
export class TargetSession extends EventEmitter {
  private tunnel: ManagedSshTunnel | null = null;
  private client: RfbClient | null = null;
  private connecting: Promise<void> | null = null;
  private streamingClient: RfbClient | null = null;
  private closed = false;
  private connectionGeneration = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempts = 0;
  private seq = 0;
  private lastFrame: StreamFramePayload | null = null;
  private frameDirty = false;
  private lastEmitMs = 0;
  private minFrameIntervalMs = 100;
  private readonly autoReconnect: boolean;
  private readonly initialReconnectDelayMs: number;
  private readonly maxReconnectDelayMs: number;
  private readonly isKilled?: () => boolean;

  constructor(
    public readonly target: TargetConfig,
    options: TargetSessionOptions = {},
  ) {
    super();
    this.autoReconnect = options.autoReconnect ?? true;
    this.initialReconnectDelayMs = options.initialReconnectDelayMs ?? 1000;
    this.maxReconnectDelayMs = options.maxReconnectDelayMs ?? 15000;
    this.isKilled = options.isKilled;
  }

  isActive(): boolean {
    return !this.closed && this.client !== null && this.client.isConnected();
  }

  /** Latest published frame, or null when the screen changed while nobody was watching. */
  getLastFrame(): StreamFramePayload | null {
    return this.frameDirty ? null : this.lastFrame;
  }

  private isKilledNow(): boolean {
    return this.isKilled?.() ?? false;
  }

  private assertAttemptActive(generation: number): void {
    if (this.closed || generation !== this.connectionGeneration) {
      throw new Error(`Connection attempt aborted for ${this.target.id}`);
    }
    if (this.isKilledNow()) {
      throw new Error(`Kill switch active for ${this.target.id}`);
    }
  }

  async ensureConnected(): Promise<RfbClient> {
    if (this.closed) {
      throw new Error(`RFB session for ${this.target.id} is closed`);
    }
    if (this.isKilledNow()) {
      throw new Error(`Kill switch active for ${this.target.id}`);
    }
    this.clearReconnectTimer();
    if (this.client && this.client.isConnected()) {
      return this.client;
    }
    if (this.connecting) {
      await this.connecting;
      if (this.closed) {
        throw new Error(`RFB session for ${this.target.id} is closed`);
      }
      if (this.client && this.client.isConnected()) {
        return this.client;
      }
      throw new Error(`Failed to establish persistent RFB session for ${this.target.id}`);
    }

    const attempt = this.connectInternal();
    this.connecting = attempt;
    try {
      await attempt;
    } catch (err) {
      if (this.connecting === attempt) {
        this.connecting = null;
      }
      if (!this.closed && !this.isKilledNow()) {
        this.scheduleReconnect(err instanceof Error ? err.message : String(err));
      }
      throw err;
    } finally {
      if (this.connecting === attempt) {
        this.connecting = null;
      }
    }
    if (this.closed) {
      throw new Error(`RFB session for ${this.target.id} is closed`);
    }
    if (!this.client || !this.client.isConnected()) {
      throw new Error(`Failed to establish persistent RFB session for ${this.target.id}`);
    }
    return this.client;
  }

  private async connectInternal(): Promise<void> {
    const generation = ++this.connectionGeneration;
    await this.teardownConnection();
    this.assertAttemptActive(generation);

    let tunnel: ManagedSshTunnel | null = null;
    let client: RfbClient | null = null;

    try {
      assertRfbTransportAllowed(this.target);
      let host = this.target.rfbHost;
      let port = this.target.rfbPort;

      if (this.target.mode === "ssh" && this.target.rfbTunnelOverSsh) {
        tunnel = await openSshTunnel(this.target, this.target.rfbHost, this.target.rfbPort);
        this.assertAttemptActive(generation);
        host = tunnel.localHost;
        port = tunnel.localPort;
      }

      const passwordRef = this.target.rfbPasswordRef ?? this.target.loginPasswordRef;
      const password = passwordRef
        ? resolveSecret(passwordRef, `RFB password for ${this.target.id}`)
        : undefined;
      const username = this.target.rfbUsername ?? this.target.sshUser ?? defaultLocalUsername();

      client = new RfbClient();
      await client.connect({
        host,
        port,
        username,
        password,
        ignoreClipboard: true,
        allowInsecureAuth: this.target.rfbAllowInsecureAuth ?? false,
      });
      this.assertAttemptActive(generation);

      // Fetch initial full frame immediately so viewers see screen right away
      const initial = await client.captureFrame(15000);
      this.assertAttemptActive(generation);

      const committedClient = client;
      const committedTunnel = tunnel;
      this.tunnel = committedTunnel;
      this.client = committedClient;
      tunnel = null;
      client = null;

      this.publishFrame(initial, true);

      if (this.reconnectAttempts > 0) {
        const recoveredAttempt = this.reconnectAttempts;
        this.reconnectAttempts = 0;
        this.emit("reconnected", { attempt: recoveredAttempt });
      }

      // Start single-reader incremental RFB loop
      this.startIncrementalLoop(committedClient);
    } catch (err) {
      if (client) {
        try {
          client.close();
        } catch {
          // Ignore cleanup failures on a partially established connection.
        }
      }
      if (tunnel) {
        try {
          tunnel.close();
        } catch {
          // Ignore cleanup failures on a partially established tunnel.
        }
      }
      throw err;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private scheduleReconnect(reason: string): void {
    if (
      !this.autoReconnect ||
      this.closed ||
      this.isKilledNow() ||
      this.reconnectTimer ||
      this.connecting ||
      (this.client && this.client.isConnected())
    ) {
      return;
    }
    this.reconnectAttempts += 1;
    const attempt = this.reconnectAttempts;
    const delayMs = Math.min(
      this.maxReconnectDelayMs,
      this.initialReconnectDelayMs * Math.pow(2, attempt - 1),
    );
    const event: ReconnectEvent = { attempt, delayMs, reason };
    this.emit("reconnecting", event);

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.closed || this.isKilledNow()) return;
      void this.ensureConnected().catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        if (!this.closed && !this.isKilledNow()) {
          this.scheduleReconnect(msg);
        }
      });
    }, delayMs);
  }

  private startIncrementalLoop(client: RfbClient): void {
    if (this.streamingClient === client) return;
    this.streamingClient = client;

    void (async () => {
      let dropReason: string | null = null;
      try {
        while (
          this.streamingClient === client &&
          !this.closed &&
          !this.isKilledNow() &&
          client.isConnected()
        ) {
          await client.requestUpdate(true);
          // RFC 6143 allows long waits when desktop is completely idle
          const update = await client.readNextUpdate(60_000);
          if (this.streamingClient !== client || this.closed || this.isKilledNow()) break;
          if (update.resized) {
            await client.requestUpdate(false);
            await client.readNextUpdate(15_000);
            if (this.streamingClient !== client || this.closed || this.isKilledNow()) break;
          }
          if (update.rectCount > 0 || update.resized) {
            const now = Date.now();
            if (this.listenerCount("frame") === 0) {
              this.frameDirty = true;
            } else if (now - this.lastEmitMs >= this.minFrameIntervalMs || update.resized) {
              this.publishFrame(client.snapshot(), false);
            }
          }
        }
      } catch (err) {
        if (this.streamingClient === client && !this.closed && !this.isKilledNow()) {
          dropReason = err instanceof Error ? err.message : String(err);
          this.emit("disconnected", dropReason);
        }
      } finally {
        if (this.streamingClient === client) {
          this.streamingClient = null;
        }
        const killed = this.isKilledNow();
        if ((dropReason || this.closed || killed) && this.client === client) {
          await this.teardownConnection();
        }
        if (dropReason && !this.closed && !killed) {
          this.scheduleReconnect(dropReason);
        }
      }
    })();
  }

  private publishFrame(frame: RfbFrame, force: boolean): void {
    const now = Date.now();
    if (!force && now - this.lastEmitMs < this.minFrameIntervalMs) return;
    this.lastEmitMs = now;
    this.frameDirty = false;
    this.seq += 1;
    const payload: StreamFramePayload = {
      seq: this.seq,
      timestamp: now,
      width: frame.width,
      height: frame.height,
      pngBase64: frame.png.toString("base64"),
      desktopName: frame.desktopName,
    };
    this.lastFrame = payload;
    this.emit("frame", payload);
  }

  async snapshotNow(): Promise<StreamFramePayload> {
    const client = await this.ensureConnected();
    const frame = client.snapshot();
    this.publishFrame(frame, true);
    return this.lastFrame!;
  }

  async pointer(x: number, y: number, buttonMask: number): Promise<void> {
    const client = await this.ensureConnected();
    await client.sendPointerEvent(x, y, buttonMask);
  }

  async click(
    x: number,
    y: number,
    button: "left" | "middle" | "right" = "left",
    clickCount = 1,
  ): Promise<void> {
    const client = await this.ensureConnected();
    await client.click(x, y, button, clickCount);
  }

  async scroll(x: number, y: number, deltaY: number): Promise<void> {
    const client = await this.ensureConnected();
    await client.scroll(x, y, deltaY);
  }

  async keyEvent(keysym: number, down: boolean): Promise<void> {
    const client = await this.ensureConnected();
    await client.sendKeyEvent(keysym, down);
  }

  async pressShortcut(shortcut: string): Promise<void> {
    const client = await this.ensureConnected();
    await client.pressShortcut(shortcut);
  }

  async typeText(text: string): Promise<void> {
    const client = await this.ensureConnected();
    await client.typeText(text, 15);
  }

  async releaseAllInputs(): Promise<void> {
    if (this.client) {
      await this.releaseInputsWithTimeout(this.client);
    }
  }

  private async releaseInputsWithTimeout(
    client: RfbClient,
    timeoutMs = INPUT_RELEASE_TIMEOUT_MS,
  ): Promise<void> {
    await new Promise<void>((resolve) => {
      let settled = false;
      let timer: NodeJS.Timeout;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      timer = setTimeout(finish, timeoutMs);
      timer.unref?.();
      try {
        client.releaseAllInputs().then(finish, finish);
      } catch {
        finish();
      }
    });
  }

  private async teardownConnection(): Promise<void> {
    this.streamingClient = null;
    const client = this.client;
    const tunnel = this.tunnel;
    this.client = null;
    this.tunnel = null;
    try {
      if (client) {
        await this.releaseInputsWithTimeout(client);
      }
    } finally {
      if (client) {
        try {
          client.close();
        } catch {
          // Ignore close failures during teardown.
        }
      }
      if (tunnel) {
        try {
          tunnel.close();
        } catch {
          // Ignore tunnel close failures during teardown.
        }
      }
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.connectionGeneration += 1;
    this.clearReconnectTimer();
    this.reconnectAttempts = 0;
    await this.teardownConnection();
  }
}

export interface TargetSessionManagerOptions {
  isKilled?: () => boolean;
}

export class TargetSessionManager {
  private readonly sessions = new Map<string, TargetSession>();
  private readonly isKilled?: () => boolean;

  constructor(options: TargetSessionManagerOptions | (() => boolean) = {}) {
    this.isKilled = typeof options === "function" ? options : options.isKilled;
  }

  getOrCreate(target: TargetConfig): TargetSession {
    let session = this.sessions.get(target.id);
    if (!session) {
      session = new TargetSession(target, { isKilled: this.isKilled });
      this.sessions.set(target.id, session);
    }
    return session;
  }

  async killAll(): Promise<void> {
    const all = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.all(all.map((s) => s.close().catch(() => {})));
  }
}
