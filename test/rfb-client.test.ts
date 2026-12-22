import { createDecipheriv, createHash, randomBytes } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";
import { deflateSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { bigIntToFixedBytes, bytesToBigInt, modPow } from "../src/rfb/auth-apple-dh.js";
import { computeVncDesResponse } from "../src/rfb/auth-vnc-des.js";
import { RfbClient } from "../src/rfb/client.js";

// RFC 3526 1536-bit MODP Group 5 safe prime (192 bytes, >= 1024-bit requirement)
const TEST_PRIME_HEX =
  "FFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD1" +
  "29024E088A67CC74020BBEA63B139B22514A08798E3404DD" +
  "EF9519B3CD3A431B302B0A6DF25F14374FE1356D6D51C245" +
  "E485B576625E7EC6F44C42E9A637ED6B0BFF5CB6F406B7ED" +
  "EE386BFB5A899FA5AE9F24117C4B1FE649286651ECE45B3D" +
  "C2007CB8A163BF0598DA48361C55D39A69163FA8FD24CF5F" +
  "83655D23DCA3AD961C62F356208552BB9ED529077096966D" +
  "670C354E4ABC9804F1746C08CA237327FFFFFFFFFFFFFFFF";

interface MockRfbServerHandle {
  port: number;
  receivedPointers: Array<{ x: number; y: number; mask: number }>;
  receivedKeys: Array<{ keysym: number; down: boolean }>;
  close: () => Promise<void>;
}

async function startMockAppleRfbServer(opts: {
  expectedUser: string;
  expectedPass: string;
  useZlib?: boolean;
  sendClipboardSpam?: boolean;
}): Promise<MockRfbServerHandle> {
  const receivedPointers: Array<{ x: number; y: number; mask: number }> = [];
  const receivedKeys: Array<{ keysym: number; down: boolean }> = [];
  const prime = Buffer.from(TEST_PRIME_HEX, "hex");
  const p = bytesToBigInt(prime);
  const generator = 5;
  const serverPriv = (bytesToBigInt(randomBytes(prime.length)) % (p - 2n)) + 2n;
  const serverPub = bigIntToFixedBytes(modPow(BigInt(generator), serverPriv, p), prime.length);

  const server: Server = createServer((socket: Socket) => {
    let stage: "version" | "sec" | "ard" | "init" | "loop" = "version";
    let buf = Buffer.alloc(0);

    socket.write("RFB 003.889\n");

    socket.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      while (true) {
        if (stage === "version") {
          if (buf.length < 12) return;
          buf = buf.subarray(12);
          stage = "sec";
          socket.write(Buffer.from([2, 30, 2])); // Offer Apple DH (30) and VNC (2)
        } else if (stage === "sec") {
          if (buf.length < 1) return;
          const chosen = buf[0]!;
          buf = buf.subarray(1);
          if (chosen !== 30) {
            socket.destroy();
            return;
          }
          const hdr = Buffer.alloc(4);
          hdr.writeUInt16BE(generator, 0);
          hdr.writeUInt16BE(prime.length, 2);
          socket.write(Buffer.concat([hdr, prime, serverPub]));
          stage = "ard";
        } else if (stage === "ard") {
          const need = 128 + prime.length;
          if (buf.length < need) return;
          const ciphertext = buf.subarray(0, 128);
          const clientPub = bytesToBigInt(buf.subarray(128, need));
          buf = buf.subarray(need);

          const shared = bigIntToFixedBytes(modPow(clientPub, serverPriv, p), prime.length);
          const aesKey = createHash("md5").update(shared).digest();
          const dec = createDecipheriv("aes-128-ecb", aesKey, null);
          dec.setAutoPadding(false);
          const plain = Buffer.concat([dec.update(ciphertext), dec.final()]);
          const u = plain.subarray(0, plain.indexOf(0)).toString("utf8");
          const passBlock = plain.subarray(64, 128);
          const pw = passBlock.subarray(0, passBlock.indexOf(0)).toString("utf8");

          const result = Buffer.alloc(4);
          result.writeUInt32BE(u === opts.expectedUser && pw === opts.expectedPass ? 0 : 1, 0);
          socket.write(result);
          if (u !== opts.expectedUser || pw !== opts.expectedPass) {
            socket.end();
            return;
          }
          stage = "init";
        } else if (stage === "init") {
          if (buf.length < 1) return;
          buf = buf.subarray(1); // shared flag
          const name = Buffer.from("Mock MacBook Pro", "utf8");
          const init = Buffer.alloc(24 + name.length);
          init.writeUInt16BE(4, 0); // width = 4
          init.writeUInt16BE(2, 2); // height = 2
          init.writeUInt32BE(name.length, 20);
          name.copy(init, 24);
          socket.write(init);
          stage = "loop";
        } else if (stage === "loop") {
          if (buf.length < 1) return;
          const msgType = buf[0]!;
          if (msgType === 0) {
            if (buf.length < 20) return;
            buf = buf.subarray(20);
          } else if (msgType === 2) {
            if (buf.length < 4) return;
            const n = buf.readUInt16BE(2);
            if (buf.length < 4 + n * 4) return;
            buf = buf.subarray(4 + n * 4);
          } else if (msgType === 3) {
            if (buf.length < 10) return;
            buf = buf.subarray(10);

            if (opts.sendClipboardSpam) {
              const clip = Buffer.from("HUNG_PBOARD_CLIPBOARD_TEXT", "utf8");
              const cutHdr = Buffer.alloc(8);
              cutHdr[0] = 3; // ServerCutText
              cutHdr.writeUInt32BE(clip.length, 4);
              socket.write(Buffer.concat([cutHdr, clip]));
            }

            // 4x2 solid blue RGBA framebuffer
            const pixels = Buffer.alloc(4 * 2 * 4);
            for (let i = 0; i < 8; i++) {
              pixels[i * 4] = 10;
              pixels[i * 4 + 1] = 20;
              pixels[i * 4 + 2] = 240;
              pixels[i * 4 + 3] = 255;
            }

            const hdr = Buffer.alloc(16);
            hdr[0] = 0; // FramebufferUpdate
            hdr.writeUInt16BE(1, 2); // 1 rect
            hdr.writeUInt16BE(0, 4);
            hdr.writeUInt16BE(0, 6);
            hdr.writeUInt16BE(4, 8);
            hdr.writeUInt16BE(2, 10);

            if (opts.useZlib) {
              hdr.writeInt32BE(6, 12); // Zlib encoding
              const z = deflateSync(pixels);
              const zlen = Buffer.alloc(4);
              zlen.writeUInt32BE(z.length, 0);
              socket.write(Buffer.concat([hdr, zlen, z]));
            } else {
              hdr.writeInt32BE(0, 12); // Raw encoding
              socket.write(Buffer.concat([hdr, pixels]));
            }
          } else if (msgType === 4) {
            if (buf.length < 8) return;
            const down = buf[1] === 1;
            const keysym = buf.readUInt32BE(4);
            receivedKeys.push({ keysym, down });
            buf = buf.subarray(8);
          } else if (msgType === 5) {
            if (buf.length < 6) return;
            const mask = buf[1]!;
            const x = buf.readUInt16BE(2);
            const y = buf.readUInt16BE(4);
            receivedPointers.push({ x, y, mask });
            buf = buf.subarray(6);
          } else {
            return;
          }
        }
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  return {
    port,
    receivedPointers,
    receivedKeys,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

let activeServer: MockRfbServerHandle | null = null;

afterEach(async () => {
  if (activeServer) {
    await activeServer.close();
    activeServer = null;
  }
});

describe("RfbClient integration against mock Apple RFB 003.889 server", () => {
  it("authenticates with Type 30 DH, ignores ServerCutText spam, captures Zlib PNG, and sends input", async () => {
    activeServer = await startMockAppleRfbServer({
      expectedUser: "macuser",
      expectedPass: "hunter2!",
      useZlib: true,
      sendClipboardSpam: true,
    });

    const client = new RfbClient();
    await client.connect({
      host: "127.0.0.1",
      port: activeServer.port,
      username: "macuser",
      password: "hunter2!",
    });

    const frame = await client.captureFrame();
    expect(frame.width).toBe(4);
    expect(frame.height).toBe(2);
    expect(frame.desktopName).toBe("Mock MacBook Pro");
    expect(frame.securityTypeUsed).toBe(30);
    // PNG magic bytes: 89 50 4E 47 0D 0A 1A 0A
    expect(frame.png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    expect(frame.rgba[0]).toBe(10);
    expect(frame.rgba[1]).toBe(20);
    expect(frame.rgba[2]).toBe(240);
    expect(client.getStats().clipboardMessagesIgnored).toBe(1);

    await client.click(120, 340, "left", 1);
    await client.pressShortcut("cmd+space");
    await new Promise((r) => setTimeout(r, 80));

    client.close();

    expect(activeServer.receivedPointers.some((p) => p.x === 120 && p.y === 340 && p.mask === 1)).toBe(true);
    expect(activeServer.receivedKeys.some((k) => k.keysym === 0xffeb && k.down)).toBe(true);
    expect(activeServer.receivedKeys.some((k) => k.keysym === 0xff80 && k.down)).toBe(true);
  });

  it("rejects invalid Apple ARD credentials cleanly", async () => {
    activeServer = await startMockAppleRfbServer({
      expectedUser: "macuser",
      expectedPass: "correct-pass",
    });

    const client = new RfbClient();
    await expect(
      client.connect({
        host: "127.0.0.1",
        port: activeServer.port,
        username: "macuser",
        password: "wrong-pass",
      }),
    ).rejects.toThrow(/authentication failed/i);
    client.close();
  });

  it("refuses RFB Security Type 1 (None) downgrade by default", async () => {
    const srv = createServer((socket) => {
      socket.on("error", () => {});
      let buf = Buffer.alloc(0);
      socket.write("RFB 003.008\n");
      socket.on("data", (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        if (buf.length >= 12) {
          socket.write(Buffer.from([1, 1])); // Offer ONLY Type 1 (None)
        }
      });
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const port = (srv.address() as { port: number }).port;

    const client = new RfbClient();
    try {
      await expect(
        client.connect({
          host: "127.0.0.1",
          port,
          username: "macuser",
          password: "secret",
        }),
      ).rejects.toThrow(/RFB auth downgrade refused/i);
    } finally {
      client.close();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it("refuses RFB Security Type 2 (VNC DES) by default and allows it only with allowInsecureAuth: true", async () => {
    const expectedPass = "vncpass8";
    const challenge = Buffer.from("00112233445566778899aabbccddeeff", "hex");
    const expectedResp = computeVncDesResponse(challenge, expectedPass);

    const srv = createServer((socket) => {
      socket.on("error", () => {});
      let stage: "ver" | "sec" | "des" | "init" = "ver";
      let buf = Buffer.alloc(0);
      socket.write("RFB 003.008\n");
      socket.on("data", (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (true) {
          if (stage === "ver") {
            if (buf.length < 12) return;
            buf = buf.subarray(12);
            socket.write(Buffer.from([1, 2])); // Offer ONLY Type 2 (VNC DES)
            stage = "sec";
          } else if (stage === "sec") {
            if (buf.length < 1) return;
            const chosen = buf[0]!;
            buf = buf.subarray(1);
            if (chosen !== 2) {
              socket.destroy();
              return;
            }
            socket.write(challenge);
            stage = "des";
          } else if (stage === "des") {
            if (buf.length < 16) return;
            const resp = buf.subarray(0, 16);
            buf = buf.subarray(16);
            const result = Buffer.alloc(4);
            result.writeUInt32BE(resp.equals(expectedResp) ? 0 : 1, 0);
            socket.write(result);
            stage = "init";
          } else {
            if (buf.length < 1) return;
            buf = buf.subarray(1);
            const init = Buffer.alloc(24 + 3);
            init.writeUInt16BE(2, 0);
            init.writeUInt16BE(2, 2);
            init.writeUInt32BE(3, 20);
            Buffer.from("VNC").copy(init, 24);
            socket.write(init);
            return;
          }
        }
      });
    });

    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const port = (srv.address() as { port: number }).port;

    const strictClient = new RfbClient();
    const optInClient = new RfbClient();
    try {
      await expect(
        strictClient.connect({
          host: "127.0.0.1",
          port,
          password: expectedPass,
        }),
      ).rejects.toThrow(/RFB auth downgrade refused/i);

      await optInClient.connect({
        host: "127.0.0.1",
        port,
        password: expectedPass,
        allowInsecureAuth: true,
      });
      expect(optInClient.securityTypeUsed).toBe(2);
      expect(optInClient.desktopName).toBe("VNC");
    } finally {
      strictClient.close();
      optInClient.close();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});
