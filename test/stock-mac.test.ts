import { execFileSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { TargetConfigSchema } from "../src/config/schema.js";
import { getLogicalDisplaySize } from "../src/macos/backends.js";
import { pullMacClipboard, pushMacClipboard } from "../src/macos/clipboard.js";
import { inspectMacHealth, recoverMacServices } from "../src/macos/health.js";
import { detectProtectedPrompts, inspectActivePrompts } from "../src/macos/prompts.js";
import type { ExecResult } from "../src/transport/ssh.js";
import { TargetExecutor, withDeadline } from "../src/transport/target.js";

/** A Mac without the t3nokvm-macos helper, answering `osascript` with `windows`. */
function stockMac(result: Partial<ExecResult> = {}, windows: unknown[] = []) {
  const exec = new TargetExecutor(
    TargetConfigSchema.parse({ id: `stock-${Math.random()}`, mode: "ssh", host: "127.0.0.1" }),
  );
  const scripts: string[] = [];
  vi.spyOn(exec, "execShell").mockImplementation(async (script) => {
    scripts.push(script);
    const stdout = script.includes("CGWindowListCopyWindowInfo") ? JSON.stringify(windows) : "";
    return { stdout, stderr: "", exitCode: 0, ...result };
  });
  return { exec, scripts };
}

const windowOf = (ownerName: string, windowTitle: string | null) => ({
  ownerName,
  windowTitle,
  pid: 42,
  layer: 0,
  bounds: { x: 1, y: 2, width: 260, height: 308 },
});

describe("Macs without the helper or Xcode Command Line Tools", () => {
  it("allows ordinary input when no protected window is open", async () => {
    const { exec } = stockMac({}, [windowOf("TextEdit", null), windowOf("System Settings", "Wi-Fi")]);
    expect(await detectProtectedPrompts(exec)).toMatchObject({ protectedActive: false, available: true });
  });

  it("detects password prompts, and System Settings when macOS hides its title", async () => {
    const { exec } = stockMac({}, [windowOf("SecurityAgent", null), windowOf("System Settings", null)]);
    const { prompts, source } = await inspectActivePrompts(exec);
    expect(source).toBe("window-list");
    expect(prompts.map((p) => p.kind)).toEqual(["security-agent", "system-settings-privacy"]);
  });

  it("never runs the python3 or swift stubs, which open an install dialog on the Mac", async () => {
    const { exec, scripts } = stockMac();
    await inspectActivePrompts(exec);
    await getLogicalDisplaySize(exec);
    await inspectMacHealth(exec);
    await recoverMacServices(exec);
    await pullMacClipboard(exec);
    await pushMacClipboard(exec, "x");
    expect(scripts.length).toBeGreaterThanOrEqual(6);
    for (const script of scripts) expect(script).not.toMatch(/python|swift/);
  });

  it("moves clipboard text as UTF-8 and explains a hung pasteboard", async () => {
    const { exec, scripts } = stockMac();
    await pushMacClipboard(exec, "مرحبا 👍");
    await pullMacClipboard(exec);
    for (const script of scripts) expect(script).toContain("LC_CTYPE=UTF-8");
    await expect(pullMacClipboard(stockMac({ exitCode: 124 }).exec)).rejects.toThrow(/may be hung/);
  });
});

describe.skipIf(process.platform === "win32")("withDeadline", () => {
  const run = (seconds: number, command: string, input = "") => {
    try {
      const stdout = execFileSync("/bin/sh", ["-c", withDeadline(seconds, command)], { input, encoding: "utf8" });
      return { stdout, status: 0 };
    } catch (err) {
      return { stdout: "", status: (err as { status: number }).status };
    }
  };

  it("passes stdin, stdout and the exit code through", () => {
    expect(run(5, "cat; echo ' done'", "it's")).toEqual({ stdout: "it's done\n", status: 0 });
    expect(run(5, "exit 3").status).toBe(3);
  });

  it("kills the whole pipeline at the deadline", () => {
    const start = Date.now();
    expect(run(1, "sleep 20 | cat").status).toBe(124);
    expect(Date.now() - start).toBeLessThan(5000);
  });
});
