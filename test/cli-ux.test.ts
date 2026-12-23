import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { T3NoKVMConfigSchema, TargetConfigSchema } from "../src/config/schema.js";
import { getConfigPath, loadConfig, policyModeFor, saveConfig } from "../src/config/store.js";
import { formatDoctorChecklist, type DoctorInput } from "../src/doctor.js";
import { unlockPrebootFileVaultOverSsh } from "../src/macos/filevault.js";
import type { FocusInspectionResult, PromptInspectionResult } from "../src/macos/prompts.js";
import { defaultLocalUsername, TargetExecutor } from "../src/transport/target.js";

const ENV_KEYS = [
  "T3NOKVM_CONFIG_DIR",
  "T3NOKVM_STATE_DIR",
  "T3NOKVM_OWNER_KEY_FILE",
  "T3NOKVM_OWNER_AUTH_TOKEN_FILE",
] as const;
const savedEnv: Record<string, string | undefined> = {};
const dirs: string[] = [];
let dir = "";

beforeEach(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  dir = mkdtempSync(join(tmpdir(), "t3nokvm-cli-ux-"));
  dirs.push(dir);
  process.env["T3NOKVM_CONFIG_DIR"] = dir;
  process.env["T3NOKVM_STATE_DIR"] = dir;
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  process.exitCode = undefined;
});

function capture() {
  const out: string[] = [];
  return { out, io: { stdout: (l: string) => out.push(l), stderr: (l: string) => out.push(l) } };
}

describe("CLI --help and --version", () => {
  it("prints help for `init --help` without writing a config", async () => {
    const { out, io } = capture();
    await runCli(["init", "--help"], io);
    expect(out.join("\n")).toContain("Usage:");
    expect(existsSync(getConfigPath())).toBe(false);
  });

  it("prints help for `kill --help` without engaging the kill switch", async () => {
    const { out, io } = capture();
    await runCli(["kill", "--help"], io);
    expect(out.join("\n")).toContain("Usage:");
    expect(existsSync(join(dir, "KILL"))).toBe(false);
  });

  it("prints the package version", async () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      version: string;
    };
    for (const flag of ["--version", "-v"]) {
      const { out, io } = capture();
      await runCli([flag], io);
      expect(out).toEqual([pkg.version]);
    }
  });
});

describe("CLI init on Windows controllers", () => {
  it("falls back to USERNAME and prints a PowerShell secret recipe", async () => {
    const { out, io } = capture();
    await runCli(["init", "--target", "mac", "--host", "192.168.1.25"], {
      ...io,
      platform: "win32",
      env: { USERNAME: "omar" },
    });
    const cfg = loadConfig();
    expect(cfg.targets["mac"]?.sshUser).toBe("omar");
    expect(cfg.targets["mac"]?.rfbUsername).toBe("omar");
    const text = out.join("\n");
    expect(text).toContain('Using local username "omar"');
    expect(text).toContain("icacls");
    expect(text).toContain("[IO.File]::WriteAllText(");
    expect(text).not.toContain("Set-Content");
    expect(text).not.toContain("read -r -s");
  });

  it("prints an idempotent keychain recipe on macOS", async () => {
    const { out, io } = capture();
    await runCli(["init", "--target", "mac", "--host", "192.168.1.25", "--user", "omar"], {
      ...io,
      platform: "darwin",
    });
    expect(out.join("\n")).toContain("security add-generic-password -U -s t3nokvm -a omar -w");
  });

  it("resolves the local username from USER, then USERNAME", () => {
    expect(defaultLocalUsername({ USER: "a", USERNAME: "b" })).toBe("a");
    expect(defaultLocalUsername({ USERNAME: "b" })).toBe("b");
  });
});

describe("full access", () => {
  const terminal = { stdinIsTTY: true, stdoutIsTTY: true, platform: "linux" as const };
  const initMac = ["init", "--target", "mini", "--host", "192.168.1.25", "--user", "omar"];

  it.each([
    ["y", "full-access"],
    ["", "owner-approved"],
  ])("asks once during init, and the answer %j sets %s for that Mac only", async (answer, mode) => {
    const { io } = capture();
    let asked = 0;
    const ask = async () => {
      asked++;
      return answer;
    };
    await runCli(initMac, { ...io, ...terminal, ask });
    await runCli(initMac, { ...io, ...terminal, ask });
    expect(asked).toBe(1);
    expect(policyModeFor(loadConfig(), "mini")).toBe(mode);
    expect(loadConfig().policyMode).toBe("owner-approved");
  });

  it("switches one Mac with `policy`, keeps its other settings, and applies to it alone", async () => {
    saveConfig(
      T3NoKVMConfigSchema.parse({
        defaultTarget: "mini",
        targets: {
          mini: { id: "mini", mode: "ssh", host: "10.0.0.7", macAddress: "aa:bb:cc:dd:ee:ff" },
          laptop: { id: "laptop", mode: "ssh", host: "10.0.0.8" },
        },
      }),
    );
    const { out, io } = capture();
    await runCli(["policy", "full-access"], { ...io, ...terminal });
    expect(out).toEqual(["mini: full-access"]);
    expect(policyModeFor(loadConfig(), "laptop")).toBe("owner-approved");
    await runCli(initMac, { ...io, ...terminal });
    expect(loadConfig().targets["mini"]).toMatchObject({
      policyMode: "full-access",
      macAddress: "aa:bb:cc:dd:ee:ff",
    });
  });

  it("does not let an agent without a terminal give itself full access", async () => {
    const { io } = capture();
    const agent = { ...io, ...terminal, stdinIsTTY: false, stdoutIsTTY: false };
    await runCli(initMac, agent);
    for (const args of [["policy", "full-access"], [...initMac, "--policy", "autonomous-lab"]]) {
      await expect(runCli(args, agent)).rejects.toThrow(/require an interactive TTY/);
    }
    expect(policyModeFor(loadConfig(), "mini")).toBe("owner-approved");
  });

  it("rejects an unknown mode by name", async () => {
    const { io } = capture();
    await expect(runCli(["policy", "yolo"], io)).rejects.toThrow(/Unknown policy mode "yolo"/);
  });
});

describe("CLI input and verify policy parity with MCP", () => {
  const noPrompts = async (): Promise<PromptInspectionResult> => ({
    source: "t3nokvm-macos-helper",
    available: true,
    hasProtectedPrompt: false,
    prompts: [],
  });
  const secureFocus = async (): Promise<FocusInspectionResult> => ({
    available: true,
    frontmostApp: "Safari",
    frontmostPid: 42,
    focusedRole: "AXSecureTextField",
    isSecureTextField: true,
    ownedByProtectedAuth: false,
  });

  it("escalates `type` to protected-prompt when focus is a secure text field", async () => {
    saveConfig(
      T3NoKVMConfigSchema.parse({
        defaultTarget: "mac",
        policyMode: "standard",
        targets: { mac: { id: "mac", mode: "ssh", host: "10.0.0.7" } },
      }),
    );
    const { io } = capture();
    await expect(
      runCli(["type", "--text", "hello"], {
        ...io,
        inspectPrompts: noPrompts,
        inspectFocus: secureFocus,
      }),
    ).rejects.toThrow(/Policy denied "type": Capability "protected-prompt".*Protected focus detected/);
  });

  it("requires an unlock-session lease for destructive lock-screen verification", async () => {
    const keyFile = join(dir, "owner.key");
    writeFileSync(keyFile, randomBytes(32).toString("hex") + "\n", { mode: 0o600 });
    process.env["T3NOKVM_OWNER_KEY_FILE"] = keyFile;
    const tokenFile = join(dir, "owner-auth.token");
    const token = randomBytes(32).toString("hex");
    writeFileSync(tokenFile, token + "\n", { mode: 0o600 });
    process.env["T3NOKVM_OWNER_AUTH_TOKEN_FILE"] = tokenFile;

    const { io } = capture();
    await runCli(["init", "--target", "mac", "--host", "192.168.1.25", "--user", "omar"], {
      ...io,
      platform: "linux",
    });
    await runCli(["grant", "--target", "mac", "--cap", "protected-prompt", "--minutes", "15"], {
      ...io,
      stdinIsTTY: false,
      stdoutIsTTY: false,
      env: { T3NOKVM_OWNER_AUTH_TOKEN: token },
      platform: "linux",
    });

    await expect(
      runCli(
        [
          "verify",
          "--scenarios",
          "lock-screen-capture-and-unlock",
          "--include-destructive",
          "true",
          "--out",
          join(dir, "reports"),
        ],
        io,
      ),
    ).rejects.toThrow(/Policy denied "verify".*"unlock-session"/);
    expect(existsSync(join(dir, "reports"))).toBe(false);
  });

  it("rejects unknown verification scenarios before running anything", async () => {
    saveConfig(
      T3NoKVMConfigSchema.parse({
        defaultTarget: "mac",
        policyMode: "autonomous-lab",
        targets: { mac: { id: "mac", mode: "ssh", host: "10.0.0.7" } },
      }),
    );
    const { io } = capture();
    await expect(runCli(["verify", "--scenarios", "nope"], io)).rejects.toThrow(
      /Unknown or unimplemented verification scenario/,
    );
  });
});

describe("doctor checklist", () => {
  const healthy: DoctorInput = {
    target: "mac",
    screenSharingError: null,
    overSsh: true,
    health: {
      hostname: "mac",
      macosVersion: "15.7",
      arch: "arm64",
      screenSharingRunning: true,
      rfbListening: true,
      pboardHealthy: true,
      pboardPid: 1,
      restoreMachineState: "0",
      karabinerDriverActive: false,
      macosHelperAvailable: true,
      vhidHelperAvailable: false,
      consoleUser: "omar",
      screenLocked: false,
      issues: [],
    },
    keychain: {
      keychainPath: "login",
      unlocked: true,
      lockOnSleep: false,
      timeoutSeconds: null,
      rawSettings: "",
    },
    filevault: {
      enabled: true,
      supportsAuthRestart: true,
      prebootSshSupported: false,
      macosMajorVersion: 15,
      architecture: "arm64",
      rawStatus: "",
    },
    leasesIntegrity: { valid: true, signed: true, keyConfigured: true, reason: "ok" },
    killSwitchActive: false,
    securityWarnings: [],
  };

  it("passes a healthy host", () => {
    const { lines, failed } = formatDoctorChecklist(healthy);
    expect(failed).toBe(false);
    expect(lines.some((l) => l.startsWith("[FAIL]"))).toBe(false);
    expect(lines.filter((l) => l.startsWith("[OK]")).length).toBeGreaterThanOrEqual(6);
  });

  it("fails when the saved password is missing or wrong", () => {
    const { lines, failed } = formatDoctorChecklist({ ...healthy, screenSharingError: "RFB authentication failed" });
    expect(failed).toBe(true);
    expect(lines).toContain("[FAIL] Could not sign in to Screen Sharing: RFB authentication failed");
  });

  it("does not suggest an unlock that cannot last over SSH", () => {
    const keychain = { ...healthy.keychain, unlocked: false } as DoctorInput["keychain"];
    const keychainLine = (overSsh: boolean) =>
      formatDoctorChecklist({ ...healthy, keychain, overSsh }).lines.find((l) => l.includes("Login keychain"));
    expect(keychainLine(true)).toMatch(/^\[OK\]/);
    expect(keychainLine(false)).toContain("Run `t3nokvm keychain`");
  });

  it("fails an unhealthy host and warns about a missing helper", () => {
    const { lines, failed } = formatDoctorChecklist({
      ...healthy,
      health: { ...healthy.health, rfbListening: false, macosHelperAvailable: false },
      securityWarnings: ["Security warning (mac): sshHostKeyStrict is false."],
    });
    expect(failed).toBe(true);
    expect(lines).toContain(
      "[FAIL] Screen Sharing (RFB) is not listening. Enable System Settings > General > Sharing > Screen Sharing.",
    );
    expect(lines.some((l) => l.startsWith("[WARN] t3nokvm-macos helper is missing"))).toBe(true);
    expect(lines).toContain("[WARN] Security warning (mac): sshHostKeyStrict is false.");
  });
});

describe.skipIf(process.platform === "darwin")("local targets on non-macOS controllers", () => {
  it("explains how to point the target at a Mac", async () => {
    const exec = new TargetExecutor(TargetConfigSchema.parse({ id: "mac", mode: "local" }));
    await expect(exec.execShell("true")).rejects.toThrow(
      /mode="local" but this controller is .*t3nokvm init --target mac --host <mac-ip> --user <mac-user>/,
    );
  });
});

describe.runIf(process.platform === "win32")("FileVault pre-boot unlock on Windows", () => {
  it("fails fast before resolving secrets or spawning ssh", async () => {
    const target = TargetConfigSchema.parse({
      id: "mac",
      mode: "ssh",
      host: "10.0.0.7",
      sshUser: "omar",
      loginPasswordRef: { source: "env", varName: "T3NOKVM_TEST_UNSET_PASSWORD" },
    });
    await expect(unlockPrebootFileVaultOverSsh(target)).rejects.toThrow(/needs a POSIX controller/);
  });
});
