import { createServer, type Server, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { TargetConfigSchema } from "../src/config/schema.js";
import { TargetSession, type ReconnectEvent } from "../src/runtime/target-session.js";

function startMockRfbServer(port = 0, incrementalUpdates = 0): Promise<{
  server: Server;
  port: number;
  sockets: Set<Socket>;
  closeHard: () => Promise<void>;
}> {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));

    let stage: "ver" | "sec" | "init" | "loop" = "ver";
    let buf = Buffer.alloc(0);
    socket.write("RFB 003.008\n");

    socket.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      while (true) {
        if (stage === "ver") {
          if (buf.length < 12) return;
          buf = buf.subarray(12);
          socket.write(Buffer.from([1, 1])); // None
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
          init.writeUInt16BE(2, 0);
          init.writeUInt16BE(2, 2);
          init.writeUInt32BE(4, 20);
          Buffer.from("Mac!").copy(init, 24);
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
            const respond = !inc || incrementalUpdates > 0;
            if (inc && respond) incrementalUpdates -= 1;
            if (respond) {
              const hdr = Buffer.alloc(16);
              hdr[0] = 0;
              hdr.writeUInt16BE(1, 2);
              hdr.writeUInt16BE(0, 4);
              hdr.writeUInt16BE(0, 6);
              hdr.writeUInt16BE(2, 8);
              hdr.writeUInt16BE(2, 10);
              hdr.writeInt32BE(0, 12);
              socket.write(Buffer.concat([hdr, Buffer.alloc(16, inc ? 100 : 200)]));
            }
          } else {
            return;
          }
        }
      }
    });
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      const addr = server.address() as { port: number };
      resolve({
        server,
        port: addr.port,
        sockets,
        closeHard: () =>
          new Promise((res) => {
            for (const s of sockets) s.destroy();
            server.close(() => res());
          }),
      });
    });
  });
}

let activeClose: (() => Promise<void>) | null = null;
afterEach(async () => {
  if (activeClose) {
    await activeClose();
    activeClose = null;
  }
});

describe("TargetSession exponential-backoff auto-reconnect", () => {
  it("automatically reconnects after simulated Wi-Fi drop and cancels cleanly on close()", async () => {
    const srv1 = await startMockRfbServer(0);
    const port = srv1.port;
    activeClose = srv1.closeHard;

    const target = TargetConfigSchema.parse({
      id: "mac-wifi-test",
      mode: "local",
      host: "127.0.0.1",
      rfbHost: "127.0.0.1",
      rfbPort: port,
      rfbTunnelOverSsh: false,
      rfbAllowInsecureAuth: true,
    });

    const session = new TargetSession(target, {
      autoReconnect: true,
      initialReconnectDelayMs: 120,
      maxReconnectDelayMs: 400,
    });

    const reconnectEvents: ReconnectEvent[] = [];
    let reconnectedResolve: (() => void) | null = null;
    const reconnectedPromise = new Promise<void>((r) => {
      reconnectedResolve = r;
    });

    session.on("reconnecting", (ev: ReconnectEvent) => reconnectEvents.push(ev));
    session.on("reconnected", () => reconnectedResolve?.());

    await session.ensureConnected();
    expect(session.isActive()).toBe(true);
    expect(session.getLastFrame()?.seq).toBe(1);

    // Simulate Wi-Fi outage: hard drop server and sockets
    await srv1.closeHard();
    activeClose = null;
    await new Promise((r) => setTimeout(r, 220));
    expect(reconnectEvents.length).toBeGreaterThanOrEqual(1);

    // Simulate Wi-Fi returning: restart server on same port
    const srv2 = await startMockRfbServer(port);
    activeClose = srv2.closeHard;

    await Promise.race([
      reconnectedPromise,
      new Promise((_, rej) => setTimeout(() => rej(new Error("Did not auto-reconnect in time")), 4000)),
    ]);

    expect(session.isActive()).toBe(true);
    expect((session.getLastFrame()?.seq ?? 0)).toBeGreaterThanOrEqual(2);

    // Explicit close (e.g. Kill Switch) must stop reconnecting permanently
    await session.close();
    expect(session.isActive()).toBe(false);
  });

  it("re-arms reconnect when the first connect fails and when manual input runs during backoff", async () => {
    const probe = await startMockRfbServer(0);
    const port = probe.port;
    await probe.closeHard();

    const target = TargetConfigSchema.parse({
      id: "mac-first-connect",
      mode: "local",
      host: "127.0.0.1",
      rfbHost: "127.0.0.1",
      rfbPort: port,
      rfbTunnelOverSsh: false,
      rfbAllowInsecureAuth: true,
    });
    const session = new TargetSession(target, {
      autoReconnect: true,
      initialReconnectDelayMs: 300,
      maxReconnectDelayMs: 600,
    });
    const reconnectEvents: ReconnectEvent[] = [];
    session.on("reconnecting", (ev: ReconnectEvent) => reconnectEvents.push(ev));
    const reconnected = new Promise<void>((r) => session.once("reconnected", () => r()));

    await expect(session.ensureConnected()).rejects.toThrow();
    expect(reconnectEvents).toHaveLength(1);

    // Manual input during the backoff window clears the timer; a failure must re-arm it.
    await expect(session.pointer(1, 1, 0)).rejects.toThrow();
    expect(reconnectEvents).toHaveLength(2);

    const srv = await startMockRfbServer(port);
    activeClose = srv.closeHard;
    await Promise.race([
      reconnected,
      new Promise((_, rej) => setTimeout(() => rej(new Error("Did not reconnect")), 4000)),
    ]);
    expect(session.isActive()).toBe(true);
    await session.close();
  });

  it("skips frame encoding with no viewers and serves a fresh snapshot on demand", async () => {
    const srv = await startMockRfbServer(0, 1);
    activeClose = srv.closeHard;
    const target = TargetConfigSchema.parse({
      id: "mac-idle-viewers",
      mode: "local",
      host: "127.0.0.1",
      rfbHost: "127.0.0.1",
      rfbPort: srv.port,
      rfbTunnelOverSsh: false,
      rfbAllowInsecureAuth: true,
    });
    const session = new TargetSession(target, { autoReconnect: false });

    await session.ensureConnected();
    expect(session.getLastFrame()?.seq).toBe(1);

    const deadline = Date.now() + 3000;
    while (session.getLastFrame() !== null && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    // The incremental update arrived while nobody listened: no frame was published.
    expect(session.getLastFrame()).toBeNull();

    const fresh = await session.snapshotNow();
    expect(fresh.seq).toBe(2);
    expect(session.getLastFrame()?.seq).toBe(2);
    await session.close();
  });
});

describe("TargetSession RFB transport guard", () => {
  it("refuses direct non-loopback RFB without plaintext opt-in before resolving secrets", async () => {
    const target = TargetConfigSchema.parse({
      id: "mac-lan",
      mode: "local",
      host: "10.0.0.5",
      rfbHost: "10.0.0.5",
      rfbTunnelOverSsh: false,
      loginPasswordRef: { source: "env", varName: "T3NOKVM_TEST_UNSET_PASSWORD" },
    });
    const session = new TargetSession(target, { autoReconnect: false });
    await expect(session.ensureConnected()).rejects.toThrow(/Refusing direct non-loopback RFB/);
    await session.close();
  });

  it("refuses an SSH-tunneled RFB session when sshHostKeyStrict is false", async () => {
    const target = TargetConfigSchema.parse({
      id: "mac-loose-ssh",
      mode: "ssh",
      host: "10.0.0.5",
      rfbHost: "127.0.0.1",
      rfbTunnelOverSsh: true,
      sshHostKeyStrict: false,
    });
    const session = new TargetSession(target, { autoReconnect: false });
    await expect(session.ensureConnected()).rejects.toThrow(/sshHostKeyStrict=false/);
    await session.close();
  });
});
