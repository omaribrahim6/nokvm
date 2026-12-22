import { createServer, type AddressInfo, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TargetConfigSchema } from "../src/config/schema.js";
import { captureScreenshot, performMove } from "../src/macos/backends.js";
import { inspectPromptPositions } from "../src/macos/prompts.js";
import { RfbClient } from "../src/rfb/client.js";
import { parseDisplayInfo, subtractRect, toFramebufferPoint, type Rect } from "../src/rfb/displays.js";
import { TargetExecutor } from "../src/transport/target.js";
import { rfbUpdateMsg } from "./helpers/scripted-rfb-server.js";

/**
 * Sent by macOS 15.7.4 on 2026-12-22 for a Retina MacBook (1470x956 points) with a normal 1920x1080
 * monitor on its right, 300 points higher.
 */
const RETINA_WITH_MONITOR = Buffer.from(
  "00050d3e04e812fc08a4ffffffff000000040002" +
    "40000000000000003ff0000000000000000000010000000003bc05be012c000008a40b7c000000012020000100ff00ff00ff100800000000" +
    "3ff00000000000003ff00000000000000000000cfed405be030c0d3e00000b7c043812fc000000002020000100ff00ff00ff100800000000",
  "hex",
);

describe("Apple display info", () => {
  it("reads each screen's position and scale", () => {
    expect(parseDisplayInfo(RETINA_WITH_MONITOR)).toEqual({
      width: 4860,
      height: 2212,
      displays: [
        {
          logical: { x: 0, y: 300, width: 1470, height: 956 },
          framebuffer: { x: 0, y: 300, width: 2940, height: 1912 },
        },
        {
          logical: { x: 1470, y: 0, width: 1920, height: 1080 },
          framebuffer: { x: 2940, y: 0, width: 1920, height: 1080 },
        },
      ],
    });
  });

  it("maps points with the scale of the screen they are on", () => {
    const { displays } = parseDisplayInfo(RETINA_WITH_MONITOR);
    expect(toFramebufferPoint(displays, 200, 400)).toEqual({ x: 400, y: 500 });
    expect(toFramebufferPoint(displays, 1570, 50)).toEqual({ x: 3040, y: 50 });
    // Above the MacBook there is no screen, so the pointer stops at its top edge.
    expect(toFramebufferPoint(displays, 200, 290)).toEqual({ x: 400, y: 300 });
    expect(toFramebufferPoint(displays, 9999, 9999)).toEqual({ x: 4859, y: 1079 });
  });

  it("ignores a layout it does not understand but keeps the size", () => {
    const other = RETINA_WITH_MONITOR.subarray(0, -8);
    expect(parseDisplayInfo(other)).toEqual({ width: 4860, height: 2212, displays: [] });
  });
});

interface Screen {
  logical: Rect;
  framebuffer: Rect;
  shade: number;
}

/** 4x2 points at 2x, with nothing above it. */
const LAPTOP: Screen = {
  logical: { x: 0, y: 0, width: 4, height: 2 },
  framebuffer: { x: 0, y: 1, width: 8, height: 4 },
  shade: 40,
};
/** 3x2 points at 1x, one point higher than the laptop. */
const MONITOR: Screen = {
  logical: { x: 4, y: -1, width: 3, height: 2 },
  framebuffer: { x: 8, y: 0, width: 3, height: 2 },
  shade: 200,
};

function displayInfo(width: number, height: number, screens: Screen[]): Buffer {
  const body = Buffer.alloc(20 + screens.length * 56);
  body.writeUInt16BE(width, 6);
  body.writeUInt16BE(height, 8);
  body.writeUInt16BE(screens.length, 18);
  screens.forEach(({ logical: l, framebuffer: f }, i) => {
    const edges = [l, f].flatMap((r) => [r.y, r.x, r.y + r.height, r.x + r.width]);
    edges.forEach((edge, n) => body.writeInt16BE(edge, 20 + i * 56 + 20 + n * 2));
  });
  const head = Buffer.alloc(18);
  head.writeUInt16BE(1, 2);
  head.writeUInt16BE(width, 8);
  head.writeUInt16BE(height, 10);
  head.writeInt32BE(1105, 12);
  head.writeUInt16BE(body.length, 16);
  return Buffer.concat([head, body]);
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

/**
 * Behaves like screensharingd: a separate update per screen, a strip of the neighbouring screen
 * before the monitor's own picture, and no answer where there is no screen.
 */
async function startMac() {
  let screens = [{ ...LAPTOP, framebuffer: { ...LAPTOP.framebuffer, y: 0 } }];
  let size = { width: 8, height: 4 };
  const pointers: Array<{ x: number; y: number }> = [];
  let socket: Socket | undefined;
  const answer = (s: Socket, area: Rect) => {
    if (area.x === MONITOR.framebuffer.x && area.width > 1) answer(s, { x: 0, y: 1, width: 8, height: 1 });
    for (const { framebuffer: f, shade } of screens) {
      const x = Math.max(f.x, area.x);
      const y = Math.max(f.y, area.y);
      const w = Math.min(f.x + f.width, area.x + area.width) - x;
      const h = Math.min(f.y + f.height, area.y + area.height) - y;
      if (w > 0 && h > 0) {
        s.write(rfbUpdateMsg([{ kind: "raw", x, y, w, h, pixels: Buffer.alloc(w * h * 4, shade) }]));
      }
    }
  };
  const server = createServer((s) => {
    socket = s;
    s.on("error", () => undefined);
    s.write("RFB 003.889\n");
    const steps = [12, 1, 1];
    let buf = Buffer.alloc(0);
    s.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length > 0) {
        if (steps.length > 0) {
          if (buf.length < steps[0]!) return;
          buf = buf.subarray(steps.shift());
          if (steps.length === 2) s.write(Buffer.from([1, 1]));
          else if (steps.length === 1) s.write(Buffer.alloc(4));
          else {
            const init = Buffer.alloc(24);
            init.writeUInt16BE(size.width, 0);
            init.writeUInt16BE(size.height, 2);
            s.write(init);
          }
          continue;
        }
        const type = buf[0]!;
        const length = { 0: 20, 2: 4 + (buf.length >= 4 ? buf.readUInt16BE(2) * 4 : 0), 3: 10, 5: 6 }[type]!;
        if (buf.length < length) return;
        const msg = buf.subarray(0, length);
        buf = buf.subarray(length);
        if (type === 2) s.write(displayInfo(size.width, size.height, screens));
        if (type === 5) pointers.push({ x: msg.readUInt16BE(2), y: msg.readUInt16BE(4) });
        if (type === 3 && msg[1] === 0) {
          answer(s, {
            x: msg.readUInt16BE(2),
            y: msg.readUInt16BE(4),
            width: msg.readUInt16BE(6),
            height: msg.readUInt16BE(8),
          });
        }
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const client = new RfbClient();
  cleanups.push(() => {
    client.close();
    server.close();
  });
  const connect = async () => {
    const { port } = server.address() as AddressInfo;
    await client.connect({ host: "127.0.0.1", port, allowInsecureAuth: true });
    const exec = new TargetExecutor(TargetConfigSchema.parse({ id: "mac", mode: "ssh", host: "127.0.0.1" }));
    vi.spyOn(exec, "withRfb").mockImplementation((fn) => fn(client));
    vi.spyOn(exec, "execShell").mockRejectedValue(new Error("no SSH command is needed"));
    return exec;
  };
  const plugInMonitor = () => {
    screens = [LAPTOP, MONITOR];
    size = { width: 11, height: 5 };
    socket?.write(displayInfo(size.width, size.height, screens));
  };
  return { client, connect, plugInMonitor, pointers };
}

describe("subtractRect", () => {
  it("leaves only what is still missing", () => {
    const area = { x: 2, y: 2, width: 4, height: 4 };
    expect(subtractRect(area, { x: 0, y: 0, width: 9, height: 9 })).toEqual([]);
    expect(subtractRect(area, { x: 6, y: 2, width: 4, height: 4 })).toEqual([area]);
    const ring = subtractRect(area, { x: 3, y: 3, width: 2, height: 2 });
    expect(ring.reduce((sum, r) => sum + r.width * r.height, 0)).toBe(12);
    expect(ring.reduce((rest, r) => rest.flatMap((a) => subtractRect(a, r)), [area])).toEqual([
      { x: 3, y: 3, width: 2, height: 2 },
    ]);
  });
});

describe("A Mac with a second monitor", () => {
  it("captures every screen at its logical size and position", async () => {
    const mac = await startMac();
    mac.plugInMonitor();
    const exec = await mac.connect();
    const { rgba } = await mac.client.captureRawFrame(2000);
    const shadeAt = (x: number, y: number) => rgba[(y * 11 + x) * 4];
    expect([shadeAt(0, 1), shadeAt(10, 1), shadeAt(0, 0)]).toEqual([40, 200, 0]);
    expect(await captureScreenshot(exec, false, true)).toMatchObject({
      width: 7,
      height: 3,
      imageCoordinateSpace: "logical",
      framebufferWidth: 11,
      framebufferHeight: 5,
      displays: [
        { x: 0, y: 1, width: 4, height: 2, scaleFactor: 2 },
        { x: 4, y: 0, width: 3, height: 2, scaleFactor: 1 },
      ],
    });
  });

  it("lands on the right pixel and confirms input when no screen covers the corner", async () => {
    const mac = await startMac();
    mac.plugInMonitor();
    const exec = await mac.connect();
    await performMove(exec, { x: 2, y: 2 });
    await performMove(exec, { x: 5, y: 1 });
    await mac.client.confirmInput(1000);
    expect(mac.pointers).toEqual([
      { x: 4, y: 3 },
      { x: 9, y: 1 },
    ]);
  });

  it("follows a monitor plugged in during a session", async () => {
    const mac = await startMac();
    const exec = await mac.connect();
    await mac.client.captureRawFrame(2000);
    mac.plugInMonitor();
    await vi.waitFor(async () => expect(await mac.client.currentDisplays()).toHaveLength(2));
    await performMove(exec, { x: 5, y: 1 });
    await mac.client.confirmInput(1000);
    expect(mac.pointers).toEqual([{ x: 9, y: 1 }]);
    expect(await mac.client.captureRawFrame(2000)).toMatchObject({ width: 11, height: 5 });
  });

  it("reports prompt positions as screenshot pixels, and converts back for the helper", async () => {
    const exec = new TargetExecutor(TargetConfigSchema.parse({ id: "mac", mode: "ssh", host: "127.0.0.1" }));
    const button = { title: "Cancel", x: 20, y: 30, width: 80, height: 20 };
    const prompt = { kind: "security-agent", bounds: { x: 0, y: 10, width: 300, height: 200 }, buttons: [button] };
    const run = vi.spyOn(exec, "execShell").mockImplementation(async (script) => ({
      stdout: script.includes("NSScreen") && !script.includes("CGWindowList")
        ? "-1920 -300\n"
        : JSON.stringify({ hasProtectedPrompt: true, prompts: [prompt] }),
      stderr: "",
      exitCode: 0,
    }));
    const { prompts } = await inspectPromptPositions(exec);
    expect(prompts[0]).toMatchObject({ bounds: { x: 1920, y: 310 }, buttons: [{ x: 1940, y: 330 }] });
    await performMove(exec, { ...prompts[0]!.buttons[0]!, backend: "cgevent" });
    expect(run.mock.lastCall![0]).toContain("--x 20 --y 30");
  });
});
