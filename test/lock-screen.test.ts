import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TargetConfigSchema } from "../src/config/schema.js";
import { runAsAdmin } from "../src/macos/admin.js";
import { performBrokeredUnlock } from "../src/macos/backends.js";
import type { RfbClient } from "../src/rfb/client.js";
import { TargetExecutor } from "../src/transport/target.js";

const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function macWithPassword(overrides: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "t3nokvm-lock-"));
  dirs.push(dir);
  const path = join(dir, "mac.secret");
  writeFileSync(path, "hunter2\n", { mode: 0o600 });
  const target = TargetConfigSchema.parse({
    id: "mac",
    mode: "ssh",
    host: "127.0.0.1",
    loginPasswordRef: { source: "file", path },
    ...overrides,
  });
  return { dir, exec: new TargetExecutor(target) };
}

describe("unlocking the lock screen", () => {
  function unlock(lockStates: boolean[], restoreMachineState: string) {
    const { exec } = macWithPassword();
    const client = {
      waitUntilInputWorks: vi.fn(async () => undefined),
      typeText: vi.fn(async () => undefined),
      pressShortcut: vi.fn(async () => undefined),
      confirmInput: vi.fn(async () => undefined),
    };
    vi.spyOn(exec, "withRfb").mockImplementation((fn) => fn(client as unknown as RfbClient));
    return performBrokeredUnlock(exec, {
      wakeDisplay: false,
      backend: "rfb",
      inspectHealthFn: async () => ({ screenLocked: true, restoreMachineState }),
      isScreenLockedFn: async () => (lockStates.length > 1 ? lockStates.shift()! : lockStates[0]!),
    });
  }

  it("waits until the Mac reports it is unlocked", async () => {
    const result = await unlock([true, true, false], "0");
    expect(result.warning).toBeUndefined();
  });

  it("warns when the Mac will lock again on disconnect", async () => {
    expect((await unlock([false], "unset")).warning).toMatch(/recover --restore-state/);
  });

  it("fails instead of claiming success when the screen stays locked", async () => {
    vi.useFakeTimers();
    const outcome = expect(unlock([true], "0")).rejects.toThrow(/still locked/);
    await vi.advanceTimersByTimeAsync(10_000);
    await outcome;
  });
});

describe("answering an administrator prompt", () => {
  const icon = (path: string) =>
    `2026-12-23 22:53:49.457 I  SecurityAgent[2684:3f89] [com.apple.Authorization:SecurityAgent] Will use icon for path: ${path}`;

  function answer(readLog: () => Promise<{ stdout: string; stderr: string; exitCode: number }>) {
    const { exec } = macWithPassword();
    const typeText = vi.fn(async () => undefined);
    vi.spyOn(exec, "execShell").mockImplementation(readLog);
    vi.spyOn(exec, "withRfb").mockImplementation((fn) =>
      fn({ waitUntilInputWorks: async () => undefined, typeText, pressShortcut: async () => undefined } as unknown as RfbClient),
    );
    const outcome = performBrokeredUnlock(exec, {
      wakeDisplay: false,
      backend: "rfb",
      inspectHealthFn: async () => ({ screenLocked: false, restoreMachineState: "0" }),
      inspectFocusFn: async () => ({
        available: true,
        frontmostApp: "SecurityAgent",
        frontmostPid: 1,
        focusedRole: "secure-keyboard-input",
        isSecureTextField: true,
        ownedByProtectedAuth: true,
      }),
    });
    return { outcome, typeText };
  }

  it("names the program that opened the latest prompt", async () => {
    const log = ["Timestamp  Ty Process[PID:TID]", icon("/usr/bin/old"), icon("/Applications/My Installer.app")].join("\n");
    const { outcome } = answer(async () => ({ stdout: log, stderr: "", exitCode: 0 }));
    expect((await outcome).requestedBy).toBe("/Applications/My Installer.app");
  });

  it("still answers when the log cannot be read", async () => {
    const { outcome, typeText } = answer(async () => {
      throw new Error("timed out");
    });
    expect((await outcome).requestedBy).toBeUndefined();
    expect(typeText).toHaveBeenCalledWith("hunter2", 25);
  });
});

describe("runAsAdmin", () => {
  it("keeps the password out of the command and refuses unverified hosts", async () => {
    const { exec } = macWithPassword();
    const shell = vi.spyOn(exec, "execShell").mockResolvedValue({ stdout: "", stderr: "", exitCode: 0 });
    await runAsAdmin(exec, "pmset -a womp 1", { stdin: "input" });
    const [script, options] = shell.mock.calls[0]!;
    expect(script).not.toContain("hunter2");
    expect(options?.stdin).toBe("hunter2\ninput");
    const unverified = macWithPassword({ sshHostKeyStrict: false }).exec;
    await expect(runAsAdmin(unverified, "true")).rejects.toThrow(/sshHostKeyStrict/);
  });

  it.skipIf(process.platform === "win32").each([
    ["with passwordless sudo", "yes"],
    ["when sudo asks for the password", "no"],
  ])("gives the command only its own stdin %s", async (_name, passwordless) => {
    const { dir, exec } = macWithPassword();
    // Stands in for sudo: `-n` works only when passwordless, `-S` reads one password line.
    writeFileSync(
      join(dir, "sudo"),
      `#!/bin/sh
if [ "$1" = "-n" ]; then [ ${passwordless} = yes ] || exit 1; shift; exec "$@"; fi
shift 4; IFS= read -r p; [ "$p" = hunter2 ] || exit 1; exec "$@"
`,
    );
    chmodSync(join(dir, "sudo"), 0o755);
    vi.spyOn(exec, "execShell").mockImplementation(async (script, options) => ({
      stdout: execFileSync("/bin/sh", ["-c", script], {
        input: options?.stdin,
        encoding: "utf8",
        env: { ...process.env, PATH: `${dir}${delimiter}${process.env["PATH"]}` },
      }),
      stderr: "",
      exitCode: 0,
    }));
    expect((await runAsAdmin(exec, "cat", { stdin: "only this" })).stdout).toBe("only this");
  });
});
