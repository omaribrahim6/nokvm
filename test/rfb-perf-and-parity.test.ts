import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync, inflateSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { T3NoKVMConfigSchema, TargetConfigSchema } from "../src/config/schema.js";
import { saveConfig } from "../src/config/store.js";
import {
  BufferedSocketReader,
  MAX_BUFFERED_SOCKET_BYTES,
  RfbClient,
} from "../src/rfb/client.js";
import {
  downscaleRgba,
  encodeRgbaRectToPngAsync,
  encodeRgbaToPng,
  encodeRgbaToPngAsync,
} from "../src/rfb/png.js";
import {
  TargetSession,
  type StreamFramePayload,
  type StreamPatchPayload,
} from "../src/runtime/target-session.js";
import { startWebUiServer } from "../src/ui/server.js";

/** Pure-Node PNG decoder supporting Color Type 2 (RGB) and 6 (RGBA), filter 0 (None) and 2 (Up). */
function decodePngToRgba(png: Buffer): {
  width: number;
  height: number;
  colorType: number;
  rgba: Buffer;
} {
  expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  let offset = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;
  const idatChunks: Buffer[] = [];

  while (offset < png.length) {
    const len = png.readUInt32BE(offset);
    const type = png.subarray(offset + 4, offset + 8).toString("ascii");
    const data = png.subarray(offset + 8, offset + 8 + len);
    offset += 12 + len;
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      expect(data[8]).toBe(8); // bit depth
      colorType = data[9]!;
    } else if (type === "IDAT") {
      idatChunks.push(data);
    } else if (type === "IEND") {
      break;
    }
  }

  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : 0;
  expect(bpp).toBeGreaterThan(0);

  const inflated = inflateSync(Buffer.concat(idatChunks));
  const rowBytes = width * bpp;
  expect(inflated.length).toBe((rowBytes + 1) * height);

  const unfiltered = Buffer.alloc(rowBytes * height);
  for (let y = 0; y < height; y++) {
    const filter = inflated[y * (rowBytes + 1)]!;
    const srcRow = y * (rowBytes + 1) + 1;
    const dstRow = y * rowBytes;
    if (filter === 0) {
      inflated.copy(unfiltered, dstRow, srcRow, srcRow + rowBytes);
    } else if (filter === 2) {
      for (let i = 0; i < rowBytes; i++) {
        const prior = y === 0 ? 0 : unfiltered[dstRow - rowBytes + i]!;
        unfiltered[dstRow + i] = (inflated[srcRow + i]! + prior) & 0xff;
      }
    } else {
      throw new Error(`Unsupported test PNG filter: ${filter}`);
    }
  }

  if (bpp === 4) {
    return { width, height, colorType, rgba: unfiltered };
  }
  const rgba = Buffer.alloc(width * height * 4);
  for (let i = 0, o = 0; i < unfiltered.length; i += 3, o += 4) {
    rgba[o] = unfiltered[i]!;
    rgba[o + 1] = unfiltered[i + 1]!;
    rgba[o + 2] = unfiltered[i + 2]!;
    rgba[o + 3] = 255;
  }
  return { width, height, colorType, rgba };
}

function compositeRgba(
  canvas: Buffer,
  canvasWidth: number,
  patch: Buffer,
  px: number,
  py: number,
  pw: number,
  ph: number,
): void {
  for (let row = 0; row < ph; row++) {
    const srcOff = row * pw * 4;
    const dstOff = ((py + row) * canvasWidth + px) * 4;
    patch.copy(canvas, dstOff, srcOff, srcOff + pw * 4);
  }
}

function makePatternRgba(width: number, height: number, seed = 1): Buffer {
  const buf = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      buf[i] = (x * 13 + y * 7 + seed * 29) & 0xff;
      buf[i + 1] = (x * 5 + y * 19 + seed * 11) & 0xff;
      buf[i + 2] = (x * 23 + y * 3 + seed * 43) & 0xff;
      buf[i + 3] = 255;
    }
  }
  return buf;
}

function rfbUpdateMsg(
  rects: Array<
    | { kind: "raw"; x: number; y: number; w: number; h: number; pixels: Buffer }
    | { kind: "zlib"; x: number; y: number; w: number; h: number; pixels: Buffer }
    | { kind: "copyrect"; x: number; y: number; w: number; h: number; sx: number; sy: number }
    | { kind: "resize"; w: number; h: number }
  >,
): Buffer {
  const parts: Buffer[] = [];
  const hdr = Buffer.alloc(4);
  hdr[0] = 0; // FramebufferUpdate
  hdr.writeUInt16BE(rects.length, 2);
  parts.push(hdr);

  for (const r of rects) {
    const rh = Buffer.alloc(12);
    if (r.kind === "resize") {
      rh.writeUInt16BE(0, 0);
      rh.writeUInt16BE(0, 2);
      rh.writeUInt16BE(r.w, 4);
      rh.writeUInt16BE(r.h, 6);
      rh.writeInt32BE(-223, 8);
      parts.push(rh);
    } else if (r.kind === "raw") {
      rh.writeUInt16BE(r.x, 0);
      rh.writeUInt16BE(r.y, 2);
      rh.writeUInt16BE(r.w, 4);
      rh.writeUInt16BE(r.h, 6);
      rh.writeInt32BE(0, 8);
      parts.push(rh, r.pixels);
    } else if (r.kind === "zlib") {
      rh.writeUInt16BE(r.x, 0);
      rh.writeUInt16BE(r.y, 2);
      rh.writeUInt16BE(r.w, 4);
      rh.writeUInt16BE(r.h, 6);
      rh.writeInt32BE(6, 8);
      const z = deflateSync(r.pixels);
      const zl = Buffer.alloc(4);
      zl.writeUInt32BE(z.length, 0);
      parts.push(rh, zl, z);
    } else {
      rh.writeUInt16BE(r.x, 0);
      rh.writeUInt16BE(r.y, 2);
      rh.writeUInt16BE(r.w, 4);
      rh.writeUInt16BE(r.h, 6);
      rh.writeInt32BE(1, 8);
      const src = Buffer.alloc(4);
      src.writeUInt16BE(r.sx, 0);
      src.writeUInt16BE(r.sy, 2);
      parts.push(rh, src);
    }
  }
  return Buffer.concat(parts);
}

interface ScriptedRfbServer {
  port: number;
  pushIncremental: (msg: Buffer) => void;
  close: () => Promise<void>;
}

async function startScriptedRfbServer(
  initWidth: number,
  initHeight: number,
  initialFullMsg: Buffer,
  onFullRefresh?: () => Buffer,
): Promise<ScriptedRfbServer> {
  const sockets = new Set<Socket>();
  const pendingMsgs: Buffer[] = [];
  let awaitingIncSocket: Socket | null = null;

  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => {
      sockets.delete(socket);
      if (awaitingIncSocket === socket) awaitingIncSocket = null;
    });
    let stage: "ver" | "sec" | "init" | "loop" = "ver";
    let buf = Buffer.alloc(0);
    let sentFirst = false;
    socket.write("RFB 003.008\n");

    socket.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      while (true) {
        if (stage === "ver") {
          if (buf.length < 12) return;
          buf = buf.subarray(12);
          socket.write(Buffer.from([1, 1]));
          stage = "sec";
        } else if (stage === "sec") {
          if (buf.length < 1) return;
          buf = buf.subarray(1);
          socket.write(Buffer.alloc(4, 0));
          stage = "init";
        } else if (stage === "init") {
          if (buf.length < 1) return;
          buf = buf.subarray(1);
          const init = Buffer.alloc(24 + 4);
          init.writeUInt16BE(initWidth, 0);
          init.writeUInt16BE(initHeight, 2);
          init.writeUInt32BE(4, 20);
          Buffer.from("Perf").copy(init, 24);
          socket.write(init);
          stage = "loop";
        } else {
          if (buf.length < 1) return;
          const t = buf[0]!;
          if (t === 0) {
            if (buf.length < 20) return;
            buf = buf.subarray(20);
          } else if (t === 2) {
            if (buf.length < 4) return;
            const n = buf.readUInt16BE(2);
            if (buf.length < 4 + n * 4) return;
            buf = buf.subarray(4 + n * 4);
          } else if (t === 3) {
            if (buf.length < 10) return;
            const inc = buf[1] === 1;
            buf = buf.subarray(10);
            if (!inc) {
              if (!sentFirst) {
                sentFirst = true;
                socket.write(initialFullMsg);
              } else if (onFullRefresh) {
                socket.write(onFullRefresh());
              } else {
                socket.write(initialFullMsg);
              }
            } else {
              const queued = pendingMsgs.shift();
              if (queued) {
                socket.write(queued);
              } else {
                awaitingIncSocket = socket;
              }
            }
          } else {
            return;
          }
        }
      }
    });
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;

  return {
    port,
    pushIncremental(msg: Buffer) {
      if (awaitingIncSocket && !awaitingIncSocket.destroyed) {
        const s = awaitingIncSocket;
        awaitingIncSocket = null;
        s.write(msg);
      } else {
        pendingMsgs.push(msg);
      }
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}

const cleanups: Array<() => Promise<void> | void> = [];
const prevConfigDir = process.env["T3NOKVM_CONFIG_DIR"];

afterEach(async () => {
  if (prevConfigDir === undefined) delete process.env["T3NOKVM_CONFIG_DIR"];
  else process.env["T3NOKVM_CONFIG_DIR"] = prevConfigDir;
  while (cleanups.length) {
    await cleanups.pop()!();
  }
});

describe("BufferedSocketReader O(n) chunk queue & 64 MiB cap", () => {
  it("handles arbitrary multi-chunk splits, exact boundaries, zero-length chunks, and queue compaction", async () => {
    const fakeSocket = new EventEmitter() as unknown as Socket & { destroyed: boolean };
    fakeSocket.destroyed = false;
    fakeSocket.destroy = (() => {
      fakeSocket.destroyed = true;
      return fakeSocket;
    }) as unknown as Socket["destroy"];

    const reader = new BufferedSocketReader(fakeSocket);
    const total = 10_000;
    const expected = Buffer.alloc(total);
    for (let i = 0; i < total; i++) expected[i] = (i * 31 + 7) & 0xff;

    // Feed 250+ chunks of varying sizes (including 0-byte, 1-byte, 3-byte, 73-byte) to exercise compaction
    const splitSizes = [0, 1, 3, 7, 17, 64, 1, 0, 29, 53];
    let pos = 0;
    let sIdx = 0;
    while (pos < total) {
      const sz = Math.min(total - pos, splitSizes[sIdx++ % splitSizes.length]!);
      fakeSocket.emit("data", expected.subarray(pos, pos + sz));
      pos += sz;
    }

    // Read back with mismatched sizes (exact, partial, spanning many chunks, and 0)
    expect((await reader.readExact(0)).length).toBe(0);
    const pieces: Buffer[] = [];
    const readSizes = [1, 2, 5, 13, 128, 777, 19, 1024, 3, 512];
    let readTotal = 0;
    let rIdx = 0;
    while (readTotal < total) {
      const want = Math.min(total - readTotal, readSizes[rIdx++ % readSizes.length]!);
      pieces.push(await reader.readExact(want));
      readTotal += want;
    }
    expect(Buffer.concat(pieces).equals(expected)).toBe(true);

    // Async waiter resolution across delayed chunks
    const asyncRead = reader.readExact(12, 2000);
    fakeSocket.emit("data", Buffer.from("hello"));
    fakeSocket.emit("data", Buffer.from(" "));
    fakeSocket.emit("data", Buffer.from("world!"));
    expect((await asyncRead).toString("utf8")).toBe("hello world!");
  });

  it("strictly enforces the 64 MiB MAX_BUFFERED_SOCKET_BYTES limit and destroys socket on overflow", async () => {
    const fakeSocket = new EventEmitter() as unknown as Socket;
    let destroyCalls = 0;
    fakeSocket.destroy = (() => {
      destroyCalls += 1;
      return fakeSocket;
    }) as unknown as Socket["destroy"];

    const reader = new BufferedSocketReader(fakeSocket);
    await expect(reader.readExact(MAX_BUFFERED_SOCKET_BYTES + 1)).rejects.toThrow(/buffer limit/i);

    const pending = reader.readExact(MAX_BUFFERED_SOCKET_BYTES, 5000);
    const chunk16M = Buffer.allocUnsafe(16 * 1024 * 1024);
    for (let i = 0; i < 4; i++) {
      // 4 * 16 MiB = 64 MiB exactly (waiter resolves at 64 MiB)
      if (i < 3) fakeSocket.emit("data", chunk16M);
    }
    // Emit 16 MiB + 1 byte -> exceeds 64 MiB limit!
    fakeSocket.emit("data", Buffer.allocUnsafe(16 * 1024 * 1024 + 1));

    await expect(pending).rejects.toThrow(/exceeded the .* byte limit/i);
    expect(destroyCalls).toBe(1);
  });
});

describe("PNG async encoder, opaque Up filter, and Retina 2x fast downscale", () => {
  it("encodes valid decodable PNGs with sync/async pixel parity across RGBA, opaque RGB+Up, odd widths, and unaligned views", async () => {
    const dims: Array<[number, number]> = [
      [1, 1],
      [3, 5],
      [17, 13],
      [64, 48],
    ];
    for (const [w, h] of dims) {
      const rgba = makePatternRgba(w, h, w + h);

      // Default RGBA sync vs async
      const syncRgba = encodeRgbaToPng(rgba, w, h);
      const asyncRgba = await encodeRgbaToPngAsync(rgba, w, h);
      expect(decodePngToRgba(syncRgba).colorType).toBe(6);
      expect(decodePngToRgba(syncRgba).rgba.equals(rgba)).toBe(true);
      expect(decodePngToRgba(asyncRgba).rgba.equals(rgba)).toBe(true);

      // Opaque RGB + Up filter sync vs async
      const syncOpaque = encodeRgbaToPng(rgba, w, h, { opaque: true });
      const asyncOpaque = await encodeRgbaToPngAsync(rgba, w, h, { opaque: true });
      const decSync = decodePngToRgba(syncOpaque);
      const decAsync = decodePngToRgba(asyncOpaque);
      expect(decSync.colorType).toBe(2);
      expect(decAsync.colorType).toBe(2);
      expect(decSync.rgba.equals(rgba)).toBe(true);
      expect(decAsync.rgba.equals(rgba)).toBe(true);

      // Unaligned Uint8Array view (byteOffset % 4 !== 0) exercises fallback cleanly
      const padded = Buffer.alloc(rgba.length + 3);
      rgba.copy(padded, 1);
      const unaligned = padded.subarray(1, 1 + rgba.length);
      const unalignedPng = await encodeRgbaToPngAsync(unaligned, w, h, { opaque: true });
      expect(decodePngToRgba(unalignedPng).rgba.equals(rgba)).toBe(true);
    }

    // Sub-rect direct encode matches full-image slice pixel-for-pixel
    const full = makePatternRgba(40, 30, 9);
    const subPng = await encodeRgbaRectToPngAsync(full, 40, 30, 7, 5, 13, 11, { opaque: true });
    const decodedSub = decodePngToRgba(subPng);
    expect(decodedSub.width).toBe(13);
    expect(decodedSub.height).toBe(11);
    for (let y = 0; y < 11; y++) {
      const expectedRow = full.subarray(((5 + y) * 40 + 7) * 4, ((5 + y) * 40 + 20) * 4);
      const actualRow = decodedSub.rgba.subarray(y * 13 * 4, (y + 1) * 13 * 4);
      expect(actualRow.equals(expectedRow)).toBe(true);
    }
  });

  it("Retina 2x downscaleRgba matches reference Math.round(sum/4) bit-for-bit on aligned and unaligned buffers", () => {
    const w = 26;
    const h = 18;
    const src = Buffer.alloc(w * h * 4);
    const edgeVals = [0, 1, 2, 3, 127, 128, 253, 254, 255];
    for (let i = 0; i < src.length; i++) {
      src[i] = edgeVals[(i * 7 + (i >> 2)) % edgeVals.length]!;
    }

    // Reference exact Math.round((a+b+c+d)/4)
    const ow = w / 2;
    const oh = h / 2;
    const ref = Buffer.alloc(ow * oh * 4);
    for (let oy = 0; oy < oh; oy++) {
      for (let ox = 0; ox < ow; ox++) {
        for (let c = 0; c < 4; c++) {
          const sum =
            src[((oy * 2) * w + ox * 2) * 4 + c]! +
            src[((oy * 2) * w + ox * 2 + 1) * 4 + c]! +
            src[((oy * 2 + 1) * w + ox * 2) * 4 + c]! +
            src[((oy * 2 + 1) * w + ox * 2 + 1) * 4 + c]!;
          ref[(oy * ow + ox) * 4 + c] = Math.round(sum / 4);
        }
      }
    }

    // Aligned SWAR 32-bit fast path
    const fastAligned = downscaleRgba(src, w, h, ow, oh);
    expect(fastAligned.equals(ref)).toBe(true);

    // Unaligned fallback path (byteOffset = 1)
    const padded = Buffer.alloc(src.length + 2);
    src.copy(padded, 1);
    const fastUnaligned = downscaleRgba(padded.subarray(1, 1 + src.length), w, h, ow, oh);
    expect(fastUnaligned.equals(ref)).toBe(true);
  });
});

describe("RfbClient dirtyRect tracking & compositing pixel parity", () => {
  it("tracks exact dirty bounding box across Raw, Zlib, and CopyRect and composites patches identically to full frame", async () => {
    const W = 64;
    const H = 48;
    const base = makePatternRgba(W, H, 1);
    const rawPatch = makePatternRgba(10, 8, 2);
    const zlibPatch = makePatternRgba(12, 10, 3);

    const srv = await startScriptedRfbServer(
      W,
      H,
      rfbUpdateMsg([{ kind: "raw", x: 0, y: 0, w: W, h: H, pixels: base }]),
    );
    cleanups.push(() => srv.close());

    const client = new RfbClient();
    cleanups.push(() => client.close());
    await client.connect({ host: "127.0.0.1", port: srv.port, allowInsecureAuth: true });

    // Initial full frame
    await client.requestUpdate(false);
    const initUp = await client.readNextUpdate(5000);
    expect(initUp.updated).toBe(true);
    expect(initUp.resized).toBe(false);
    expect(initUp.dirtyRect).toEqual({ x: 0, y: 0, width: W, height: H });

    const initialDecoded = decodePngToRgba((await client.snapshotAsync()).png);
    const canvas = Buffer.from(initialDecoded.rgba);

    // Multi-rect incremental update (Raw + Zlib)
    srv.pushIncremental(
      rfbUpdateMsg([
        { kind: "raw", x: 4, y: 6, w: 10, h: 8, pixels: rawPatch },
        { kind: "zlib", x: 20, y: 12, w: 12, h: 10, pixels: zlibPatch },
      ]),
    );
    await client.requestUpdate(true);
    const inc1 = await client.readNextUpdate(5000);
    expect(inc1.updated).toBe(true);
    expect(inc1.resized).toBe(false);
    // Bounding box of (4..14, 6..14) U (20..32, 12..22) = (4, 6, 28, 16)
    expect(inc1.dirtyRect).toEqual({ x: 4, y: 6, width: 28, height: 16 });

    const patch1Png = await client.encodeRectToPngAsync(inc1.dirtyRect!);
    const patch1Dec = decodePngToRgba(patch1Png);
    compositeRgba(
      canvas,
      W,
      patch1Dec.rgba,
      inc1.dirtyRect!.x,
      inc1.dirtyRect!.y,
      inc1.dirtyRect!.width,
      inc1.dirtyRect!.height,
    );

    // CopyRect incremental update
    srv.pushIncremental(
      rfbUpdateMsg([{ kind: "copyrect", x: 34, y: 24, w: 16, h: 12, sx: 4, sy: 6 }]),
    );
    await client.requestUpdate(true);
    const inc2 = await client.readNextUpdate(5000);
    expect(inc2.dirtyRect).toEqual({ x: 34, y: 24, width: 16, height: 12 });

    const patch2Png = await client.encodeRectToPngAsync(inc2.dirtyRect!);
    const patch2Dec = decodePngToRgba(patch2Png);
    compositeRgba(
      canvas,
      W,
      patch2Dec.rgba,
      inc2.dirtyRect!.x,
      inc2.dirtyRect!.y,
      inc2.dirtyRect!.width,
      inc2.dirtyRect!.height,
    );

    // Composited canvas MUST be 100% pixel-exact with a fresh full-frame PNG decode
    const fullFinal = decodePngToRgba((await client.snapshotAsync()).png);
    expect(canvas.equals(fullFinal.rgba)).toBe(true);
  });
});

describe("TargetSession patch streaming, lazy full-frame encode, resize, and SSE fan-out", () => {
  it("emits patch for small updates, full frame for large updates & resize, and serves fresh full frame on late join", async () => {
    const W = 100;
    const H = 100;
    const base = makePatternRgba(W, H, 10);
    const resizedPixels = makePatternRgba(120, 80, 77);
    let resized = false;

    const srv = await startScriptedRfbServer(
      W,
      H,
      rfbUpdateMsg([{ kind: "raw", x: 0, y: 0, w: W, h: H, pixels: base }]),
      () =>
        resized
          ? rfbUpdateMsg([{ kind: "raw", x: 0, y: 0, w: 120, h: 80, pixels: resizedPixels }])
          : rfbUpdateMsg([{ kind: "raw", x: 0, y: 0, w: W, h: H, pixels: base }]),
    );
    cleanups.push(() => srv.close());

    const target = TargetConfigSchema.parse({
      id: "mac-patch-test",
      mode: "local",
      host: "127.0.0.1",
      rfbHost: "127.0.0.1",
      rfbPort: srv.port,
      rfbTunnelOverSsh: false,
      rfbAllowInsecureAuth: true,
    });

    const session = new TargetSession(target, { autoReconnect: false });
    (session as unknown as { minFrameIntervalMs: number }).minFrameIntervalMs = 0;
    cleanups.push(() => session.close());

    const frames: StreamFramePayload[] = [];
    const patches: StreamPatchPayload[] = [];
    session.on("frame", (f: StreamFramePayload) => frames.push(f));
    session.on("patch", (p: StreamPatchPayload) => patches.push(p));

    await session.ensureConnected();
    expect(frames).toHaveLength(1);
    expect(patches).toHaveLength(0);
    expect(session.getLastFrame()?.seq).toBe(1);

    // 1. Small 10x10 update (1% area <= 40%) -> emits patch, NOT full frame
    const smallPixels = makePatternRgba(10, 10, 21);
    const patchPromise = new Promise<StreamPatchPayload>((r) => session.once("patch", r));
    srv.pushIncremental(rfbUpdateMsg([{ kind: "raw", x: 15, y: 25, w: 10, h: 10, pixels: smallPixels }]));
    const p1 = await patchPromise;
    expect(p1).toMatchObject({ x: 15, y: 25, width: 10, height: 10, frameWidth: 100, frameHeight: 100 });
    expect(frames).toHaveLength(1);
    expect(decodePngToRgba(Buffer.from(p1.pngBase64, "base64")).rgba.equals(smallPixels)).toBe(true);
    // lastFrame is lazily invalidated after patch
    expect(session.getLastFrame()).toBeNull();

    // 2. Late-joining viewer calls getOrEncodeLastFrameAsync() -> fresh full frame WITH patch, no extra broadcast
    const lateFull = await session.getOrEncodeLastFrameAsync();
    expect(frames).toHaveLength(1); // Existing viewers were not spammed with a full frame
    expect(lateFull.width).toBe(100);
    expect(lateFull.height).toBe(100);
    const expectedCanvas = Buffer.from(base);
    compositeRgba(expectedCanvas, W, smallPixels, 15, 25, 10, 10);
    expect(decodePngToRgba(Buffer.from(lateFull.pngBase64, "base64")).rgba.equals(expectedCanvas)).toBe(true);
    expect(session.getLastFrame()?.seq).toBe(lateFull.seq);

    // 3. Large 80x80 update (64% area > 40%) -> emits full frame instead of patch
    const largePixels = makePatternRgba(80, 80, 33);
    const largeFramePromise = new Promise<StreamFramePayload>((r) => session.once("frame", r));
    srv.pushIncremental(rfbUpdateMsg([{ kind: "raw", x: 10, y: 10, w: 80, h: 80, pixels: largePixels }]));
    const f2 = await largeFramePromise;
    expect(f2.width).toBe(100);
    expect(f2.height).toBe(100);
    expect(patches).toHaveLength(1);

    // 4. DesktopSize resize -> emits full frame with new dimensions
    resized = true;
    const resizeFramePromise = new Promise<StreamFramePayload>((r) => session.once("frame", r));
    srv.pushIncremental(rfbUpdateMsg([{ kind: "resize", w: 120, h: 80 }]));
    const f3 = await resizeFramePromise;
    expect(f3.width).toBe(120);
    expect(f3.height).toBe(80);
    expect(decodePngToRgba(Buffer.from(f3.pngBase64, "base64")).rgba.equals(resizedPixels)).toBe(true);
  });

  it("forwards SSE patch events to existing clients, serves full frame to late joiners, and honors kill switch", async () => {
    const dir = mkdtempSync(join(tmpdir(), "t3nokvm-sse-patch-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    process.env["T3NOKVM_CONFIG_DIR"] = dir;

    const W = 80;
    const H = 60;
    const base = makePatternRgba(W, H, 5);
    const srv = await startScriptedRfbServer(
      W,
      H,
      rfbUpdateMsg([{ kind: "raw", x: 0, y: 0, w: W, h: H, pixels: base }]),
    );
    cleanups.push(() => srv.close());

    saveConfig(
      T3NoKVMConfigSchema.parse({
        defaultTarget: "mac",
        policyMode: "owner-approved",
        targets: {
          mac: {
            id: "mac",
            mode: "local",
            host: "127.0.0.1",
            rfbHost: "127.0.0.1",
            rfbPort: srv.port,
            rfbTunnelOverSsh: false,
            rfbAllowInsecureAuth: true,
          },
        },
      }),
    );

    const ui = await startWebUiServer({ targetId: "mac", host: "127.0.0.1", port: 0 });
    cleanups.push(() => ui.close());

    const openSse = async () => {
      const ac = new AbortController();
      const res = await fetch(`${ui.url}/api/stream`, {
        headers: { Authorization: `Bearer ${ui.ownerToken}` },
        signal: ac.signal,
      });
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      const events: Array<{ event: string; data: string }> = [];
      let waiters: Array<() => void> = [];
      const notify = () => {
        const w = waiters;
        waiters = [];
        for (const fn of w) fn();
      };
      const pump = (async () => {
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            let sep: number;
            while ((sep = buf.indexOf("\n\n")) >= 0) {
              const block = buf.slice(0, sep);
              buf = buf.slice(sep + 2);
              let ev = "message";
              let data = "";
              for (const line of block.split("\n")) {
                if (line.startsWith("event: ")) ev = line.slice(7);
                else if (line.startsWith("data: ")) data = line.slice(6);
              }
              events.push({ event: ev, data });
              notify();
            }
          }
        } catch {
          // Aborted on cleanup
        } finally {
          notify();
        }
      })();
      const waitForEvent = async (
        predicate: (e: { event: string; data: string }) => boolean,
        timeoutMs = 5000,
      ) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const found = events.find(predicate);
          if (found) return found;
          await new Promise<void>((r) => {
            const t = setTimeout(r, 50);
            waiters.push(() => {
              clearTimeout(t);
              r();
            });
          });
        }
        throw new Error(`Timed out waiting for SSE event; saw: ${JSON.stringify(events.map((e) => e.event))}`);
      };
      return {
        events,
        waitForEvent,
        close: async () => {
          ac.abort();
          await pump;
        },
      };
    };

    const client1 = await openSse();
    cleanups.push(() => client1.close());
    const c1Init = await client1.waitForEvent((e) => e.event === "frame");
    expect(JSON.parse(c1Init.data)).toMatchObject({ width: W, height: H });

    // Wait past minFrameIntervalMs (100ms), then push a small 8x8 incremental update
    await new Promise((r) => setTimeout(r, 120));
    const small = makePatternRgba(8, 8, 99);
    srv.pushIncremental(rfbUpdateMsg([{ kind: "raw", x: 12, y: 14, w: 8, h: 8, pixels: small }]));

    const c1Patch = await client1.waitForEvent((e) => e.event === "patch");
    expect(JSON.parse(c1Patch.data)).toMatchObject({
      x: 12,
      y: 14,
      width: 8,
      height: 8,
      frameWidth: W,
      frameHeight: H,
    });

    // Late-joining client #2 MUST receive an up-to-date full frame including the 8x8 patch!
    const client2 = await openSse();
    cleanups.push(() => client2.close());
    const c2Init = await client2.waitForEvent((e) => e.event === "frame");
    const c2Frame = JSON.parse(c2Init.data) as StreamFramePayload;
    const expectedCanvas = Buffer.from(base);
    compositeRgba(expectedCanvas, W, small, 12, 14, 8, 8);
    expect(decodePngToRgba(Buffer.from(c2Frame.pngBase64, "base64")).rgba.equals(expectedCanvas)).toBe(true);

    // Engage kill switch -> both SSE clients receive killed status
    const killRes = await fetch(`${ui.url}/api/kill`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ui.ownerToken}`,
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    expect(killRes.status).toBe(200);
    await client1.waitForEvent((e) => e.event === "status" && e.data === "killed");
    await client2.waitForEvent((e) => e.event === "status" && e.data === "killed");

    // /api/frame MUST return 423 after kill switch engagement
    const frameAfterKill = await fetch(`${ui.url}/api/frame`, {
      headers: { Authorization: `Bearer ${ui.ownerToken}` },
    });
    expect(frameAfterKill.status).toBe(423);
  });

  it("enforces kill switch on cached frames, coalesces concurrent full encodes, and never serves stale frames if viewers leave during throttle window", async () => {
    const W = 80;
    const H = 80;
    const base = makePatternRgba(W, H, 15);
    const srv = await startScriptedRfbServer(
      W,
      H,
      rfbUpdateMsg([{ kind: "raw", x: 0, y: 0, w: W, h: H, pixels: base }]),
    );
    cleanups.push(() => srv.close());

    let killed = false;
    const target = TargetConfigSchema.parse({
      id: "mac-coalesce-test",
      mode: "local",
      host: "127.0.0.1",
      rfbHost: "127.0.0.1",
      rfbPort: srv.port,
      rfbTunnelOverSsh: false,
      rfbAllowInsecureAuth: true,
    });

    const session = new TargetSession(target, {
      autoReconnect: false,
      isKilled: () => killed,
    });
    // Use a 250ms throttle window so we can disconnect the viewer before flush timer fires
    (session as unknown as { minFrameIntervalMs: number }).minFrameIntervalMs = 250;
    cleanups.push(() => session.close());

    const onFrame = () => {};
    const onPatch = () => {};
    session.on("frame", onFrame);
    session.on("patch", onPatch);

    await session.ensureConnected();
    expect(session.getLastFrame()).not.toBeNull();

    // Push a small update immediately inside the 250ms throttle window, then disconnect all viewers
    const updatedRect = makePatternRgba(12, 12, 88);
    srv.pushIncremental(rfbUpdateMsg([{ kind: "raw", x: 5, y: 5, w: 12, h: 12, pixels: updatedRect }]));
    await new Promise((r) => setTimeout(r, 40));
    session.off("frame", onFrame);
    session.off("patch", onPatch);
    // Wait past the 250ms timer callback
    await new Promise((r) => setTimeout(r, 260));

    // Cached lastFrame MUST be invalidated (frameDirty = true), NOT stale!
    expect(session.getLastFrame()).toBeNull();

    // Concurrent callers to getOrEncodeLastFrameAsync() MUST coalesce into the same seq and return updated pixels
    const [fA, fB, fC] = await Promise.all([
      session.getOrEncodeLastFrameAsync(),
      session.getOrEncodeLastFrameAsync(),
      session.getOrEncodeLastFrameAsync(),
    ]);
    expect(fA.seq).toBe(fB.seq);
    expect(fB.seq).toBe(fC.seq);
    const expected = Buffer.from(base);
    compositeRgba(expected, W, updatedRect, 5, 5, 12, 12);
    expect(decodePngToRgba(Buffer.from(fA.pngBase64, "base64")).rgba.equals(expected)).toBe(true);

    // Engaging kill switch MUST immediately block both getLastFrame() and getOrEncodeLastFrameAsync()
    killed = true;
    expect(session.getLastFrame()).toBeNull();
    await expect(session.getOrEncodeLastFrameAsync()).rejects.toThrow(/Kill switch/i);
  });
});
