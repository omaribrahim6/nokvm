import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { T3NoKVMConfigSchema, TargetConfigSchema } from "../src/config/schema.js";
import { captureScreenshot, SCK_SCREENSHOT_MAX_OUTPUT_BYTES } from "../src/macos/backends.js";
import { createNoKvmMcpServer } from "../src/mcp/server.js";
import { downscaleRgba, encodeRgbaToPng } from "../src/rfb/png.js";
import type { TargetExecutor } from "../src/transport/target.js";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function pngSize(png: Buffer): { width: number; height: number } {
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

describe("downscaleRgba", () => {
  it("area-averages a 4x2 image down to 2x1", () => {
    const src = new Uint8Array([
      // row 0: four pixels
      0, 0, 0, 255, 100, 100, 100, 255, 200, 0, 0, 255, 200, 0, 0, 255,
      // row 1
      100, 100, 100, 255, 200, 200, 200, 255, 0, 200, 0, 255, 0, 200, 0, 255,
    ]);
    expect([...downscaleRgba(src, 4, 2, 2, 1)]).toEqual([100, 100, 100, 255, 100, 100, 0, 255]);
  });

  it("rejects upscaling", () => {
    expect(() => downscaleRgba(new Uint8Array(16), 2, 2, 3, 2)).toThrow(/exceeds source/);
  });
});

describe("captureScreenshot logical downscale", () => {
  function fakeExec(): TargetExecutor {
    const rgba = Buffer.alloc(4 * 2 * 4, 255);
    return {
      target: TargetConfigSchema.parse({ id: `mac-${Math.random()}`, mode: "ssh", host: "10.0.0.7" }),
      execShell: async (script: string) => ({
        stdout: script.includes("CGDisplayPixelsWide") ? "2 1\n" : "",
        stderr: "",
        exitCode: 0,
      }),
      withRfb: async <T>(fn: (client: unknown) => Promise<T>) =>
        fn({
          captureFrame: async () => ({
            width: 4,
            height: 2,
            rgba,
            png: encodeRgbaToPng(rgba, 4, 2),
            desktopName: "Mac",
          }),
        }),
    } as unknown as TargetExecutor;
  }

  it("returns a logical-size image when asked", async () => {
    const cap = await captureScreenshot(fakeExec(), false, true);
    expect(cap).toMatchObject({
      width: 2,
      height: 1,
      imageCoordinateSpace: "logical",
      framebufferWidth: 4,
      framebufferHeight: 2,
      logicalWidth: 2,
      logicalHeight: 1,
      scaleFactor: 2,
    });
    expect(pngSize(Buffer.from(cap.pngBase64, "base64"))).toEqual({ width: 2, height: 1 });
  });

  it("raises the output cap for the ScreenCaptureKit base64 screenshot", async () => {
    const calls: { script: string; options?: { maxOutputBytes?: number } }[] = [];
    const png = encodeRgbaToPng(Buffer.alloc(4 * 2 * 4, 255), 4, 2).toString("base64");
    const exec = {
      target: TargetConfigSchema.parse({ id: `mac-${Math.random()}`, mode: "ssh", host: "10.0.0.7" }),
      execShell: async (script: string, options?: { maxOutputBytes?: number }) => {
        calls.push({ script, options });
        if (script.includes("CGDisplayPixelsWide")) return { stdout: "2 1\n", stderr: "", exitCode: 0 };
        return { stdout: JSON.stringify({ width: 4, height: 2, pngBase64: png }), stderr: "", exitCode: 0 };
      },
    } as unknown as TargetExecutor;
    const cap = await captureScreenshot(exec, true);
    expect(cap.backendUsed).toBe("screencapturekit");
    const sck = calls.find((c) => c.script.includes("screenshot --base64"));
    expect(sck?.options?.maxOutputBytes).toBe(SCK_SCREENSHOT_MAX_OUTPUT_BYTES);
    expect(SCK_SCREENSHOT_MAX_OUTPUT_BYTES).toBe(32 * 1024 * 1024);
  });

  it("keeps framebuffer pixels by default", async () => {
    const cap = await captureScreenshot(fakeExec());
    expect(cap).toMatchObject({ width: 4, height: 2, imageCoordinateSpace: "framebuffer" });
    const png = Buffer.from(cap.pngBase64, "base64");
    expect(pngSize(png)).toEqual({ width: 4, height: 2 });
    const idatLength = png.readUInt32BE(33);
    expect(inflateSync(png.subarray(41, 41 + idatLength)).length).toBe((4 * 4 + 1) * 2);
  });
});

describe("MCP input tool schemas", () => {
  async function connect() {
    const dir = mkdtempSync(join(tmpdir(), "t3nokvm-schema-"));
    dirs.push(dir);
    const config = T3NoKVMConfigSchema.parse({
      defaultTarget: "mac",
      policyMode: "observe",
      killSwitchFile: join(dir, "KILL"),
      auditLogFile: join(dir, "audit.jsonl"),
      leasesFile: join(dir, "leases.json"),
      targets: { mac: { id: "mac", mode: "ssh", host: "127.0.0.1", rfbTunnelOverSsh: false } },
    });
    const server = createNoKvmMcpServer({ config });
    const client = new Client({ name: "schema-client", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    return client;
  }

  it("exposes coordinateSpace on move and scroll and fullResolution on screenshot", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    const props = (name: string) =>
      Object.keys(
        (tools.find((t) => t.name === name)?.inputSchema.properties ?? {}) as Record<string, unknown>,
      );
    expect(props("mac_move")).toContain("coordinateSpace");
    expect(props("mac_scroll")).toContain("coordinateSpace");
    expect(props("mac_screenshot")).toContain("fullResolution");
  });

  it("rejects out-of-range scroll and oversized text before any policy or target work", async () => {
    const client = await connect();
    const scroll = await client.callTool({
      name: "mac_scroll",
      arguments: { x: 1, y: 1, deltaY: 51 },
    });
    expect(scroll.isError).toBe(true);
    expect(JSON.stringify(scroll.content)).not.toMatch(/Policy denied/);

    const type = await client.callTool({ name: "mac_type", arguments: { text: "x".repeat(4097) } });
    expect(type.isError).toBe(true);
    expect(JSON.stringify(type.content)).not.toMatch(/Policy denied/);
  });
});
