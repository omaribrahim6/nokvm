import { createServer, type Server, type Socket } from "node:net";
import { deflateSync } from "node:zlib";

export function makePatternRgba(width: number, height: number, seed = 1): Buffer {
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

export function rfbUpdateMsg(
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

export interface ScriptedRfbServer {
  port: number;
  pushIncremental: (msg: Buffer) => void;
  /** KeyEvent and PointerEvent messages received, in order. */
  inputs: Array<{ keysym: number; down: boolean } | { x: number; y: number; mask: number }>;
  connectionCount: () => number;
  /** Stops answering on the connections open now, like a peer that vanished without closing the socket. */
  goSilent: () => void;
  /** Drops every open connection, like a Mac that restarted Screen Sharing. */
  dropConnections: () => void;
  openConnections: () => number;
  close: () => Promise<void>;
}

export async function startScriptedRfbServer(
  initWidth: number,
  initHeight: number,
  initialFullMsg: Buffer,
  onFullRefresh?: () => Buffer,
): Promise<ScriptedRfbServer> {
  const sockets = new Set<Socket>();
  const pendingMsgs: Buffer[] = [];
  let awaitingIncSocket: Socket | null = null;
  const inputs: ScriptedRfbServer["inputs"] = [];
  let connections = 0;
  const silenced = new Set<Socket>();

  const server: Server = createServer((socket) => {
    sockets.add(socket);
    connections += 1;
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
            if (silenced.has(socket)) continue;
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
          } else if (t === 4) {
            if (buf.length < 8) return;
            inputs.push({ keysym: buf.readUInt32BE(4), down: buf[1] === 1 });
            buf = buf.subarray(8);
          } else if (t === 5) {
            if (buf.length < 6) return;
            inputs.push({ x: buf.readUInt16BE(2), y: buf.readUInt16BE(4), mask: buf[1]! });
            buf = buf.subarray(6);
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
    inputs,
    connectionCount: () => connections,
    goSilent: () => {
      for (const s of sockets) silenced.add(s);
    },
    dropConnections: () => {
      for (const s of sockets) s.destroy();
    },
    openConnections: () => sockets.size,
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
