import { createConnection, type Socket } from "node:net";
import { endianness } from "node:os";
import { createInflate, type Inflate } from "node:zlib";
import { computeAppleARDAuth } from "./auth-apple-dh.js";
import { computeVncDesResponse } from "./auth-vnc-des.js";
import { parseDisplayInfo, subtractRect, type RemoteDisplay } from "./displays.js";
import { charToKeysym, parseShortcut } from "./keysyms.js";
import {
  encodeRgbaRectToPngAsync,
  encodeRgbaToPng,
  encodeRgbaToPngAsync,
  type PngEncodeOptions,
} from "./png.js";

export interface RfbConnectOptions {
  host: string;
  port: number;
  username?: string;
  password?: string;
  timeoutMs?: number;
  /**
   * Clipboard messages from server (`ServerCutText`) are drained and ignored by default
   * so a hung macOS `pboard` daemon never blocks remote screen control.
   */
  ignoreClipboard?: boolean;
  /**
   * Explicit opt-in for legacy RFB Security Type 1 (None) or Type 2 (VNC DES).
   * Defaults to false: only Apple Diffie-Hellman (Type 30) is permitted.
   */
  allowInsecureAuth?: boolean;
}

export interface DirtyRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface RfbRawFrame {
  width: number;
  height: number;
  /** The Mac's screens, or empty when the server does not describe them. */
  displays: RemoteDisplay[];
  rgba: Buffer;
  desktopName: string;
  securityTypeUsed: number;
}

export interface RfbFrame extends RfbRawFrame {
  png: Buffer;
}

export interface RfbUpdateEvent {
  width: number;
  height: number;
  updated: boolean;
  resized: boolean;
  rectCount: number;
  /** Regions whose pixels actually changed. Apple's server often resends identical pixels. */
  dirtyRects: DirtyRect[];
  /** Every area the server sent, including unchanged ones. */
  receivedRects: DirtyRect[];
}

const SEC_NONE = 1;
const SEC_VNC_AUTH = 2;
const SEC_APPLE_DH = 30;

const ENC_RAW = 0;
const ENC_COPYRECT = 1;
const ENC_ZLIB = 6;
const ENC_DESKTOP_SIZE = -223;
/** Apple's screen layout messages. Current macOS answers with version 2 when both are offered. */
const ENC_APPLE_DISPLAY_INFO = 1101;
const ENC_APPLE_DISPLAY_INFO_2 = 1105;
/** macOS sends its screen layout about 0.1 seconds after login, without being asked. */
const DISPLAY_INFO_WAIT_MS = 1500;

const XK_SPACE = 0x20;
/**
 * macOS receives this as the space bar. With an Arabic layout it receives a plain space as
 * Control+Space, which switches the input source (measured on macOS 15.7.4 on 2026-12-22).
 */
const XK_KP_SPACE = 0xff80;

const MIN_APPLE_DH_KEY_LENGTH = 128;
const MAX_APPLE_DH_KEY_LENGTH = 512;
const MAX_FB_DIMENSION = 16384;
const MAX_FB_PIXELS = 67_108_864;
const MAX_RECTS = 10_000;
const MAX_FIELD_BYTES = 1024 * 1024;
const MAX_BUFFERED_BYTES = 64 * 1024 * 1024;
const MAX_TYPE_TEXT_CHARS = 4096;
const MAX_SHORTCUT_KEYS = 8;
/** Largest wheel delta accepted by any input surface; one wheel click is sent per unit. */
export const MAX_SCROLL_DELTA = 50;
export const DEFAULT_DRAG_MS = 400;
export const MAX_DRAG_MS = 5000;
const DRAG_STEP_MS = 15;
/** Pause after pressing and before releasing, so apps register the drag and its drop target. */
const DRAG_DWELL_MS = 100;
/** Zlib's 16 KiB default splits a Retina frame into over 1300 chunks. */
const INFLATE_CHUNK_BYTES = 1024 * 1024;
const EMPTY_BUFFER = Buffer.alloc(0);
/** Sets the fourth byte of an RGBA pixel read as a native 32-bit integer. */
const OPAQUE_ALPHA = endianness() === "LE" ? 0xff000000 | 0 : 0xff;

export const MAX_BUFFERED_SOCKET_BYTES = MAX_BUFFERED_BYTES;

function validateFramebufferSize(width: number, height: number): void {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1 ||
    width > MAX_FB_DIMENSION ||
    height > MAX_FB_DIMENSION
  ) {
    throw new Error(
      `RFB framebuffer dimensions out of range: ${width}x${height} (max ${MAX_FB_DIMENSION}x${MAX_FB_DIMENSION}).`,
    );
  }
  if (width * height > MAX_FB_PIXELS) {
    throw new Error(
      `RFB framebuffer pixel count ${width * height} exceeds limit ${MAX_FB_PIXELS}.`,
    );
  }
}

function validateRectBounds(
  fbWidth: number,
  fbHeight: number,
  x: number,
  y: number,
  w: number,
  h: number,
): void {
  if (w < 1 || h < 1 || x + w > fbWidth || y + h > fbHeight) {
    throw new Error(
      `RFB rectangle out of bounds: x=${x}, y=${y}, w=${w}, h=${h}, framebuffer=${fbWidth}x${fbHeight}.`,
    );
  }
}

/** Upper bound on deflate output for `rawBytes` of input (zlib's conservative compressBound plus sync-flush slack). */
function maxDeflatedBytes(rawBytes: number): number {
  return rawBytes + Math.ceil(rawBytes / 8) + Math.ceil(rawBytes / 64) + 1024;
}

/** A read deadline passed before the requested bytes arrived. No bytes were consumed. */
class RfbReadTimeoutError extends Error {}

export class BufferedSocketReader {
  private chunks: Array<Buffer | undefined> = [];
  private headIdx = 0;
  private headOffset = 0;
  private totalBytes = 0;
  private closedError: Error | null = null;
  private waiter: {
    need: number;
    resolve: (buf: Buffer) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  } | null = null;

  constructor(private readonly socket: Socket) {
    socket.on("data", (chunk: Buffer) => {
      if (this.closedError) return;
      if (chunk.length === 0) return;
      if (this.totalBytes + chunk.length > MAX_BUFFERED_BYTES) {
        this.fail(
          new Error(`RFB buffered data exceeded the ${MAX_BUFFERED_BYTES} byte limit`),
        );
        this.socket.destroy();
        return;
      }
      this.chunks.push(chunk);
      this.totalBytes += chunk.length;
      this.tryResolve();
    });
    socket.on("error", (err) => {
      this.fail(err);
    });
    socket.on("close", () => {
      this.fail(new Error("RFB socket closed unexpectedly"));
    });
  }

  private fail(err: Error): void {
    if (!this.closedError) {
      this.closedError = err;
    }
    this.chunks.length = 0;
    this.headIdx = 0;
    this.headOffset = 0;
    this.totalBytes = 0;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      clearTimeout(w.timer);
      w.reject(err);
    }
  }

  private compactIfNeeded(): void {
    if (this.headIdx === this.chunks.length) {
      this.chunks.length = 0;
      this.headIdx = 0;
    } else if (this.headIdx >= 64 && this.headIdx * 2 >= this.chunks.length) {
      this.chunks = this.chunks.slice(this.headIdx);
      this.headIdx = 0;
    }
  }

  private take(n: number): Buffer {
    if (n === 0) return EMPTY_BUFFER;
    const head = this.chunks[this.headIdx]!;
    const headAvail = head.length - this.headOffset;
    if (n <= headAvail) {
      const start = this.headOffset;
      const out =
        start === 0 && n === head.length ? head : head.subarray(start, start + n);
      this.totalBytes -= n;
      if (n === headAvail) {
        this.chunks[this.headIdx] = undefined;
        this.headIdx += 1;
        this.headOffset = 0;
        this.compactIfNeeded();
      } else {
        this.headOffset = start + n;
      }
      return out;
    }

    const out = Buffer.allocUnsafe(n);
    let offset = 0;
    while (offset < n) {
      const cur = this.chunks[this.headIdx]!;
      const curAvail = cur.length - this.headOffset;
      const remaining = n - offset;
      if (curAvail <= remaining) {
        cur.copy(out, offset, this.headOffset, cur.length);
        offset += curAvail;
        this.chunks[this.headIdx] = undefined;
        this.headIdx += 1;
        this.headOffset = 0;
      } else {
        cur.copy(out, offset, this.headOffset, this.headOffset + remaining);
        this.headOffset += remaining;
        offset += remaining;
      }
    }
    this.totalBytes -= n;
    this.compactIfNeeded();
    return out;
  }

  private tryResolve(): void {
    if (!this.waiter) return;
    if (this.totalBytes >= this.waiter.need) {
      const w = this.waiter;
      this.waiter = null;
      clearTimeout(w.timer);
      w.resolve(this.take(w.need));
    }
  }

  hasBufferedData(): boolean {
    return this.totalBytes > 0;
  }

  readExact(n: number, timeoutMs = 15000): Promise<Buffer> {
    if (!Number.isInteger(n) || n < 0) {
      return Promise.reject(new Error(`Invalid RFB read size: ${n}`));
    }
    if (n > MAX_BUFFERED_BYTES) {
      return Promise.reject(
        new Error(`RFB read size ${n} exceeds the ${MAX_BUFFERED_BYTES} byte buffer limit`),
      );
    }
    if (this.totalBytes >= n) {
      return Promise.resolve(this.take(n));
    }
    if (this.closedError) {
      return Promise.reject(this.closedError);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.waiter) {
          this.waiter = null;
          reject(new RfbReadTimeoutError(`RFB read timeout waiting for ${n} bytes`));
        }
      }, timeoutMs);
      this.waiter = { need: n, resolve, reject, timer };
    });
  }
}

export class RfbClient {
  private socket: Socket | null = null;
  private reader: BufferedSocketReader | null = null;
  private zlibInflater: Inflate | null = null;
  private inflaterError: Error | null = null;
  private abortInflate: ((err: Error) => void) | null = null;
  public width = 0;
  public height = 0;
  public desktopName = "";
  public serverVersion = "";
  public securityTypeUsed = 0;
  /** The Mac's screens, or empty when the server does not describe them. */
  private displays: RemoteDisplay[] = [];
  private framebuffer: Buffer = Buffer.alloc(0);
  /** The framebuffer viewed as one signed 32-bit integer per pixel. */
  private fb32 = new Int32Array(0);
  private ignoreClipboard = true;
  private clipboardMessagesIgnored = 0;
  private heldKeysyms = new Set<number>();
  private lastPointerX = 0;
  private lastPointerY = 0;
  private unconfirmedInput = false;
  private inputDelay: () => Promise<void> = async () => {};
  private inputReady: Promise<void> | undefined;
  private lastPointerMask = 0;
  private closed = false;

  async connect(options: RfbConnectOptions): Promise<void> {
    const timeoutMs = options.timeoutMs ?? 15000;
    this.ignoreClipboard = options.ignoreClipboard ?? true;

    const socket = await new Promise<Socket>((resolve, reject) => {
      const s = createConnection({ host: options.host, port: options.port });
      const timer = setTimeout(() => {
        s.destroy();
        reject(new Error(`RFB connect timeout to ${options.host}:${options.port}`));
      }, timeoutMs);
      s.once("connect", () => {
        clearTimeout(timer);
        s.setNoDelay(true);
        resolve(s);
      });
      s.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    this.socket = socket;
    this.reader = new BufferedSocketReader(socket);
    const inflater = createInflate({ chunkSize: INFLATE_CHUNK_BYTES });
    this.zlibInflater = inflater;
    inflater.on("error", (err) => {
      this.failInflate(err);
    });

    try {
      await this.completeHandshake(options, timeoutMs);
    } catch (err) {
      this.close();
      throw err;
    }
  }

  private async completeHandshake(options: RfbConnectOptions, timeoutMs: number): Promise<void> {
    if (!this.reader) {
      throw new Error("RFB reader not initialized");
    }

    // 1. ProtocolVersion handshake
    const versionBuf = await this.reader.readExact(12, timeoutMs);
    this.serverVersion = versionBuf.toString("ascii").trim();
    if (!this.serverVersion.startsWith("RFB ")) {
      throw new Error(`Invalid RFB server banner: "${this.serverVersion}"`);
    }
    // Always negotiate RFB 003.008 (supported by Apple RFB 003.889 and standard servers)
    await this.writeAll(Buffer.from("RFB 003.008\n", "ascii"));

    // 2. Security Types negotiation
    const numTypes = (await this.reader.readExact(1, timeoutMs))[0]!;
    if (numTypes === 0) {
      const reasonLen = (await this.reader.readExact(4, timeoutMs)).readUInt32BE(0);
      if (reasonLen > MAX_FIELD_BYTES) {
        throw new Error(`RFB handshake failure reason length ${reasonLen} exceeds limit.`);
      }
      const reason = (await this.reader.readExact(reasonLen, timeoutMs)).toString("utf8");
      throw new Error(`RFB server rejected handshake: ${reason}`);
    }
    const offeredTypes = [...(await this.reader.readExact(numTypes, timeoutMs))];

    const selected = this.selectSecurityType(offeredTypes, options);
    this.securityTypeUsed = selected;
    await this.writeAll(Buffer.from([selected]));

    // 3. Authenticate
    if (selected === SEC_APPLE_DH) {
      if (!options.username || !options.password) {
        throw new Error("Apple RFB Security Type 30 requires both username and password.");
      }
      const header = await this.reader.readExact(4, timeoutMs);
      const generator = header.readUInt16BE(0);
      const keyLength = header.readUInt16BE(2);
      if (keyLength < MIN_APPLE_DH_KEY_LENGTH || keyLength > MAX_APPLE_DH_KEY_LENGTH) {
        throw new Error(
          `Apple RFB DH keyLength ${keyLength} is outside the supported range ${MIN_APPLE_DH_KEY_LENGTH}..${MAX_APPLE_DH_KEY_LENGTH}.`,
        );
      }
      if (generator !== 2 && generator !== 5) {
        throw new Error(`Apple RFB DH generator ${generator} is not allowed.`);
      }
      const prime = await this.reader.readExact(keyLength, timeoutMs);
      const serverPublicKey = await this.reader.readExact(keyLength, timeoutMs);

      const auth = computeAppleARDAuth(
        { generator, keyLength, prime, serverPublicKey },
        options.username,
        options.password,
      );
      await this.writeAll(auth.payload);
    } else if (selected === SEC_VNC_AUTH) {
      if (!options.password) {
        throw new Error("VNC Security Type 2 requires a password.");
      }
      const challenge = await this.reader.readExact(16, timeoutMs);
      const response = computeVncDesResponse(challenge, options.password);
      await this.writeAll(response);
    }

    // 4. SecurityResult (RFC 6143 3.8 sends SecurityResult for all types including None)
    const secResult = (await this.reader.readExact(4, timeoutMs)).readUInt32BE(0);
    if (secResult !== 0) {
      let reason = `code ${secResult}`;
      try {
        const reasonLen = (await this.reader.readExact(4, 2000)).readUInt32BE(0);
        if (reasonLen > MAX_FIELD_BYTES) {
          reason = `code ${secResult} (failure reason too large)`;
        } else {
          reason = (await this.reader.readExact(reasonLen, 2000)).toString("utf8");
        }
      } catch {
        // Some servers close immediately without reason string
      }
      throw new Error(`RFB authentication failed (security type ${selected}): ${reason}`);
    }

    // 5. ClientInit (shared = 1 so we never kick existing console/viewers)
    await this.writeAll(Buffer.from([1]));

    // 6. ServerInit
    const serverInit = await this.reader.readExact(24, timeoutMs);
    const width = serverInit.readUInt16BE(0);
    const height = serverInit.readUInt16BE(2);
    validateFramebufferSize(width, height);
    const nameLen = serverInit.readUInt32BE(20);
    if (nameLen > MAX_FIELD_BYTES) {
      throw new Error(`RFB desktop name length ${nameLen} exceeds limit ${MAX_FIELD_BYTES}.`);
    }
    this.width = width;
    this.height = height;
    this.desktopName = (await this.reader.readExact(nameLen, timeoutMs)).toString("utf8");
    this.allocateFramebuffer(this.width, this.height);

    // 7. Request consistent 32-bit RGBA pixel format (little-endian: R, G, B, A)
    const setPixelFormat = Buffer.alloc(20, 0);
    setPixelFormat[0] = 0; // SetPixelFormat
    setPixelFormat[4] = 32; // bits-per-pixel
    setPixelFormat[5] = 24; // depth
    setPixelFormat[6] = 0; // big-endian-flag = false
    setPixelFormat[7] = 1; // true-colour-flag = true
    setPixelFormat.writeUInt16BE(255, 8); // red-max
    setPixelFormat.writeUInt16BE(255, 10); // green-max
    setPixelFormat.writeUInt16BE(255, 12); // blue-max
    setPixelFormat[14] = 0; // red-shift
    setPixelFormat[15] = 8; // green-shift
    setPixelFormat[16] = 16; // blue-shift
    await this.writeAll(setPixelFormat);

    // 8. SetEncodings: Zlib, Raw, CopyRect, DesktopSize, Apple display info
    const encodings = [
      ENC_ZLIB,
      ENC_RAW,
      ENC_COPYRECT,
      ENC_DESKTOP_SIZE,
      ENC_APPLE_DISPLAY_INFO,
      ENC_APPLE_DISPLAY_INFO_2,
    ];
    const setEnc = Buffer.alloc(4 + encodings.length * 4, 0);
    setEnc[0] = 2; // SetEncodings
    setEnc.writeUInt16BE(encodings.length, 2);
    encodings.forEach((enc, idx) => {
      setEnc.writeInt32BE(enc, 4 + idx * 4);
    });
    await this.writeAll(setEnc);
    if (this.isApple()) await this.readInitialDisplays();
  }

  private isApple(): boolean {
    return this.serverVersion.startsWith("RFB 003.889");
  }

  private async readInitialDisplays(): Promise<void> {
    const reader = this.requireReader();
    const remainingMs = startDeadline(DISPLAY_INFO_WAIT_MS);
    while (this.displays.length === 0) {
      let first: Buffer;
      try {
        first = await reader.readExact(1, remainingMs());
      } catch (err) {
        if (err instanceof RfbReadTimeoutError) return;
        throw err;
      }
      await this.readMessageBody(reader, first[0]!, startDeadline(5000));
    }
  }

  /**
   * Handles messages that already arrived. macOS announces monitor changes without being asked, and
   * an unread update could be mistaken for the answer to the next request.
   */
  private async drain(): Promise<void> {
    const reader = this.requireReader();
    while (reader.hasBufferedData()) {
      const first = await reader.readExact(1);
      await this.readMessageBody(reader, first[0]!, startDeadline(5000));
    }
  }

  /** The Mac's current screens. Not for use while another reader, such as a stream, is running. */
  async currentDisplays(): Promise<RemoteDisplay[]> {
    await this.drain();
    return this.displays;
  }

  /** Requests a full frame and waits until every screen has arrived. */
  async refresh(timeoutMs = 15000): Promise<void> {
    await this.drain();
    const remainingMs = startDeadline(timeoutMs);
    while (!(await this.fetchScreens(remainingMs))) {
      // The screens changed while they were being sent, so fetch the new ones.
    }
  }

  /** Returns false when the layout changed before the picture was complete. */
  private async fetchScreens(remainingMs: () => number): Promise<boolean> {
    if (this.displays.length === 0) {
      await this.requestUpdate(false);
      return !(await this.readNextUpdate(remainingMs())).resized;
    }
    // macOS sends each screen separately, and small strips of a neighbouring screen before it.
    for (const { framebuffer } of this.displays) {
      await this.requestUpdate(false, framebuffer);
      let missing: DirtyRect[] = [framebuffer];
      while (missing.length > 0) {
        const update = await this.readNextUpdate(remainingMs());
        if (update.resized) return false;
        for (const rect of update.receivedRects) {
          missing = missing.flatMap((area) => subtractRect(area, rect));
        }
      }
    }
    return true;
  }

  /** Requests one pixel. macOS ignores requests for areas that no screen covers. */
  private async requestProbe(): Promise<void> {
    const { x, y } = this.displays[0]?.framebuffer ?? { x: 0, y: 0 };
    await this.requestUpdate(false, { x, y, width: 1, height: 1 });
  }

  /** Applies a new framebuffer size and layout; returns whether the picture must be refetched. */
  private applyLayout(width: number, height: number, displays: RemoteDisplay[]): boolean {
    validateFramebufferSize(width, height);
    const resized = width !== this.width || height !== this.height;
    const moved =
      this.displays.length > 0 && JSON.stringify(displays) !== JSON.stringify(this.displays);
    this.displays = displays;
    if (!resized && !moved) return false;
    this.width = width;
    this.height = height;
    this.allocateFramebuffer(width, height);
    return true;
  }

  private selectSecurityType(offered: number[], options: RfbConnectOptions): number {
    if (offered.includes(SEC_APPLE_DH) && options.username && options.password) {
      return SEC_APPLE_DH;
    }

    if (options.allowInsecureAuth !== true) {
      if (offered.includes(SEC_APPLE_DH)) {
        throw new Error(
          "Apple RFB Security Type 30 requires both username and password (refusing insecure RFB auth downgrade).",
        );
      }
      const insecureTypes = offered.filter((t) => t === SEC_NONE || t === SEC_VNC_AUTH);
      if (insecureTypes.length > 0) {
        throw new Error(
          `RFB auth downgrade refused: server offered insecure security type(s) [${insecureTypes.join(", ")}] without Apple DH (Type 30). Set rfbAllowInsecureAuth: true to explicitly opt in.`,
        );
      }
      throw new Error(
        `No compatible RFB security type offered by server [${offered.join(", ")}]. Apple DH (Type 30) is required by default.`,
      );
    }

    if (offered.includes(SEC_VNC_AUTH) && options.password) {
      return SEC_VNC_AUTH;
    }
    if (offered.includes(SEC_NONE)) {
      return SEC_NONE;
    }
    throw new Error(
      `No compatible RFB security type offered by server [${offered.join(", ")}] for provided credentials.`,
    );
  }

  getStats(): {
    width: number;
    height: number;
    desktopName: string;
    serverVersion: string;
    securityTypeUsed: number;
    clipboardMessagesIgnored: number;
  } {
    return {
      width: this.width,
      height: this.height,
      desktopName: this.desktopName,
      serverVersion: this.serverVersion,
      securityTypeUsed: this.securityTypeUsed,
      clipboardMessagesIgnored: this.clipboardMessagesIgnored,
    };
  }

  isConnected(): boolean {
    return !this.closed && this.socket !== null && !this.socket.destroyed;
  }

  async requestUpdate(
    incremental: boolean,
    region: DirtyRect = { x: 0, y: 0, width: this.width, height: this.height },
  ): Promise<void> {
    this.ensureConnected();
    const req = Buffer.alloc(10);
    req[0] = 3; // FramebufferUpdateRequest
    req[1] = incremental ? 1 : 0;
    req.writeUInt16BE(region.x, 2);
    req.writeUInt16BE(region.y, 4);
    req.writeUInt16BE(region.width, 6);
    req.writeUInt16BE(region.height, 8);
    await this.writeAll(req);
  }

  private allocateFramebuffer(width: number, height: number): void {
    this.fb32 = new Int32Array(width * height);
    this.framebuffer = Buffer.from(this.fb32.buffer);
  }

  snapshot(options?: PngEncodeOptions): RfbFrame {
    const rgbaCopy = Buffer.from(this.framebuffer);
    const png = encodeRgbaToPng(rgbaCopy, this.width, this.height, { opaque: true, ...options });
    return {
      width: this.width,
      height: this.height,
      displays: this.displays,
      rgba: rgbaCopy,
      png,
      desktopName: this.desktopName,
      securityTypeUsed: this.securityTypeUsed,
    };
  }

  async snapshotAsync(options?: PngEncodeOptions): Promise<RfbFrame> {
    const width = this.width;
    const height = this.height;
    const rgbaCopy = Buffer.from(this.framebuffer);
    const displays = this.displays;
    const png = await encodeRgbaToPngAsync(rgbaCopy, width, height, { opaque: true, ...options });
    return {
      width,
      height,
      displays,
      rgba: rgbaCopy,
      png,
      desktopName: this.desktopName,
      securityTypeUsed: this.securityTypeUsed,
    };
  }

  /**
   * Encodes the entire framebuffer directly to PNG asynchronously without copying the RGBA buffer.
   * Scanlines are packed synchronously before yielding to libuv deflate, so later RFB updates cannot tear it.
   */
  async encodeFrameToPngAsync(options?: PngEncodeOptions): Promise<{
    width: number;
    height: number;
    png: Buffer;
    desktopName: string;
  }> {
    const width = this.width;
    const height = this.height;
    const desktopName = this.desktopName;
    const png = await encodeRgbaToPngAsync(this.framebuffer, width, height, {
      opaque: true,
      ...options,
    });
    return { width, height, png, desktopName };
  }

  /**
   * Encodes only a dirty sub-rectangle of the framebuffer directly to PNG asynchronously.
   */
  async encodeRectToPngAsync(rect: DirtyRect, options?: PngEncodeOptions): Promise<Buffer> {
    return encodeRgbaRectToPngAsync(
      this.framebuffer,
      this.width,
      this.height,
      rect.x,
      rect.y,
      rect.width,
      rect.height,
      { opaque: true, ...options },
    );
  }

  private requireReader(): BufferedSocketReader {
    this.ensureConnected();
    return this.reader!;
  }

  /** Reads server messages until a FramebufferUpdate arrives, within one overall deadline. */
  async readNextUpdate(timeoutMs = 15000): Promise<RfbUpdateEvent> {
    const reader = this.requireReader();
    const remainingMs = startDeadline(timeoutMs);
    while (true) {
      const msgType = (await reader.readExact(1, remainingMs()))[0]!;
      const update = await this.readMessageBody(reader, msgType, remainingMs);
      if (update) return update;
    }
  }

  /**
   * Waits for the next FramebufferUpdate however long the desktop stays unchanged. After each
   * `idleProbeMs` of silence it requests a 1x1 refresh, which a live server must answer, so an idle
   * screen stays connected and a dead peer is still detected. `timeoutMs` bounds each message
   * once its first byte has arrived.
   */
  async waitForUpdate(
    options: { idleProbeMs?: number; probeTimeoutMs?: number; timeoutMs?: number } = {},
  ): Promise<RfbUpdateEvent> {
    const { idleProbeMs = 60_000, probeTimeoutMs = 15_000, timeoutMs = 60_000 } = options;
    const reader = this.requireReader();
    while (true) {
      let first: Buffer;
      try {
        first = await reader.readExact(1, idleProbeMs);
      } catch (err) {
        if (!(err instanceof RfbReadTimeoutError)) throw err;
        await this.requestProbe();
        first = await reader.readExact(1, probeTimeoutMs);
      }
      const update = await this.readMessageBody(reader, first[0]!, startDeadline(timeoutMs));
      if (update) return update;
    }
  }

  /** Resolves once the server has read everything sent so far, by asking it for one pixel. */
  async roundTrip(timeoutMs: number): Promise<void> {
    await this.drain();
    const reader = this.requireReader();
    const remainingMs = startDeadline(timeoutMs);
    await this.requestProbe();
    while (true) {
      const first = await reader.readExact(1, remainingMs());
      const update = await this.readMessageBody(reader, first[0]!, remainingMs);
      if (update?.resized) await this.requestProbe();
      else if (update) return;
    }
  }

  /** Resolves once the server has read every input event sent so far. */
  async confirmInput(timeoutMs = 5000): Promise<void> {
    if (!this.unconfirmedInput) return;
    try {
      await this.roundTrip(timeoutMs);
    } catch (err) {
      throw new Error("Input was sent, but the Mac did not confirm receiving it.", { cause: err });
    }
    this.unconfirmedInput = false;
  }

  /** Version 1 has each screen's size but not its position, so only the total size is used. */
  private async readLegacyDisplayInfo(
    reader: BufferedSocketReader,
    remainingMs: () => number,
  ): Promise<{ width: number; height: number; displays: RemoteDisplay[] }> {
    const header = await reader.readExact(10, remainingMs());
    await reader.readExact(header.readUInt16BE(8) * 28, remainingMs());
    return { width: header.readUInt16BE(0), height: header.readUInt16BE(2), displays: [] };
  }

  /** Consumes one server message; returns null unless it changed the picture or answered a request. */
  private async readMessageBody(
    reader: BufferedSocketReader,
    msgType: number,
    remainingMs: () => number,
  ): Promise<RfbUpdateEvent | null> {
    if (msgType === 0) {
      // FramebufferUpdate
      await reader.readExact(1, remainingMs()); // padding
      const numRects = (await reader.readExact(2, remainingMs())).readUInt16BE(0);
      if (numRects > MAX_RECTS) {
        throw new Error(`RFB FramebufferUpdate rectangle count ${numRects} exceeds ${MAX_RECTS}.`);
      }
      let resized = false;
      let layoutOnly = numRects > 0;
      let dirtyRects: DirtyRect[] = [];
      const receivedRects: DirtyRect[] = [];

      for (let i = 0; i < numRects; i++) {
        const rectHdr = await reader.readExact(12, remainingMs());
        const x = rectHdr.readUInt16BE(0);
        const y = rectHdr.readUInt16BE(2);
        const w = rectHdr.readUInt16BE(4);
        const h = rectHdr.readUInt16BE(6);
        const encoding = rectHdr.readInt32BE(8);

        if (encoding === ENC_APPLE_DISPLAY_INFO || encoding === ENC_APPLE_DISPLAY_INFO_2) {
          const layout =
            encoding === ENC_APPLE_DISPLAY_INFO_2
              ? parseDisplayInfo(
                  await reader.readExact(
                    (await reader.readExact(2, remainingMs())).readUInt16BE(0),
                    remainingMs(),
                  ),
                )
              : await this.readLegacyDisplayInfo(reader, remainingMs);
          if (this.applyLayout(layout.width, layout.height, layout.displays)) {
            resized = true;
            dirtyRects = [{ x: 0, y: 0, width: this.width, height: this.height }];
          }
          continue;
        }
        layoutOnly = false;
        if (encoding !== ENC_DESKTOP_SIZE) receivedRects.push({ x, y, width: w, height: h });

        if (encoding === ENC_DESKTOP_SIZE) {
          validateFramebufferSize(w, h);
          this.width = w;
          this.height = h;
          this.displays = [];
          this.allocateFramebuffer(w, h);
          resized = true;
          dirtyRects = [{ x: 0, y: 0, width: w, height: h }];
        } else if (encoding === ENC_RAW) {
          validateRectBounds(this.width, this.height, x, y, w, h);
          const pixelBytes = w * h * 4;
          const pixels = await reader.readExact(pixelBytes, remainingMs());
          const changed = this.blitRaw(pixels, x, y, w, h);
          if (changed) dirtyRects.push(changed);
        } else if (encoding === ENC_ZLIB) {
          validateRectBounds(this.width, this.height, x, y, w, h);
          const zlen = (await reader.readExact(4, remainingMs())).readUInt32BE(0);
          const maxZlen = maxDeflatedBytes(w * h * 4);
          if (zlen > maxZlen) {
            throw new Error(`RFB Zlib rectangle length ${zlen} exceeds limit ${maxZlen}.`);
          }
          const zdata = await reader.readExact(zlen, remainingMs());
          const pixels = await this.inflateZlibChunk(zdata, w * h * 4, remainingMs());
          const changed = this.blitRaw(pixels, x, y, w, h);
          if (changed) dirtyRects.push(changed);
        } else if (encoding === ENC_COPYRECT) {
          validateRectBounds(this.width, this.height, x, y, w, h);
          const src = await reader.readExact(4, remainingMs());
          const sx = src.readUInt16BE(0);
          const sy = src.readUInt16BE(2);
          validateRectBounds(this.width, this.height, sx, sy, w, h);
          this.copyRect(sx, sy, x, y, w, h);
          dirtyRects.push({ x, y, width: w, height: h });
        } else {
          throw new Error(`Unsupported RFB rectangle encoding: ${encoding}`);
        }
      }

      if (layoutOnly && !resized) return null;
      return {
        width: this.width,
        height: this.height,
        updated: dirtyRects.length > 0,
        resized,
        rectCount: numRects,
        dirtyRects,
        receivedRects,
      };
    } else if (msgType === 1) {
      // SetColourMapEntries
      await reader.readExact(3, remainingMs());
      const count = (await reader.readExact(2, remainingMs())).readUInt16BE(0);
      await reader.readExact(count * 6, remainingMs());
    } else if (msgType === 2) {
      // Bell: ignore
    } else if (msgType === 3) {
      // ServerCutText (clipboard): drain and ignore so hung pboard never stalls control
      await reader.readExact(3, remainingMs());
      const textLen = (await reader.readExact(4, remainingMs())).readUInt32BE(0);
      if (textLen > MAX_FIELD_BYTES) {
        throw new Error(`RFB ServerCutText length ${textLen} exceeds limit ${MAX_FIELD_BYTES}.`);
      }
      await reader.readExact(textLen, remainingMs());
      if (this.ignoreClipboard) {
        this.clipboardMessagesIgnored += 1;
      }
    } else {
      throw new Error(`Unexpected RFB server message type: ${msgType}`);
    }
    return null;
  }

  async captureRawFrame(timeoutMs = 15000): Promise<RfbRawFrame> {
    await this.refresh(timeoutMs);
    return {
      width: this.width,
      height: this.height,
      displays: this.displays,
      rgba: Buffer.from(this.framebuffer),
      desktopName: this.desktopName,
      securityTypeUsed: this.securityTypeUsed,
    };
  }

  async captureFrame(timeoutMs = 15000): Promise<RfbFrame> {
    await this.refresh(timeoutMs);
    return this.snapshotAsync();
  }

  /**
   * Copies server pixels into the framebuffer as opaque RGBA and returns the bounding box of the
   * pixels that differ from what was there, or null when the server resent an identical region.
   */
  private blitRaw(pixels: Buffer, x: number, y: number, w: number, h: number): DirtyRect | null {
    const fb32 = this.fb32;
    const fbWidth = this.width;
    const src32 = viewAsInt32(pixels);
    let minX = w;
    let maxX = -1;
    let minY = -1;
    let maxY = -1;
    for (let row = 0; row < h; row++) {
      const src = row * w;
      const dst = (y + row) * fbWidth + x;
      let left = 0;
      while (left < w && fb32[dst + left] === (src32[src + left]! | OPAQUE_ALPHA)) left++;
      if (left === w) continue;
      let right = w - 1;
      while (fb32[dst + right] === (src32[src + right]! | OPAQUE_ALPHA)) right--;
      for (let i = left; i <= right; i++) {
        fb32[dst + i] = src32[src + i]! | OPAQUE_ALPHA;
      }
      if (left < minX) minX = left;
      if (right > maxX) maxX = right;
      if (minY < 0) minY = row;
      maxY = row;
    }
    if (minY < 0) return null;
    return { x: x + minX, y: y + minY, width: maxX - minX + 1, height: maxY - minY + 1 };
  }

  private copyRect(sx: number, sy: number, dx: number, dy: number, w: number, h: number): void {
    const fbStride = this.width * 4;
    const copyW = Math.max(0, Math.min(w, this.width - sx, this.width - dx));
    const copyH = Math.max(0, Math.min(h, this.height - sy, this.height - dy));
    if (copyW === 0 || copyH === 0) return;
    if (sx === 0 && dx === 0 && copyW === this.width) {
      const srcStart = sy * fbStride;
      this.framebuffer.copyWithin(dy * fbStride, srcStart, srcStart + copyH * fbStride);
      return;
    }
    // Walk rows bottom-up when moving down so overlapping regions are read before overwritten.
    const downward = dy > sy;
    for (let i = 0; i < copyH; i++) {
      const row = downward ? copyH - 1 - i : i;
      const srcStart = (sy + row) * fbStride + sx * 4;
      this.framebuffer.copyWithin((dy + row) * fbStride + dx * 4, srcStart, srcStart + copyW * 4);
    }
  }

  private failInflate(err: Error): void {
    if (!this.inflaterError) {
      this.inflaterError = err;
    }
    if (this.abortInflate) {
      const abort = this.abortInflate;
      this.abortInflate = null;
      abort(err);
    }
    this.close();
  }

  private inflateZlibChunk(
    zdata: Buffer,
    expectedBytes: number,
    timeoutMs: number,
  ): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const inflater = this.zlibInflater;
      if (!inflater) {
        reject(new Error("RFB zlib inflater not initialized"));
        return;
      }
      if (this.inflaterError) {
        reject(this.inflaterError);
        return;
      }
      if (!Number.isSafeInteger(expectedBytes) || expectedBytes <= 0) {
        reject(new Error(`Invalid RFB Zlib expected byte count: ${expectedBytes}`));
        return;
      }

      const chunks: Buffer[] = [];
      let total = 0;
      let settled = false;
      let timer: NodeJS.Timeout | null = null;

      const cleanup = () => {
        inflater.off("data", onData);
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (this.abortInflate === abort) {
          this.abortInflate = null;
        }
      };
      const settle = (err: Error | null, value?: Buffer) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (err) reject(err);
        else resolve(value!);
      };
      const abort = (err: Error) => {
        settle(err);
      };
      this.abortInflate = abort;

      const onData = (chunk: Buffer) => {
        if (settled) return;
        if (total + chunk.length > expectedBytes) {
          const err = new Error("RFB Zlib rectangle produced more data than expected");
          this.failInflate(err);
          settle(err);
          return;
        }
        chunks.push(chunk);
        total += chunk.length;
      };

      timer = setTimeout(() => {
        const err = new Error(`RFB Zlib inflate timed out after ${timeoutMs}ms`);
        this.failInflate(err);
        settle(err);
      }, Math.max(1, timeoutMs));

      inflater.on("data", onData);
      try {
        inflater.write(zdata, (writeErr) => {
          if (writeErr) {
            this.failInflate(writeErr);
            settle(writeErr);
            return;
          }
          if (settled) return;
          inflater.flush(() => {
            if (settled) return;
            if (total < expectedBytes) {
              settle(
                new Error(
                  `RFB Zlib rectangle truncated: expected ${expectedBytes} bytes, got ${total}`,
                ),
              );
              return;
            }
            settle(null, chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total));
          });
        });
      } catch (err) {
        const wrapped = err instanceof Error ? err : new Error(String(err));
        this.failInflate(wrapped);
        settle(wrapped);
      }
    });
  }

  /** Runs `wait` once, before the first click or key of this connection. */
  delayFirstInput(wait: () => Promise<void>): void {
    this.inputDelay = wait;
  }

  /**
   * Resolves once the Mac takes clicks and keys. They wait for this by themselves. Call it before
   * checking what has focus, so that nothing is waited for between the check and the typing.
   */
  waitUntilInputWorks(): Promise<void> {
    this.inputReady ??= this.inputDelay();
    return this.inputReady;
  }

  async sendPointerEvent(x: number, y: number, buttonMask: number): Promise<void> {
    this.ensureConnected();
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new Error("Pointer coordinates must be finite numbers.");
    }
    const clampedX = Math.max(0, Math.min(65535, Math.round(x)));
    const clampedY = Math.max(0, Math.min(65535, Math.round(y)));
    this.lastPointerX = clampedX;
    this.lastPointerY = clampedY;
    this.lastPointerMask = buttonMask & 0xff;
    const buf = Buffer.alloc(6);
    buf[0] = 5; // PointerEvent
    buf[1] = this.lastPointerMask;
    buf.writeUInt16BE(clampedX, 2);
    buf.writeUInt16BE(clampedY, 4);
    this.unconfirmedInput = true;
    await this.waitUntilInputWorks();
    await this.writeAll(buf);
  }

  async move(x: number, y: number): Promise<void> {
    await this.sendPointerEvent(x, y, 0);
  }

  async click(
    x: number,
    y: number,
    button: "left" | "middle" | "right" = "left",
    clickCount = 1,
  ): Promise<void> {
    const mask = button === "left" ? 1 : button === "middle" ? 2 : 4;
    await this.sendPointerEvent(x, y, 0);
    await delay(25);
    for (let i = 0; i < clickCount; i++) {
      await this.sendPointerEvent(x, y, mask);
      await delay(35);
      await this.sendPointerEvent(x, y, 0);
      if (i + 1 < clickCount) {
        await delay(50);
      }
    }
  }

  /** Presses at `from`, moves to `to` over `durationMs`, and releases there. */
  async drag(
    from: { x: number; y: number },
    to: { x: number; y: number },
    durationMs = DEFAULT_DRAG_MS,
  ): Promise<void> {
    await this.sendPointerEvent(from.x, from.y, 0);
    await delay(25);
    await this.sendPointerEvent(from.x, from.y, 1);
    await delay(DRAG_DWELL_MS);
    const steps = Math.max(1, Math.round(durationMs / DRAG_STEP_MS));
    for (let step = 1; step <= steps; step++) {
      const progress = step / steps;
      await this.sendPointerEvent(
        from.x + (to.x - from.x) * progress,
        from.y + (to.y - from.y) * progress,
        1,
      );
      await delay(DRAG_STEP_MS);
    }
    await delay(DRAG_DWELL_MS);
    await this.sendPointerEvent(to.x, to.y, 0);
  }

  async scroll(x: number, y: number, deltaY: number): Promise<void> {
    if (!Number.isFinite(deltaY)) {
      throw new Error("scroll deltaY must be a finite number.");
    }
    if (deltaY === 0) return;
    const steps = Math.max(1, Math.min(MAX_SCROLL_DELTA, Math.abs(Math.round(deltaY))));
    const mask = deltaY < 0 ? 8 : 16; // bit 3 = wheel up, bit 4 = wheel down
    for (let i = 0; i < steps; i++) {
      await this.sendPointerEvent(x, y, mask);
      await delay(15);
      await this.sendPointerEvent(x, y, 0);
      await delay(15);
    }
  }

  async sendKeyEvent(keysym: number, down: boolean): Promise<void> {
    this.ensureConnected();
    if (!Number.isInteger(keysym) || keysym < 0 || keysym > 0xffffffff) {
      throw new Error(`Invalid keysym: ${String(keysym)}`);
    }
    const ks = keysym >>> 0;
    if (down) this.heldKeysyms.add(ks);
    else this.heldKeysyms.delete(ks);
    const buf = Buffer.alloc(8);
    buf[0] = 4; // KeyEvent
    buf[1] = down ? 1 : 0;
    buf.writeUInt16BE(0, 2);
    buf.writeUInt32BE(this.isApple() && ks === XK_SPACE ? XK_KP_SPACE : ks, 4);
    this.unconfirmedInput = true;
    await this.waitUntilInputWorks();
    await this.writeAll(buf);
  }

  /** Releases every currently held mouse button and keysym so disconnect/blur never leaves stuck modifiers. */
  async releaseAllInputs(): Promise<void> {
    if (!this.isConnected()) {
      this.heldKeysyms.clear();
      this.lastPointerMask = 0;
      return;
    }
    if (this.lastPointerMask !== 0) {
      try {
        await this.sendPointerEvent(this.lastPointerX, this.lastPointerY, 0);
      } catch {
        this.lastPointerMask = 0;
      }
    }
    const keys = [...this.heldKeysyms];
    this.heldKeysyms.clear();
    for (const ks of keys) {
      try {
        const buf = Buffer.alloc(8);
        buf[0] = 4;
        buf[1] = 0;
        buf.writeUInt32BE(ks, 4);
        await this.writeAll(buf);
      } catch {
        // Ignore teardown write failures
      }
    }
  }

  async pressShortcut(shortcut: string): Promise<void> {
    const keysyms = parseShortcut(shortcut);
    if (keysyms.length > MAX_SHORTCUT_KEYS) {
      throw new Error(`Shortcut may contain at most ${MAX_SHORTCUT_KEYS} keys.`);
    }
    for (const ks of keysyms) {
      await this.sendKeyEvent(ks, true);
      await delay(15);
    }
    for (let i = keysyms.length - 1; i >= 0; i--) {
      await this.sendKeyEvent(keysyms[i]!, false);
      await delay(15);
    }
  }

  async typeText(text: string, delayMs = 5): Promise<void> {
    if (!Number.isFinite(delayMs) || delayMs < 0) {
      throw new Error("typeText delayMs must be a finite non-negative number.");
    }
    if (text.length > MAX_TYPE_TEXT_CHARS) {
      throw new Error(`typeText payload exceeds the ${MAX_TYPE_TEXT_CHARS} character limit.`);
    }
    // screensharingd drops keysyms above U+FFFF but accepts the two UTF-16 halves of an emoji.
    for (const codeUnit of text.split("")) {
      const ks = charToKeysym(codeUnit);
      await this.sendKeyEvent(ks, true);
      await delay(delayMs);
      await this.sendKeyEvent(ks, false);
      await delay(delayMs);
    }
  }

  close(): void {
    this.closed = true;
    this.heldKeysyms.clear();
    this.lastPointerMask = 0;
    if (this.abortInflate) {
      const abort = this.abortInflate;
      this.abortInflate = null;
      abort(new Error("RFB client closed"));
    }
    const inflater = this.zlibInflater;
    this.zlibInflater = null;
    if (inflater) {
      try {
        inflater.destroy();
      } catch {
        // Inflater already destroyed.
      }
    }
    if (this.socket) {
      this.socket.destroy();
      this.socket = null;
    }
    this.reader = null;
  }

  private ensureConnected(): void {
    if (!this.socket || !this.reader) {
      throw new Error("RFB client is not connected");
    }
  }

  private writeAll(buf: Buffer): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!this.socket) {
        reject(new Error("RFB socket not open"));
        return;
      }
      this.socket.write(buf, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Views pixel bytes as 32-bit integers, copying only when the bytes are not 4-byte aligned. */
function viewAsInt32(bytes: Buffer): Int32Array {
  if ((bytes.byteOffset & 3) === 0) {
    return new Int32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >>> 2);
  }
  const aligned = new Uint8Array(bytes);
  return new Int32Array(aligned.buffer, 0, aligned.byteLength >>> 2);
}

/** Returns a function giving the milliseconds left, throwing once the deadline has passed. */
function startDeadline(timeoutMs: number): () => number {
  const deadline = Date.now() + timeoutMs;
  return () => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error("Timed out waiting for RFB FramebufferUpdate");
    }
    return remaining;
  };
}
