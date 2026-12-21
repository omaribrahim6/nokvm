import { createServer, type Server, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { RfbClient } from "../src/rfb/client.js";

const W = 4;
const H = 3;
let server: Server | null = null;

afterEach(async () => {
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
  }
});

function rect(x: number, y: number, w: number, h: number, encoding: number, body: Buffer): Buffer {
  const hdr = Buffer.alloc(16);
  hdr[0] = 0;
  hdr.writeUInt16BE(1, 2);
  hdr.writeUInt16BE(x, 4);
  hdr.writeUInt16BE(y, 6);
  hdr.writeUInt16BE(w, 8);
  hdr.writeUInt16BE(h, 10);
  hdr.writeInt32BE(encoding, 12);
  return Buffer.concat([hdr, body]);
}

function copyRectBody(sx: number, sy: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt16BE(sx, 0);
  b.writeUInt16BE(sy, 2);
  return b;
}

/** Raw 4x3 frame where pixel (x, y) is RGB (10y + x, y, x) with a zero padding byte. */
function rawFrame(): Buffer {
  const pix = Buffer.alloc(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      pix[i] = 10 * y + x;
      pix[i + 1] = y;
      pix[i + 2] = x;
      pix[i + 3] = 0;
    }
  }
  return pix;
}

function rowOf(rgba: Buffer, y: number): number[] {
  return [...rgba.subarray(y * W * 4, (y + 1) * W * 4)];
}

async function startServer(updates: Buffer[]): Promise<number> {
  server = createServer((socket: Socket) => {
    let stage: "ver" | "sec" | "init" | "loop" = "ver";
    let buf = Buffer.alloc(0);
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
          const init = Buffer.alloc(28);
          init.writeUInt16BE(W, 0);
          init.writeUInt16BE(H, 2);
          init.writeUInt32BE(4, 20);
          Buffer.from("Blit").copy(init, 24);
          socket.write(init);
          stage = "loop";
        } else {
          if (buf.length < 1) return;
          const t = buf[0]!;
          const size = t === 0 ? 20 : t === 3 ? 10 : t === 2 ? 4 + buf.readUInt16BE(2) * 4 : 1;
          if (buf.length < size) return;
          buf = buf.subarray(size);
          if (t === 3) {
            const next = updates.shift();
            if (next) socket.write(next);
          }
        }
      }
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  return (server.address() as { port: number }).port;
}

describe("RfbClient blit and CopyRect", () => {
  it("forces opaque alpha on raw rects and handles overlapping CopyRect in both directions", async () => {
    const port = await startServer([
      rect(0, 0, W, H, 0, rawFrame()),
      rect(0, 1, W, 2, 1, copyRectBody(0, 0)), // move rows 0-1 down by one (overlapping)
      rect(0, 0, W, 2, 1, copyRectBody(0, 1)), // move rows 1-2 up by one (overlapping)
    ]);
    const client = new RfbClient();
    await client.connect({ host: "127.0.0.1", port, allowInsecureAuth: true });
    try {
      await client.requestUpdate(false);
      await client.readNextUpdate(5000);
      const base = Buffer.from(client.snapshot().rgba);
      const expectedBase = rawFrame();
      for (let i = 3; i < expectedBase.length; i += 4) expectedBase[i] = 255;
      expect([...base]).toEqual([...expectedBase]);

      await client.requestUpdate(true);
      await client.readNextUpdate(5000);
      const down = client.snapshot().rgba;
      expect(rowOf(down, 0)).toEqual(rowOf(base, 0));
      expect(rowOf(down, 1)).toEqual(rowOf(base, 0));
      expect(rowOf(down, 2)).toEqual(rowOf(base, 1));

      const afterDown = Buffer.from(down);
      await client.requestUpdate(true);
      await client.readNextUpdate(5000);
      const up = client.snapshot().rgba;
      expect(rowOf(up, 0)).toEqual(rowOf(afterDown, 1));
      expect(rowOf(up, 1)).toEqual(rowOf(afterDown, 2));
      expect(rowOf(up, 2)).toEqual(rowOf(afterDown, 2));
    } finally {
      client.close();
    }
  });
});
