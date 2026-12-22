import { EventEmitter } from "node:events";
import type { TargetConfig } from "../config/schema.js";
import { RfbClient, type DirtyRect } from "../rfb/client.js";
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

export interface StreamPatchPayload {
  seq: number;
  timestamp: number;
  x: number;
  y: number;
  width: number;
  height: number;
  frameWidth: number;
  frameHeight: number;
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
  /** Silence on an unchanged desktop before the server is probed for liveness. */
  idleProbeMs?: number;
  isKilled?: () => boolean;
}

const INPUT_RELEASE_TIMEOUT_MS = 1500;
const PATCH_AREA_THRESHOLD = 0.4;

const MAX_PATCHES_PER_FLUSH = 16;

const areaOf = (r: DirtyRect): number => r.width * r.height;

function unionRect(a: DirtyRect, b: DirtyRect): DirtyRect {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return {
    x,
    y,
    width: Math.max(a.x + a.width, b.x + b.width) - x,
    height: Math.max(a.y + a.height, b.y + b.height) - y,
  };
}

/**
 * Adds a dirty region to a list, merging regions only when their bounding box covers little more
 * than the two regions themselves. Changes in opposite corners therefore stay two small patches.
 */
export function addDirtyRect(rects: DirtyRect[], added: DirtyRect): DirtyRect[] {
  let merged = added;
  let rest = rects;
  for (;;) {
    const near = rest.find((r) => areaOf(unionRect(r, merged)) <= 1.25 * (areaOf(r) + areaOf(merged)));
    if (!near) break;
    merged = unionRect(near, merged);
    rest = rest.filter((r) => r !== near);
  }
  const next = [...rest, merged];
  return next.length > MAX_PATCHES_PER_FLUSH ? [next.reduce(unionRect)] : next;
}

/**
 * Maintains a persistent SSH tunnel + persistent incremental RFB connection per target Mac.
 * Eliminates per-action reconnect overhead (drops input latency from ~2.5s to <150ms on LAN),
 * broadcasts incremental dirty-rect patches (or full frames on resize/large updates) to subscribed
 * UI viewers without polling idle desktops or blocking the event loop, automatically reconnects
 * with bounded exponential backoff when Wi-Fi/SSH drops, and supports instant kill-switch teardown
 * with automatic modifier/button release.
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
  private fbRevision = 0;
  private lastEmittedRevision = 0;
  private lastFrame: StreamFramePayload | null = null;
  private frameDirty = false;
  private pendingDirtyRects: DirtyRect[] = [];
  private pendingFlushTimer: NodeJS.Timeout | null = null;
  private flushInFlight: Promise<void> | null = null;
  private fullFrameEncodeInFlight: {
    revision: number;
    client: RfbClient;
    promise: Promise<StreamFramePayload>;
  } | null = null;
  private lastEmitMs = 0;
  private minFrameIntervalMs = 100;
  private readonly autoReconnect: boolean;
  private readonly initialReconnectDelayMs: number;
  private readonly maxReconnectDelayMs: number;
  private readonly idleProbeMs: number;
  private readonly isKilled?: () => boolean;

  constructor(
    public readonly target: TargetConfig,
    options: TargetSessionOptions = {},
  ) {
    super();
    this.autoReconnect = options.autoReconnect ?? true;
    this.initialReconnectDelayMs = options.initialReconnectDelayMs ?? 1000;
    this.maxReconnectDelayMs = options.maxReconnectDelayMs ?? 15000;
    this.idleProbeMs = options.idleProbeMs ?? 60_000;
    this.isKilled = options.isKilled;
  }

  isActive(): boolean {
    return !this.closed && this.client !== null && this.client.isConnected();
  }

  /** Latest published full frame, or null when killed, closed, or changed since the last full PNG encode. */
  getLastFrame(): StreamFramePayload | null {
    if (this.closed || this.isKilledNow()) return null;
    return this.frameDirty ? null : this.lastFrame;
  }

  /**
   * Returns a cached up-to-date full frame when available, or lazily encodes the current framebuffer
   * asynchronously without broadcasting a redundant full frame to already-synced patch viewers.
   * Coalesces concurrent callers on the same framebuffer revision and enforces kill-switch checks
   * before and after async compression.
   */
  async getOrEncodeLastFrameAsync(): Promise<StreamFramePayload> {
    if (this.closed) {
      throw new Error(`RFB session for ${this.target.id} is closed`);
    }
    if (this.isKilledNow()) {
      throw new Error(`Kill switch active for ${this.target.id}`);
    }
    if (!this.frameDirty && this.lastFrame && this.isActive()) {
      return this.lastFrame;
    }
    const client = await this.ensureConnected();
    if (this.closed || this.isKilledNow()) {
      throw new Error(`Kill switch active for ${this.target.id}`);
    }
    if (!this.frameDirty && this.lastFrame) {
      return this.lastFrame;
    }
    const rev = this.fbRevision;
    const inflight = this.fullFrameEncodeInFlight;
    if (inflight && inflight.client === client && inflight.revision === rev) {
      const shared = await inflight.promise;
      if (this.closed || this.isKilledNow()) {
        throw new Error(`Kill switch active for ${this.target.id}`);
      }
      return shared;
    }

    // Reserve seq at snapshot time so patches captured after this snapshot always have a higher seq.
    const snapshotSeq = ++this.seq;
    const encodePromise = (async (): Promise<StreamFramePayload> => {
      const encoded = await client.encodeFrameToPngAsync();
      if (this.closed || this.isKilledNow() || this.client !== client) {
        throw new Error(`RFB frame capture aborted for ${this.target.id}`);
      }
      const payload: StreamFramePayload = {
        seq: snapshotSeq,
        timestamp: Date.now(),
        width: encoded.width,
        height: encoded.height,
        pngBase64: encoded.png.toString("base64"),
        desktopName: encoded.desktopName,
      };
      if (this.fbRevision === rev && this.client === client) {
        this.lastFrame = payload;
        this.frameDirty = false;
      }
      return payload;
    })();

    const entry = { revision: rev, client, promise: encodePromise };
    this.fullFrameEncodeInFlight = entry;
    try {
      return await encodePromise;
    } finally {
      if (this.fullFrameEncodeInFlight === entry) {
        this.fullFrameEncodeInFlight = null;
      }
    }
  }

  private hasViewers(): boolean {
    return this.listenerCount("frame") > 0 || this.listenerCount("patch") > 0;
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

  private clearPendingFlushTimer(): void {
    if (this.pendingFlushTimer) {
      clearTimeout(this.pendingFlushTimer);
      this.pendingFlushTimer = null;
    }
  }

  private clearPendingDirty(): void {
    this.pendingDirtyRects = [];
    this.clearPendingFlushTimer();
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
      await client.requestUpdate(false);
      const initialUpdate = await client.readNextUpdate(15000);
      if (initialUpdate.resized) {
        await client.requestUpdate(false);
        await client.readNextUpdate(15000);
      }
      this.assertAttemptActive(generation);
      const initialEncoded = await client.encodeFrameToPngAsync();
      this.assertAttemptActive(generation);

      const committedClient = client;
      const committedTunnel = tunnel;
      this.tunnel = committedTunnel;
      this.client = committedClient;
      tunnel = null;
      client = null;

      this.fbRevision += 1;
      this.clearPendingDirty();
      this.publishFrame(initialEncoded, true, this.fbRevision);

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
          const update = await client.waitForUpdate({ idleProbeMs: this.idleProbeMs });
          if (this.streamingClient !== client || this.closed || this.isKilledNow()) break;
          if (update.resized) {
            await client.requestUpdate(false);
            await client.readNextUpdate(15_000);
            if (this.streamingClient !== client || this.closed || this.isKilledNow()) break;
            this.fbRevision += 1;
            this.clearPendingDirty();
            if (this.hasViewers()) {
              await this.emitFullFrameAsync(client, true);
            } else {
              this.frameDirty = true;
            }
            continue;
          }
          if (update.dirtyRects.length > 0) {
            this.fbRevision += 1;
            this.frameDirty = true;
            if (!this.hasViewers()) {
              this.clearPendingDirty();
              continue;
            }
            this.pendingDirtyRects = update.dirtyRects.reduce(addDirtyRect, this.pendingDirtyRects);
            const now = Date.now();
            const elapsed = now - this.lastEmitMs;
            if (elapsed >= this.minFrameIntervalMs) {
              this.clearPendingFlushTimer();
              await this.flushDirtyRectAsync(client);
            } else if (!this.pendingFlushTimer) {
              const waitMs = Math.max(1, this.minFrameIntervalMs - elapsed);
              this.pendingFlushTimer = setTimeout(() => {
                this.pendingFlushTimer = null;
                if (this.streamingClient !== client || this.closed || this.isKilledNow()) {
                  this.clearPendingDirty();
                  return;
                }
                if (!this.hasViewers()) {
                  this.frameDirty = true;
                  this.clearPendingDirty();
                  return;
                }
                if (this.pendingDirtyRects.length === 0) return;
                void this.flushDirtyRectAsync(client).catch(() => {});
              }, waitMs);
              this.pendingFlushTimer.unref?.();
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
        this.clearPendingDirty();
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

  private async flushDirtyRectAsync(client: RfbClient): Promise<void> {
    if (this.flushInFlight) {
      // Wait for the active serialized flush (which drains any newly added pendingDirtyRects).
      await this.flushInFlight;
      return;
    }

    const runner = (async (): Promise<void> => {
      while (
        this.pendingDirtyRects.length > 0 &&
        this.streamingClient === client &&
        !this.closed &&
        !this.isKilledNow()
      ) {
        if (!this.hasViewers()) {
          this.frameDirty = true;
          this.clearPendingDirty();
          return;
        }
        const rects = this.pendingDirtyRects;
        this.pendingDirtyRects = [];

        const frameWidth = client.width;
        const frameHeight = client.height;
        const totalPixels = frameWidth * frameHeight;
        const dirtyPixels = rects.reduce((sum, rect) => sum + areaOf(rect), 0);
        const canSendPatch =
          this.listenerCount("patch") > 0 &&
          totalPixels > 0 &&
          dirtyPixels <= totalPixels * PATCH_AREA_THRESHOLD;

        if (!canSendPatch) {
          await this.emitFullFrameAsync(client, true);
          continue;
        }

        const snapshotRev = this.fbRevision;
        const firstSeq = this.seq + 1;
        this.seq += rects.length;
        this.lastEmitMs = Date.now();
        this.frameDirty = true;
        const desktopName = client.desktopName;
        // Every rect is copied out of the framebuffer before the first await, so the patches agree.
        const pngs = await Promise.all(rects.map((rect) => client.encodeRectToPngAsync(rect)));
        if (
          this.streamingClient !== client ||
          this.closed ||
          this.isKilledNow() ||
          client.width !== frameWidth ||
          client.height !== frameHeight ||
          snapshotRev < this.lastEmittedRevision
        ) {
          continue;
        }

        this.lastEmittedRevision = Math.max(this.lastEmittedRevision, snapshotRev);
        const timestamp = Date.now();
        rects.forEach((rect, i) => {
          const payload: StreamPatchPayload = {
            seq: firstSeq + i,
            timestamp,
            ...rect,
            frameWidth,
            frameHeight,
            pngBase64: pngs[i]!.toString("base64"),
            desktopName,
          };
          this.emit("patch", payload);
        });
      }
    })();

    this.flushInFlight = runner;
    try {
      await runner;
    } finally {
      if (this.flushInFlight === runner) {
        this.flushInFlight = null;
      }
    }
  }

  private async emitFullFrameAsync(client: RfbClient, force: boolean): Promise<void> {
    const rev = this.fbRevision;
    const snapshotSeq = ++this.seq;
    this.lastEmitMs = Date.now();
    const encoded = await client.encodeFrameToPngAsync();
    if (
      this.streamingClient !== client ||
      this.closed ||
      this.isKilledNow() ||
      rev < this.lastEmittedRevision
    ) {
      return;
    }
    this.publishFrame(encoded, force, rev, snapshotSeq);
  }

  private publishFrame(
    frame: { width: number; height: number; png: Buffer; desktopName: string },
    force: boolean,
    revision: number,
    reservedSeq?: number,
  ): StreamFramePayload | null {
    const now = Date.now();
    if (!force && now - this.lastEmitMs < this.minFrameIntervalMs) return null;
    this.lastEmitMs = now;
    const seq = reservedSeq ?? ++this.seq;
    this.lastEmittedRevision = Math.max(this.lastEmittedRevision, revision);
    const payload: StreamFramePayload = {
      seq,
      timestamp: now,
      width: frame.width,
      height: frame.height,
      pngBase64: frame.png.toString("base64"),
      desktopName: frame.desktopName,
    };
    this.lastFrame = payload;
    this.frameDirty = this.fbRevision !== revision;
    this.emit("frame", payload);
    return payload;
  }

  async snapshotNow(): Promise<StreamFramePayload> {
    if (this.closed || this.isKilledNow()) {
      throw new Error(`Kill switch active for ${this.target.id}`);
    }
    const client = await this.ensureConnected();
    const rev = this.fbRevision;
    const snapshotSeq = ++this.seq;
    const encoded = await client.encodeFrameToPngAsync();
    if (this.closed || this.isKilledNow() || this.client !== client) {
      throw new Error(`RFB snapshot aborted for ${this.target.id}`);
    }
    if (this.fbRevision === rev) {
      this.clearPendingDirty();
    }
    return this.publishFrame(encoded, true, rev, snapshotSeq)!;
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
    await client.typeText(text);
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
    this.fullFrameEncodeInFlight = null;
    this.flushInFlight = null;
    this.lastFrame = null;
    this.frameDirty = false;
    this.clearPendingDirty();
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
    this.clearPendingDirty();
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
