import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli.js";
import { T3NoKVMConfigSchema, TargetConfigSchema } from "../src/config/schema.js";
import { loadConfig, saveConfig } from "../src/config/store.js";
import { performAppLogin, readAppRequirement } from "../src/macos/app-login.js";
import type { RfbClient } from "../src/rfb/client.js";
import type { ExecResult } from "../src/transport/ssh.js";
import { TargetExecutor } from "../src/transport/target.js";

const REQUIREMENT = 'identifier "com.example.vpn" and anchor apple generic';
const ENV_KEYS = ["T3NOKVM_CONFIG_DIR", "T3NOKVM_STATE_DIR"] as const;
const savedEnv: Record<string, string | undefined> = {};
let dir = "";

beforeEach(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  dir = mkdtempSync(join(tmpdir(), "t3nokvm-app-login-"));
  for (const key of ENV_KEYS) process.env[key] = dir;
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  rmSync(dir, { recursive: true, force: true });
});

const ok = (stdout: string): ExecResult => ({ stdout, stderr: "", exitCode: 0 });
const refused = (stdout: string): ExecResult => ({ stdout, stderr: "", exitCode: 1 });

function vpnTarget(overrides: Record<string, unknown> = {}) {
  const path = join(dir, "vpn.secret");
  writeFileSync(path, "hunter2\n", { mode: 0o600 });
  return TargetConfigSchema.parse({
    id: "mac",
    mode: "ssh",
    host: "10.0.0.7",
    appLogins: { vpn: { requirement: REQUIREMENT, passwordRef: { source: "file", path } } },
    ...overrides,
  });
}

/** `checks` are the answers to each look at the password field; `focus` is the helper's answer. */
function mac(checks: ExecResult[], focus?: Record<string, unknown>) {
  const exec = new TargetExecutor(vpnTarget());
  const scripts: string[] = [];
  vi.spyOn(exec, "execShell").mockImplementation(async (script) => {
    scripts.push(script);
    if (script.includes("inspect-focus")) {
      return focus ? ok(JSON.stringify(focus)) : { stdout: "", stderr: "", exitCode: 127 };
    }
    return checks.length > 1 ? checks.shift()! : checks[0]!;
  });
  const client = {
    waitUntilInputWorks: vi.fn(async () => void scripts.push("wait")),
    typeText: vi.fn(async () => undefined),
    pressShortcut: vi.fn(async () => undefined),
  };
  vi.spyOn(exec, "withRfb").mockImplementation((fn) => fn(client as unknown as RfbClient));
  return { exec, client, scripts };
}

describe("performAppLogin", () => {
  it("types the saved password into the enrolled app without exposing it", async () => {
    const { exec, client, scripts } = mac([ok("verified 42\n")]);
    const result = await performAppLogin(exec, { name: "vpn" });
    expect(client.typeText).toHaveBeenCalledWith("hunter2", 25);
    expect(client.pressShortcut).toHaveBeenCalledWith("return");
    expect(scripts[0]).toContain(REQUIREMENT);
    expect(JSON.stringify(result) + scripts.join()).not.toContain("hunter2");
  });

  it("does not wait for the Mac between the last check and typing", async () => {
    const { exec, scripts } = mac([ok("verified 42\n")]);
    await performAppLogin(exec, { name: "vpn" });
    expect(scripts.at(-2)).toBe("wait");
    expect(scripts.at(-1)).toContain(REQUIREMENT);
  });

  it("can leave the form unsubmitted", async () => {
    const { exec, client } = mac([ok("verified 42\n")]);
    await performAppLogin(exec, { name: "vpn", submit: false });
    expect(client.pressShortcut).not.toHaveBeenCalled();
  });

  it.each([
    ["the screen is locked", [refused("the screen is locked\n")]],
    ["another app holds the password field", [refused("the password field belongs to another app: /tmp/evil\n")]],
    ["the field changes hands just before typing", [ok("verified 42\n"), refused("the password field is not in the app in front\n")]],
  ])("types nothing when %s", async (_name, checks) => {
    const { exec, client } = mac(checks);
    await expect(performAppLogin(exec, { name: "vpn" })).rejects.toThrow(/Refusing to type the "vpn" password/);
    expect(client.typeText).not.toHaveBeenCalled();
  });

  it("types nothing into a normal text field of the right app", async () => {
    const { exec, client } = mac([ok("verified 42\n")], { available: true, isSecureTextField: false });
    await expect(performAppLogin(exec, { name: "vpn" })).rejects.toThrow(/not a password field/);
    expect(client.typeText).not.toHaveBeenCalled();
  });

  it.each(["mail", "constructor"])("names the saved logins when %j is unknown", async (name) => {
    const { exec } = mac([ok("verified 42\n")]);
    await expect(performAppLogin(exec, { name })).rejects.toThrow(/Saved logins: vpn/);
  });
});

describe("readAppRequirement", () => {
  it("refuses browsers, unsigned apps and relative paths", async () => {
    await expect(readAppRequirement(mac([ok("OPENS_WEB_LINKS\n")]).exec, "/Applications/Browser.app")).rejects.toThrow(
      /cannot tell which website/,
    );
    await expect(readAppRequirement(mac([ok("")]).exec, "/Applications/X.app")).rejects.toThrow(/not signed/);
    await expect(readAppRequirement(mac([ok("x")]).exec, "X.app")).rejects.toThrow(/full path/);
  });
});

describe("app-login command", () => {
  const terminal = { stdinIsTTY: true, stdoutIsTTY: true, platform: "linux" as const };

  function capture() {
    const out: string[] = [];
    return { out, io: { stdout: (l: string) => out.push(l), stderr: (l: string) => out.push(l) } };
  }

  beforeEach(() => {
    saveConfig(T3NoKVMConfigSchema.parse({ defaultTarget: "mac", targets: { mac: vpnTarget({ appLogins: {} }) } }));
    vi.spyOn(TargetExecutor.prototype, "execShell").mockResolvedValue(ok(`${REQUIREMENT}\n`));
  });

  const add = ["app-login", "add", "--name", "vpn", "--app", "/Applications/VPN.app"];

  it("enrolls, lists, survives another init, and removes", async () => {
    const { out, io } = capture();
    await runCli(add, { ...io, ...terminal });
    expect(loadConfig().targets["mac"]?.appLogins["vpn"]).toEqual({
      requirement: REQUIREMENT,
      passwordRef: { source: "file", path: join(dir, "mac.vpn.secret") },
    });
    await runCli(["init", "--target", "mac", "--host", "10.0.0.9", "--user", "omar"], { ...io, ...terminal });
    out.length = 0;
    await runCli(["app-login"], io);
    expect(out).toEqual(["vpn"]);
    await runCli(["app-login", "remove", "--name", "vpn"], io);
    expect(loadConfig().targets["mac"]?.appLogins).toEqual({});
  });

  it("lets only the owner decide which app gets a password", async () => {
    const { io } = capture();
    await expect(runCli(add, { ...io, ...terminal, stdinIsTTY: false })).rejects.toThrow(/interactive TTY/);
    expect(loadConfig().targets["mac"]?.appLogins).toEqual({});
  });

  it("needs a lease to fill in owner-approved mode, and logs the name", async () => {
    const { io } = capture();
    await runCli(add, { ...io, ...terminal });
    await expect(runCli(["app-login", "fill", "--name", "vpn"], io)).rejects.toThrow(/Capability "app-login"/);
    expect(readFileSync(join(dir, "audit.jsonl"), "utf8")).toContain('"name":"vpn"');
  });
});
