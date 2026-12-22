import { execFileSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { TargetConfigSchema } from "../src/config/schema.js";
import { getLogicalDisplaySize } from "../src/macos/backends.js";
import { pullMacClipboard, pushMacClipboard } from "../src/macos/clipboard.js";
import { inspectMacHealth, recoverMacServices } from "../src/macos/health.js";
import { detectProtectedPrompts, inspectActivePrompts, type ListedWindow } from "../src/macos/prompts.js";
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

const EXTENSIONS = "/System/Library/ExtensionKit/Extensions";
let nextNumber = 1;
const windowOf = (ownerName: string, ownerPath: string, onScreen = true, width = 499): ListedWindow => ({
  number: nextNumber++,
  onScreen,
  ownerName,
  ownerPath,
  windowTitle: "",
  pid: 42,
  layer: 0,
  bounds: { x: 951, y: 38, width, height: 835 },
});
const settings = (onScreen = true) =>
  windowOf("System Settings", "/System/Applications/System Settings.app/Contents/MacOS/System Settings", onScreen, 715);
const privacyPage = () =>
  windowOf("Privacy & Security", `${EXTENSIONS}/SecurityPrivacyExtension.appex/Contents/MacOS/SecurityPrivacyExtension`, false);
const soundPage = () => windowOf("Sound", `${EXTENSIONS}/Sound.appex/Contents/MacOS/Sound`, false);
const app = (name: string) => windowOf(name, `/Applications/${name}.app/Contents/MacOS/${name}`);

describe("Macs without the helper or Xcode Command Line Tools", () => {
  it("allows ordinary input when no protected window is open", async () => {
    const { exec } = stockMac({}, [app("TextEdit"), settings(), soundPage()]);
    expect(await detectProtectedPrompts(exec)).toMatchObject({ protectedActive: false, available: true });
  });

  it("detects password prompts, but not ones that are off screen", async () => {
    const agent = "/System/Library/Frameworks/Security.framework/SecurityAgent";
    const { exec } = stockMac({}, [windowOf("SecurityAgent", agent)]);
    const { prompts, source } = await inspectActivePrompts(exec);
    expect(source).toBe("window-list");
    expect(prompts.map((p) => p.kind)).toEqual(["security-agent"]);
    const hidden = stockMac({}, [windowOf("SecurityAgent", agent, false)]);
    expect(await detectProtectedPrompts(hidden.exec)).toMatchObject({ protectedActive: false });
  });

  it("protects System Settings only while the Privacy & Security page is showing", async () => {
    const kinds = async (windows: ListedWindow[]) =>
      (await inspectActivePrompts(stockMac({}, windows).exec)).prompts.map((p) => p.kind);
    const showing = ["system-settings-privacy"];
    expect(await kinds([settings(), privacyPage()])).toEqual(showing);
    // The window of the page that was left behind can linger.
    expect(await kinds([settings(), privacyPage(), soundPage()])).toEqual([]);
    expect(await kinds([settings(), privacyPage(), soundPage(), privacyPage()])).toEqual(showing);
    expect(await kinds([settings(false), privacyPage()])).toEqual([]);
    // Newer windows of ordinary apps do not lift the protection.
    expect(await kinds([settings(), privacyPage(), app("TextEdit")])).toEqual(showing);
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

describe("recovering the clipboard service", () => {
  it.each([
    ["leaves a responsive one alone", "PBOARD_ALREADY_OK", { recovered: 0, warnings: 0 }],
    ["reports a restart", "PBOARD_VERIFIED_OK", { recovered: 1, warnings: 0 }],
    ["warns when a restart did not help", "PBOARD_STILL_DEGRADED", { recovered: 0, warnings: 1 }],
  ])("%s", async (_name, stdout, expected) => {
    const { exec, scripts } = stockMac({ stdout });
    const result = await recoverMacServices(exec);
    expect(result.recovered).toHaveLength(expected.recovered);
    expect(result.warnings).toHaveLength(expected.warnings);
    expect(scripts[0]).toMatch(/^if .*pbpaste.*then echo PBOARD_ALREADY_OK; else killall -9 pboard/s);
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
