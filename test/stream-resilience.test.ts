import { randomBytes } from "node:crypto";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { once } from "node:events";
import { get } from "node:http";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { T3NoKVMConfigSchema, TargetConfigSchema } from "../src/config/schema.js";
import { getAuditLogPath, saveConfig } from "../src/config/store.js";
import { performDrag } from "../src/macos/backends.js";
import { RfbClient } from "../src/rfb/client.js";
import { charToKeysym } from "../src/rfb/keysyms.js";
import { addDirtyRect, TargetSession, type StreamPatchPayload } from "../src/runtime/target-session.js";
import { openRfbConnection, TargetExecutor } from "../src/transport/target.js";
import { startWebUiServer } from "../src/ui/server.js";
import {
  makePatternRgba,
  rfbUpdateMsg,
  startScriptedRfbServer,
} from "./helpers/scripted-rfb-server.js";

const cleanups: Array<() => Promise<void> | void> = [];

function pretendMacosVersion(version: string): void {
  const execShell = vi
    .spyOn(TargetExecutor.prototype, "execShell")
    .mockResolvedValue({ stdout: `${version}\n`, stderr: "", exitCode: 0 });
  cleanups.push(() => execShell.mockRestore());
}
const prevConfigDir = process.env["T3NOKVM_CONFIG_DIR"];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  if (prevConfigDir === undefined) delete process.env["T3NOKVM_CONFIG_DIR"];
  else process.env["T3NOKVM_CONFIG_DIR"] = prevConfigDir;
});

function noiseRgba(width: number, height: number): Buffer {
  const buf = randomBytes(width * height * 4);
  for (let i = 3; i < buf.length; i += 4) buf[i] = 255;
  return buf;
}

async function startUiFor(rfbPort: number) {
  const dir = mkdtempSync(join(tmpdir(), "t3nokvm-stream-"));
  process.env["T3NOKVM_CONFIG_DIR"] = dir;
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  saveConfig(
    T3NoKVMConfigSchema.parse({
      defaultTarget: "mock",
      targets: {
        mock: {
          id: "mock",
          mode: "local",
          host: "127.0.0.1",
          rfbHost: "127.0.0.1",
          rfbPort,
          rfbTunnelOverSsh: false,
          rfbAllowInsecureAuth: true,
        },
      },
    }),
  );
  const ui = await startWebUiServer({ port: 0 });
  cleanups.push(() => ui.close());
  return ui;
}

interface SseEvent {
  event: string;
  data: string;
}

function openSse(ui: { url: string; ownerToken: string }) {
  const abort = new AbortController();
  cleanups.push(() => abort.abort());
  const events = (async function* (): AsyncGenerator<SseEvent> {
    const res = await fetch(ui.url + "/api/stream", {
      headers: { Authorization: `Bearer ${ui.ownerToken}` },
      signal: abort.signal,
    });
    expect(res.status).toBe(200);
    const decoder = new TextDecoder();
    let parts: string[] = [];
    for await (const chunk of res.body!) {
      parts.push(decoder.decode(chunk, { stream: true }));
      if (!parts.at(-1)!.includes("\n\n")) continue;
      const blocks = parts.join("").split("\n\n");
      parts = [blocks.pop()!];
      for (const block of blocks) {
        const event = /^event: (.*)$/m.exec(block)?.[1];
        const data = /^data: (.*)$/m.exec(block)?.[1];
        if (event && data !== undefined) yield { event, data };
      }
    }
  })();
  return { events, abort };
}

describe("Web KVM stream with realistic frame sizes", () => {
  it("delivers multi-megabyte frames and keeps the viewer subscribed for later patches", async () => {
    const [w, h] = [1000, 700];
    const rfb = await startScriptedRfbServer(
      w,
      h,
      rfbUpdateMsg([{ kind: "raw", x: 0, y: 0, w, h, pixels: noiseRgba(w, h) }]),
    );
    cleanups.push(() => rfb.close());
    const ui = await startUiFor(rfb.port);
    const { events } = openSse(ui);

    const first = (await events.next()).value as SseEvent;
    expect(first.event).toBe("frame");
    expect(first.data.length).toBeGreaterThan(2_000_000);

    rfb.pushIncremental(
      rfbUpdateMsg([{ kind: "raw", x: 5, y: 6, w: 40, h: 30, pixels: makePatternRgba(40, 30, 2) }]),
    );
    const second = (await events.next()).value as SseEvent;
    expect(second?.event).toBe("patch");
    expect(JSON.parse(second.data)).toMatchObject({ x: 5, y: 6, width: 40, height: 30 });
  });
});

describe("Web KVM viewer that stops reading", () => {
  it("skips frames while the viewer is backlogged, then resyncs it with the newest screen", async () => {
    const [w, h] = [1000, 700];
    const full = (pixels: Buffer) =>
      rfbUpdateMsg([{ kind: "raw", x: 0, y: 0, w, h, pixels }]);
    const rfb = await startScriptedRfbServer(w, h, full(noiseRgba(w, h)));
    cleanups.push(() => rfb.close());
    const ui = await startUiFor(rfb.port);

    const res = await new Promise<import("node:http").IncomingMessage>((resolve) => {
      const req = get(
        ui.url + "/api/stream",
        { headers: { Authorization: `Bearer ${ui.ownerToken}` } },
        resolve,
      );
      cleanups.push(() => void req.destroy());
    });
    res.pause();

    const updates = 12;
    for (let i = 0; i < updates; i++) {
      rfb.pushIncremental(full(noiseRgba(w, h)));
      await new Promise((r) => setTimeout(r, 120));
    }
    const newest = await (
      await fetch(ui.url + "/api/frame", { headers: { Authorization: `Bearer ${ui.ownerToken}` } })
    ).json() as { pngBase64: string };

    const seen: string[] = [];
    let text = "";
    res.setEncoding("utf8");
    await new Promise<void>((resolve, reject) => {
      res.on("error", reject);
      res.on("close", () => reject(new Error("viewer was disconnected")));
      res.on("data", (chunk: string) => {
        text += chunk;
        let end: number;
        while ((end = text.indexOf("\n\n")) >= 0) {
          const data = /^data: (.*)$/m.exec(text.slice(0, end))?.[1];
          text = text.slice(end + 2);
          if (!data) continue;
          seen.push((JSON.parse(data) as { pngBase64: string }).pngBase64);
          if (seen.at(-1) === newest.pngBase64) resolve();
        }
      });
      res.resume();
    });
    expect(seen.length).toBeLessThan(updates);
  });
});

describe("Updates that barely change the screen", () => {
  it("reports only changed pixels, and nothing when the server resends an identical region", async () => {
    const [w, h] = [40, 30];
    const base = makePatternRgba(w, h);
    const edited = Buffer.from(base);
    for (const [x, y] of [[7, 5], [12, 9]] as const) edited[(y * w + x) * 4]! ^= 0xff;
    const full = (pixels: Buffer) =>
      rfbUpdateMsg([{ kind: "raw", x: 0, y: 0, w, h, pixels }]);
    const rfb = await startScriptedRfbServer(w, h, full(base));
    cleanups.push(() => rfb.close());
    const client = new RfbClient();
    cleanups.push(() => client.close());
    await client.connect({ host: "127.0.0.1", port: rfb.port, allowInsecureAuth: true });
    await client.requestUpdate(false);
    await client.readNextUpdate();

    rfb.pushIncremental(full(base));
    await client.requestUpdate(true);
    expect(await client.readNextUpdate()).toMatchObject({ updated: false, dirtyRects: [] });

    rfb.pushIncremental(full(edited));
    await client.requestUpdate(true);
    const update = await client.readNextUpdate();
    expect(update.dirtyRects).toEqual([{ x: 7, y: 5, width: 6, height: 5 }]);
    expect(client.snapshot().rgba.equals(edited)).toBe(true);
  });

  it("sends changes in opposite corners as two small patches instead of the whole screen", async () => {
    const [w, h] = [200, 200];
    const rfb = await startScriptedRfbServer(
      w,
      h,
      rfbUpdateMsg([{ kind: "raw", x: 0, y: 0, w, h, pixels: Buffer.alloc(w * h * 4) }]),
    );
    cleanups.push(() => rfb.close());
    const target = TargetConfigSchema.parse({
      id: "corners",
      host: "127.0.0.1",
      rfbPort: rfb.port,
      rfbTunnelOverSsh: false,
      rfbAllowInsecureAuth: true,
    });
    const session = new TargetSession(target);
    cleanups.push(() => session.close());
    let frames = 0;
    const patches: StreamPatchPayload[] = [];
    session.on("frame", () => frames++);
    session.on("patch", (p: StreamPatchPayload) => patches.push(p));
    await session.ensureConnected();
    const pixels = Buffer.alloc(10 * 10 * 4, 200);
    rfb.pushIncremental(rfbUpdateMsg([{ kind: "raw", x: 0, y: 0, w: 10, h: 10, pixels }]));
    rfb.pushIncremental(rfbUpdateMsg([{ kind: "raw", x: 190, y: 190, w: 10, h: 10, pixels }]));
    await expect.poll(() => patches.length).toBe(2);
    expect(patches.map(({ x, y, width, height }) => [x, y, width, height])).toEqual([
      [0, 0, 10, 10],
      [190, 190, 10, 10],
    ]);
    expect(patches[1]!.seq).toBeGreaterThan(patches[0]!.seq);
    expect(frames).toBe(1);
  });

  it("merges neighbouring regions and collapses a long list into one", () => {
    const at = (x: number, y: number) => ({ x, y, width: 10, height: 10 });
    expect([at(0, 0), at(10, 0), at(20, 0)].reduce(addDirtyRect, [])).toEqual([
      { x: 0, y: 0, width: 30, height: 10 },
    ]);
    const scattered = Array.from({ length: 17 }, (_, i) => at(i * 100, i * 100));
    expect(scattered.slice(0, 16).reduce(addDirtyRect, [])).toHaveLength(16);
    expect(scattered.reduce(addDirtyRect, [])).toEqual([{ x: 0, y: 0, width: 1610, height: 1610 }]);
  });
});

describe("Idle desktops", () => {
  const targetFor = (port: number) =>
    TargetConfigSchema.parse({
      id: "idle",
      mode: "local",
      host: "127.0.0.1",
      rfbHost: "127.0.0.1",
      rfbPort: port,
      rfbTunnelOverSsh: false,
      rfbAllowInsecureAuth: true,
    });

  it("keeps the same connection across many silent idle periods", async () => {
    const rfb = await startScriptedRfbServer(
      8,
      8,
      rfbUpdateMsg([{ kind: "raw", x: 0, y: 0, w: 8, h: 8, pixels: makePatternRgba(8, 8) }]),
    );
    cleanups.push(() => rfb.close());
    const session = new TargetSession(targetFor(rfb.port), { idleProbeMs: 20 });
    cleanups.push(() => session.close());
    const drops: string[] = [];
    session.on("disconnected", (reason: string) => drops.push(reason));
    await session.ensureConnected();
    await new Promise((r) => setTimeout(r, 300));
    expect(drops).toEqual([]);
    expect(session.isActive()).toBe(true);
    expect(rfb.connectionCount()).toBe(1);
  });

  it("still fails when the server no longer answers the liveness probe", async () => {
    const rfb = await startScriptedRfbServer(8, 8, Buffer.alloc(0));
    cleanups.push(() => rfb.close());
    const client = new RfbClient();
    cleanups.push(() => client.close());
    await client.connect({ host: "127.0.0.1", port: rfb.port, allowInsecureAuth: true });
    rfb.goSilent();
    await expect(
      client.waitForUpdate({ idleProbeMs: 20, probeTimeoutMs: 40 }),
    ).rejects.toThrow(/timeout/i);
  });
});

describe("Web KVM input and status API", () => {
  const post = (ui: { url: string; ownerToken: string }, path: string, body: unknown) =>
    fetch(ui.url + path, {
      method: "POST",
      headers: { Authorization: `Bearer ${ui.ownerToken}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const startSmall = async () => {
    pretendMacosVersion("15.7.4");
    const rfb = await startScriptedRfbServer(
      8,
      8,
      rfbUpdateMsg([{ kind: "raw", x: 0, y: 0, w: 8, h: 8, pixels: makePatternRgba(8, 8) }]),
    );
    cleanups.push(() => rfb.close());
    return { rfb, ui: await startUiFor(rfb.port) };
  };

  it("applies a batch of events in order and rejects malformed ones without touching the Mac", async () => {
    const { rfb, ui } = await startSmall();
    const ok = await post(ui, "/api/input", {
      events: [
        { type: "key", key: "Shift", down: true },
        { type: "pointer", x: 3, y: 4, mask: 1 },
        { type: "release" },
      ],
    });
    expect(ok.status).toBe(200);
    const expected = [
      { keysym: 0xffe1, down: true },
      { x: 3, y: 4, mask: 1 },
      { x: 3, y: 4, mask: 0 },
      { keysym: 0xffe1, down: false },
    ];
    await expect.poll(() => rfb.inputs).toEqual(expected);

    for (const events of [undefined, [{ type: "pointer", x: "left", y: 4, mask: 1 }], [{ type: "scroll", x: 1, y: 1, deltaY: 51 }]]) {
      expect((await post(ui, "/api/input", { events })).status).toBe(400);
    }
    expect(rfb.inputs).toEqual(expected);
  });

  it("scrolls the full requested distance", async () => {
    const { rfb, ui } = await startSmall();
    await post(ui, "/api/input", { events: [{ type: "scroll", x: 1, y: 1, deltaY: 30 }] });
    await expect
      .poll(() => rfb.inputs.filter((e) => "mask" in e && e.mask === 16).length)
      .toBe(30);
  });

  it("returns the newest audit entries from a log larger than the tail window", async () => {
    const { ui } = await startSmall();
    const line = (i: number) => JSON.stringify({ action: `a${i}`, reason: "é".repeat(200) }) + "\n";
    appendFileSync(getAuditLogPath(), Array.from({ length: 500 }, (_, i) => line(i)).join(""));
    const res = await fetch(ui.url + "/api/status", {
      headers: { Authorization: `Bearer ${ui.ownerToken}` },
    });
    const { audit } = (await res.json()) as { audit: Array<{ action: string }> };
    expect(audit).toHaveLength(25);
    expect(audit[0]!.action).toBe("a499");
    expect(audit[24]!.action).toBe("a475");
  });

  it("explains that the port is taken instead of crashing", async () => {
    const { ui } = await startSmall();
    await expect(startWebUiServer({ port: Number(new URL(ui.url).port) })).rejects.toThrow(
      /already in use.*--port/,
    );
  });
});

describe("One-shot input", () => {
  async function startInputServer(macosVersion = "15.7.4") {
    pretendMacosVersion(macosVersion);
    const pixels = makePatternRgba(16, 16);
    const server = await startScriptedRfbServer(
      16,
      16,
      rfbUpdateMsg([{ kind: "raw", x: 0, y: 0, w: 16, h: 16, pixels }]),
    );
    cleanups.push(server.close);
    const executor = new TargetExecutor(
      TargetConfigSchema.parse({
        id: "mock",
        mode: "local",
        host: "127.0.0.1",
        rfbHost: "127.0.0.1",
        rfbPort: server.port,
        rfbAllowInsecureAuth: true,
      }),
    );
    return { server, executor };
  }

  it("does not hang up until the Mac has read the last event", async () => {
    const { server, executor } = await startInputServer();
    await executor.withRfb((client) => client.move(7, 9));
    expect(server.inputs).toEqual([{ x: 7, y: 9, mask: 0 }]);
  });

  it("holds input back while macOS 26 would ignore it", async () => {
    const { server, executor } = await startInputServer("26.7.3");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    cleanups.push(() => void vi.useRealTimers());
    const network = () => new Promise((r) => setImmediate(r));
    let connected = false;
    const typing = executor.withRfb(async (client) => {
      connected = true;
      await client.move(7, 9);
    });
    while (!connected) await network();
    await vi.advanceTimersByTimeAsync(2000);
    for (let i = 0; i < 20; i++) await network();
    expect(server.inputs).toEqual([]);
    await vi.advanceTimersByTimeAsync(1000);
    await typing;
    expect(server.inputs).toEqual([{ x: 7, y: 9, mask: 0 }]);
  });

  it("reports input the Mac never confirmed instead of claiming success", async () => {
    const { server } = await startInputServer();
    const client = new RfbClient();
    cleanups.push(() => client.close());
    await client.connect({ host: "127.0.0.1", port: server.port, allowInsecureAuth: true });
    server.goSilent();
    await client.move(7, 9);
    await expect(client.confirmInput(100)).rejects.toThrow(/did not confirm/);
  });

  it("drags by holding the button along the whole path and releasing at the end", async () => {
    const { server, executor } = await startInputServer();
    const drag = { fromX: 2, fromY: 3, toX: 12, toY: 8, durationMs: 60 };
    await performDrag(executor, { ...drag, coordinateSpace: "framebuffer" });
    const events = server.inputs as Array<{ x: number; y: number; mask: number }>;
    expect(events.slice(0, 2)).toEqual([
      { x: 2, y: 3, mask: 0 },
      { x: 2, y: 3, mask: 1 },
    ]);
    expect(events.slice(1, -1).every((e) => e.mask === 1)).toBe(true);
    expect(events.length).toBeGreaterThan(5);
    expect(events.at(-2)).toEqual({ x: 12, y: 8, mask: 1 });
    expect(events.at(-1)).toEqual({ x: 12, y: 8, mask: 0 });
    await expect(performDrag(executor, { ...drag, durationMs: 60_000 })).rejects.toThrow(/durationMs/);
  });

  it("types emoji as the two UTF-16 halves macOS accepts", async () => {
    const { server, executor } = await startInputServer();
    await executor.withRfb((client) => client.typeText("👍"));
    expect(server.inputs).toEqual([
      { keysym: charToKeysym("\ud83d"), down: true },
      { keysym: charToKeysym("\ud83d"), down: false },
      { keysym: charToKeysym("\udc4d"), down: true },
      { keysym: charToKeysym("\udc4d"), down: false },
    ]);
  });
});

describe("Connecting while the Mac's clipboard service is frozen", () => {
  async function connectToSilentServer(pbpasteExitCode: number) {
    const server = createServer();
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const accepted = once(server, "connection") as Promise<[Socket]>;
    const probe = vi
      .spyOn(TargetExecutor.prototype, "execShell")
      .mockResolvedValue({ stdout: "", stderr: "", exitCode: pbpasteExitCode });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    cleanups.push(() => {
      vi.useRealTimers();
      probe.mockRestore();
      server.close();
    });
    const connecting = openRfbConnection(
      TargetConfigSchema.parse({
        id: "mac",
        mode: "local",
        host: "127.0.0.1",
        rfbHost: "127.0.0.1",
        rfbPort: (server.address() as AddressInfo).port,
      }),
    );
    const failure = connecting.then(
      () => "connected",
      (err: Error) => err.message,
    );
    const [socket] = await accepted;
    cleanups.push(() => void socket.destroy());
    await vi.advanceTimersByTimeAsync(4500);
    return { failure, socket };
  }

  it("says how to fix it within seconds instead of hanging", async () => {
    const { failure } = await connectToSilentServer(124);
    expect(await failure).toMatch(/pboard.*frozen.*t3nokvm recover --target mac/);
  });

  it("keeps waiting for a slow Mac whose clipboard works", async () => {
    const { failure, socket } = await connectToSilentServer(0);
    expect(await Promise.race([failure, Promise.resolve("still waiting")])).toBe("still waiting");
    socket.destroy();
    expect(await failure).toMatch(/closed/);
  });
});

describe("RFB Zlib rectangles", () => {
  it("accepts a full-screen Zlib rectangle whose compressed size exceeds 1 MiB", async () => {
    const [w, h] = [1000, 700];
    const pixels = noiseRgba(w, h);
    const rfb = await startScriptedRfbServer(
      w,
      h,
      rfbUpdateMsg([{ kind: "zlib", x: 0, y: 0, w, h, pixels }]),
    );
    cleanups.push(() => rfb.close());
    const client = new RfbClient();
    cleanups.push(() => client.close());
    await client.connect({ host: "127.0.0.1", port: rfb.port, allowInsecureAuth: true });
    const frame = await client.captureRawFrame();
    expect(frame.rgba.equals(pixels)).toBe(true);
  });
});
