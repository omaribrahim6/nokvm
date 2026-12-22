import { generateKeyPairSync, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli, verifyOwnerCliAuthorization } from "../src/cli.js";
import { T3NoKVMConfigSchema, TargetConfigSchema } from "../src/config/schema.js";
import { loadConfig, saveConfig } from "../src/config/store.js";
import { performBrokeredUnlock } from "../src/macos/backends.js";
import { unlockPrebootFileVaultOverSsh } from "../src/macos/filevault.js";
import { hardenHeadlessKeychain, unlockKeychain } from "../src/macos/keychain.js";
import { detectProtectedPrompts, inspectActivePrompts } from "../src/macos/prompts.js";
import { createNoKvmMcpServer } from "../src/mcp/server.js";
import { PolicyEngine } from "../src/security/policy.js";
import { inspectTargetSecretWarnings } from "../src/security/secrets.js";
import { buildSshBaseArgs } from "../src/transport/ssh.js";
import { TargetExecutor } from "../src/transport/target.js";

const tempDirs: string[] = [];
const prevEnv = {
  T3NOKVM_CONFIG_DIR: process.env["T3NOKVM_CONFIG_DIR"],
  T3NOKVM_STATE_DIR: process.env["T3NOKVM_STATE_DIR"],
  T3NOKVM_OWNER_KEY_FILE: process.env["T3NOKVM_OWNER_KEY_FILE"],
  T3NOKVM_SYSTEM_KILL_FILE: process.env["T3NOKVM_SYSTEM_KILL_FILE"],
  T3NOKVM_TEST_PW: process.env["T3NOKVM_TEST_PW"],
};

function makeTempDir(prefix = "t3nokvm-sec-audit-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

describe("Security Hardening Audit Regressions", () => {
  it("removes untrusted isProtectedPrompt param and fails closed across all input tools", async () => {
    const dir = makeTempDir();
    const config = T3NoKVMConfigSchema.parse({
      defaultTarget: "mac",
      policyMode: "standard",
      killSwitchFile: join(dir, "KILL"),
      auditLogFile: join(dir, "audit.jsonl"),
      leasesFile: join(dir, "leases.json"),
      targets: {
        mac: {
          id: "mac",
          mode: "ssh",
          host: "127.0.0.1",
          rfbHost: "127.0.0.1",
          rfbPort: 5900,
          rfbTunnelOverSsh: false,
        },
      },
    });

    // Case 1: Prompt inspector throws (fail closed!)
    const serverThrowing = createNoKvmMcpServer({
      config,
      inspectPrompts: async () => {
        throw new Error("SSH unreachable during prompt probe");
      },
    });
    const client1 = new Client({ name: "audit-client-1", version: "1.0.0" });
    const [ct1, st1] = InMemoryTransport.createLinkedPair();
    await Promise.all([serverThrowing.connect(st1), client1.connect(ct1)]);

    const { tools } = await client1.listTools();
    for (const toolName of ["mac_click", "mac_type", "mac_key"]) {
      const tool = tools.find((t) => t.name === toolName);
      expect(tool).toBeDefined();
      const props = (tool?.inputSchema as { properties?: Record<string, unknown> })?.properties ?? {};
      expect("isProtectedPrompt" in props).toBe(false);
    }

    const inputCalls: Array<{ name: string; arguments: Record<string, unknown> }> = [
      { name: "mac_click", arguments: { target: "mac", x: 100, y: 100 } },
      { name: "mac_move", arguments: { target: "mac", x: 100, y: 100 } },
      { name: "mac_scroll", arguments: { target: "mac", x: 100, y: 100, deltaY: -3 } },
      { name: "mac_drag", arguments: { target: "mac", fromX: 1, fromY: 1, toX: 100, toY: 100 } },
      { name: "mac_type", arguments: { target: "mac", text: "hello" } },
      { name: "mac_key", arguments: { target: "mac", shortcut: "return" } },
    ];

    // In standard mode, normal input is allowed, so denial proves escalation to "protected-prompt"!
    for (const call of inputCalls) {
      const res = await client1.callTool(call);
      expect(res.isError).toBe(true);
      const txt = (res.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
      expect(txt).toMatch(/protected-prompt/i);
    }

    await client1.close();
    await serverThrowing.close();

    // Case 2: Prompt inspector returns available=false -> fail closed!
    const serverUnavailable = createNoKvmMcpServer({
      config,
      inspectPrompts: async () => ({
        source: "unavailable",
        available: false,
        hasProtectedPrompt: false,
        prompts: [],
        error: "Quartz unavailable",
      }),
    });
    const client2 = new Client({ name: "audit-client-2", version: "1.0.0" });
    const [ct2, st2] = InMemoryTransport.createLinkedPair();
    await Promise.all([serverUnavailable.connect(st2), client2.connect(ct2)]);

    for (const call of inputCalls) {
      const res = await client2.callTool(call);
      expect(res.isError).toBe(true);
      const txt = (res.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
      expect(txt).toMatch(/protected-prompt/i);
    }

    await client2.close();
    await serverUnavailable.close();

    // Case 3: Active protected prompt detected -> mac_move and mac_key("return") also escalated!
    const serverActivePrompt = createNoKvmMcpServer({
      config,
      inspectPrompts: async () => ({
        source: "t3nokvm-macos-helper",
        available: true,
        hasProtectedPrompt: true,
        prompts: [
          {
            kind: "security-agent",
            ownerName: "SecurityAgent",
            windowTitle: "Authentication",
            pid: 500,
            bounds: { x: 10, y: 10, width: 400, height: 220 },
            buttons: [],
            requiresElevatedBackend: true,
          },
        ],
      }),
    });
    const client3 = new Client({ name: "audit-client-3", version: "1.0.0" });
    const [ct3, st3] = InMemoryTransport.createLinkedPair();
    await Promise.all([serverActivePrompt.connect(st3), client3.connect(ct3)]);

    for (const call of inputCalls) {
      const res = await client3.callTool(call);
      expect(res.isError).toBe(true);
      const txt = (res.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
      expect(txt).toMatch(/protected-prompt/i);
    }

    await client3.close();
    await serverActivePrompt.close();
  });

  it("marks inspectActivePrompts unavailable and fails closed when helper and Quartz fail", async () => {
    const target = TargetConfigSchema.parse({ id: "mac", mode: "ssh", host: "127.0.0.1" });
    const exec = new TargetExecutor(target);
    vi.spyOn(exec, "execShell").mockResolvedValue({
      stdout: '{"error":"No module named Quartz"}',
      stderr: "",
      exitCode: 2,
    });

    const inspection = await inspectActivePrompts(exec);
    expect(inspection.available).toBe(false);
    expect(inspection.source).toBe("unavailable");

    const detection = await detectProtectedPrompts(exec);
    expect(detection.protectedActive).toBe(true);
    expect(detection.failClosed).toBe(true);
  });

  it("eliminates security unlock-keychain -p fallback and never passes passwords in argv", async () => {
    const dir = makeTempDir();
    const secretFile = join(dir, "pw.secret");
    writeFileSync(secretFile, "UltraSecretPass99\n", { mode: 0o600 });

    const target = TargetConfigSchema.parse({
      id: "mac",
      mode: "ssh",
      host: "127.0.0.1",
      loginPasswordRef: { source: "file", path: secretFile },
    });
    const exec = new TargetExecutor(target);

    const commandsSeen: string[] = [];
    const spy = vi.spyOn(exec, "execShell").mockImplementation(async (script) => {
      commandsSeen.push(script);
      return { stdout: "", stderr: "", exitCode: 127 };
    });

    await expect(unlockKeychain(exec)).rejects.toThrow(/Refusing to fall back to insecure/i);
    expect(commandsSeen.length).toBe(1);
    expect(commandsSeen[0]).not.toContain("unlock-keychain -p");
    expect(commandsSeen[0]).not.toContain("UltraSecretPass99");

    // When native helper succeeds, password is delivered ONLY over stdin
    let seenStdin: string | undefined;
    spy.mockImplementationOnce(async (script, opts) => {
      expect(script).toContain("keychain-unlock");
      expect(script).not.toContain("UltraSecretPass99");
      seenStdin = opts?.stdin;
      return {
        stdout: JSON.stringify({ unlocked: true, message: "ok" }),
        stderr: "",
        exitCode: 0,
      };
    });
    const ok = await unlockKeychain(exec);
    expect(ok.unlocked).toBe(true);
    expect(seenStdin).toBe("UltraSecretPass99\n");

    // hardenHeadlessKeychain must never run security set-key-partition-list -k <pw>
    const hardenCmds: string[] = [];
    spy.mockImplementation(async (script) => {
      hardenCmds.push(script);
      return { stdout: "", stderr: "", exitCode: 0 };
    });
    const hardened = await hardenHeadlessKeychain(exec, { configurePartitionList: true });
    expect(hardened.ok).toBe(true);
    expect(hardenCmds.join("\n")).not.toContain("set-key-partition-list");
    expect(hardenCmds.join("\n")).not.toContain("UltraSecretPass99");
  });

  it("enforces AX focus verification in performBrokeredUnlock (fail closed when focus is unverified)", async () => {
    const dir = makeTempDir();
    const secretFile = join(dir, "pw.secret");
    writeFileSync(secretFile, "OwnerPass123\n", { mode: 0o600 });

    const target = TargetConfigSchema.parse({
      id: "mac",
      mode: "ssh",
      host: "127.0.0.1",
      loginPasswordRef: { source: "file", path: secretFile },
    });
    const exec = new TargetExecutor(target);
    const withRfbSpy = vi.spyOn(exec, "withRfb").mockImplementation(async () => undefined as never);
    vi.spyOn(exec, "execShell").mockResolvedValue({ stdout: "", stderr: "", exitCode: 0 });

    // 1. Unlocked + focus inspection unavailable -> BLOCKED (fail closed)
    await expect(
      performBrokeredUnlock(exec, {
        inspectHealthFn: async () => ({ screenLocked: false, restoreMachineState: "0" }),
        inspectFocusFn: async () => ({
          available: false,
          frontmostApp: "",
          frontmostPid: 0,
          focusedRole: "",
          isSecureTextField: false,
          ownedByProtectedAuth: false,
          error: "helper missing",
        }),
      }),
    ).rejects.toThrow(/Safety guard blocked mac_unlock_session/i);

    // 2. Unlocked + focused secure field in Chrome (not protected auth process) -> BLOCKED
    await expect(
      performBrokeredUnlock(exec, {
        inspectHealthFn: async () => ({ screenLocked: false, restoreMachineState: "0" }),
        inspectFocusFn: async () => ({
          available: true,
          frontmostApp: "Google Chrome",
          frontmostPid: 1234,
          focusedRole: "AXTextField:AXSecureTextField",
          isSecureTextField: true,
          ownedByProtectedAuth: false,
        }),
      }),
    ).rejects.toThrow(/Safety guard blocked mac_unlock_session/i);

    // 3. Unlocked + SecurityAgent owned, but focus is NOT on a secure text field -> BLOCKED
    await expect(
      performBrokeredUnlock(exec, {
        inspectHealthFn: async () => ({ screenLocked: false, restoreMachineState: "0" }),
        inspectFocusFn: async () => ({
          available: true,
          frontmostApp: "SecurityAgent",
          frontmostPid: 555,
          focusedRole: "AXButton",
          isSecureTextField: false,
          ownedByProtectedAuth: true,
        }),
      }),
    ).rejects.toThrow(/Safety guard blocked mac_unlock_session/i);
    expect(withRfbSpy).not.toHaveBeenCalled();

    // 4. Unlocked + SecurityAgent AND focused secure text field -> ALLOWED
    const resFocused = await performBrokeredUnlock(exec, {
      wakeDisplay: false,
      inspectHealthFn: async () => ({ screenLocked: false, restoreMachineState: "0" }),
      inspectFocusFn: async () => ({
        available: true,
        frontmostApp: "SecurityAgent",
        frontmostPid: 555,
        focusedRole: "AXTextField:AXSecureTextField",
        isSecureTextField: true,
        ownedByProtectedAuth: true,
      }),
    });
    expect(resFocused.action).toBe("unlock-session");
    expect(withRfbSpy).toHaveBeenCalledTimes(1);

    // 5. Screen locked -> ALLOWED even without AX focus inspection
    const resLocked = await performBrokeredUnlock(exec, {
      wakeDisplay: false,
      inspectHealthFn: async () => ({ screenLocked: true, restoreMachineState: "0" }),
      inspectFocusFn: async () => {
        throw new Error("Should not be required when screenLocked === true");
      },
    });
    expect(resLocked.action).toBe("unlock-session");
    expect(withRfbSpy).toHaveBeenCalledTimes(2);
  });

  it("defaults sshHostKeyStrict to true, enforces StrictHostKeyChecking=yes, and blocks FileVault unlock when false", async () => {
    const defaultTarget = TargetConfigSchema.parse({
      id: "mac",
      mode: "ssh",
      host: "10.0.0.5",
      sshUser: "omar",
    });
    expect(defaultTarget.sshHostKeyStrict).toBe(true);
    expect(defaultTarget.rfbAllowInsecureAuth).toBe(false);

    const sshArgs = buildSshBaseArgs(defaultTarget);
    expect(sshArgs).toContain("StrictHostKeyChecking=yes");

    const relaxedTarget = TargetConfigSchema.parse({
      id: "mac-relaxed",
      mode: "ssh",
      host: "10.0.0.5",
      sshUser: "omar",
      sshHostKeyStrict: false,
    });
    await expect(unlockPrebootFileVaultOverSsh(relaxedTarget)).rejects.toThrow(
      /sshHostKeyStrict must be true/i,
    );
  });

  it("omits T3NOKVM_MAC_PASSWORD from print-t3-config and warns on env secrets", async () => {
    const stdoutLines: string[] = [];
    const stderrLines: string[] = [];
    await runCli(["print-t3-config"], {
      stdout: (l) => stdoutLines.push(l),
      stderr: (l) => stderrLines.push(l),
    });
    const json = JSON.parse(stdoutLines.join("\n")) as {
      name: string;
      server: { env?: Record<string, string> };
    };
    expect(json.name).toBe("t3nokvm");
    expect(JSON.stringify(json)).not.toContain("T3NOKVM_MAC_PASSWORD");
    expect(json.server.env).toBeUndefined();
    expect(stderrLines.join("\n")).toMatch(/keychain|0600/i);

    const envTarget = TargetConfigSchema.parse({
      id: "mac-env",
      loginPasswordRef: { source: "env", varName: "T3NOKVM_MAC_PASSWORD" },
    });
    const warnings = inspectTargetSecretWarnings(envTarget);
    expect(warnings.length).toBeGreaterThan(0);
    expect(warnings[0]).toMatch(/env/i);

    const kcTarget = TargetConfigSchema.parse({
      id: "mac-kc",
      loginPasswordRef: { source: "keychain", service: "t3nokvm", account: "omar" },
    });
    expect(inspectTargetSecretWarnings(kcTarget)).toEqual([]);
  });

  it("gates CLI grant, unkill, and ui against non-TTY agent execution and token scraping", async () => {
    const dir = makeTempDir();
    process.env["T3NOKVM_CONFIG_DIR"] = dir;
    process.env["T3NOKVM_STATE_DIR"] = dir;
    const keyFile = join(dir, "owner.key");
    const secretKey = randomBytes(32).toString("hex");
    writeFileSync(keyFile, secretKey + "\n", { mode: 0o600 });
    process.env["T3NOKVM_OWNER_KEY_FILE"] = keyFile;

    const authTokenFile = join(dir, "owner-auth.token");
    const ownerAuthToken = randomBytes(32).toString("hex");
    writeFileSync(authTokenFile, ownerAuthToken + "\n", { mode: 0o600 });
    process.env["T3NOKVM_OWNER_AUTH_TOKEN_FILE"] = authTokenFile;

    // init writes sshHostKeyStrict=true and avoids env secret ref by default
    await runCli(["init", "--target", "mac", "--host", "192.168.1.25", "--user", "omar"], {
      platform: "linux",
      stdout: () => {},
      stderr: () => {},
    });
    const cfg = loadConfig();
    expect(cfg.targets["mac"]?.sshHostKeyStrict).toBe(true);
    expect(cfg.targets["mac"]?.rfbAllowInsecureAuth).toBe(false);
    expect(cfg.targets["mac"]?.loginPasswordRef?.source).toBe("file");

    // Non-TTY `grant` MUST fail without valid owner token
    await expect(
      runCli(["grant", "--target", "mac", "--cap", "protected-prompt", "--minutes", "15"], {
        stdinIsTTY: false,
        stdoutIsTTY: false,
        env: {},
        platform: "linux",
        stdout: () => {},
        stderr: () => {},
      }),
    ).rejects.toThrow(/non-interactive/i);

    // Non-TTY `grant` with WRONG token MUST fail
    await expect(
      runCli(["grant", "--target", "mac", "--cap", "protected-prompt", "--minutes", "15"], {
        stdinIsTTY: false,
        stdoutIsTTY: false,
        env: { T3NOKVM_OWNER_AUTH_TOKEN: "wrong-token" },
        platform: "linux",
        stdout: () => {},
        stderr: () => {},
      }),
    ).rejects.toThrow(/non-interactive/i);

    // Interactive TTY `grant --cap all` MUST be rejected
    await expect(
      runCli(["grant", "--target", "mac", "--cap", "all", "--minutes", "15"], {
        stdinIsTTY: true,
        stdoutIsTTY: true,
        platform: "linux",
        stdout: () => {},
        stderr: () => {},
      }),
    ).rejects.toThrow(/Wildcard "all" is not permitted/i);

    // Interactive TTY `grant --minutes 61` MUST be rejected (max 60m)
    await expect(
      runCli(["grant", "--target", "mac", "--cap", "protected-prompt", "--minutes", "61"], {
        stdinIsTTY: true,
        stdoutIsTTY: true,
        platform: "linux",
        stdout: () => {},
        stderr: () => {},
      }),
    ).rejects.toThrow(/exceeds maximum allowed TTL of 60/i);

    // Passing the signing key as T3NOKVM_OWNER_AUTH_TOKEN MUST fail (dedicated auth token required)
    await expect(
      runCli(["grant", "--target", "mac", "--cap", "protected-prompt", "--minutes", "15"], {
        stdinIsTTY: false,
        stdoutIsTTY: false,
        env: { T3NOKVM_OWNER_AUTH_TOKEN: secretKey },
        platform: "linux",
        stdout: () => {},
        stderr: () => {},
      }),
    ).rejects.toThrow(/non-interactive/i);

    // Non-TTY `grant` with VALID matching dedicated T3NOKVM_OWNER_AUTH_TOKEN succeeds
    const grantOut: string[] = [];
    await runCli(["grant", "--target", "mac", "--cap", "protected-prompt", "--minutes", "15"], {
      stdinIsTTY: false,
      stdoutIsTTY: false,
      env: { T3NOKVM_OWNER_AUTH_TOKEN: ownerAuthToken },
      platform: "linux",
      stdout: (l) => grantOut.push(l),
      stderr: () => {},
    });
    const granted = JSON.parse(grantOut.join("\n")) as { capabilities: string[] };
    expect(granted.capabilities).toEqual(["protected-prompt"]);

    // Non-TTY `unkill` MUST fail without valid owner token
    await expect(
      runCli(["unkill"], {
        stdinIsTTY: false,
        stdoutIsTTY: false,
        env: {},
        platform: "linux",
        stdout: () => {},
        stderr: () => {},
      }),
    ).rejects.toThrow(/non-interactive/i);

    // macOS biometric gate blocks when authorize-owner returns false and passes when true
    const fakeHelper = join(dir, "fake-helper");
    writeFileSync(fakeHelper, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    expect(() =>
      verifyOwnerCliAuthorization({
        action: "grant",
        stdinIsTTY: true,
        stdoutIsTTY: true,
        env: {},
        platform: "darwin",
        macosHelperPath: fakeHelper,
        reason: "test",
        runBiometricAuth: () => false,
      }),
    ).toThrow(/authorize-owner/i);

    expect(() =>
      verifyOwnerCliAuthorization({
        action: "grant",
        stdinIsTTY: true,
        stdoutIsTTY: true,
        env: {},
        platform: "darwin",
        macosHelperPath: fakeHelper,
        reason: "test",
        runBiometricAuth: () => true,
      }),
    ).not.toThrow();

    // Non-TTY `ui` without --token-file MUST refuse to print raw owner token to stdout
    saveConfig(
      T3NoKVMConfigSchema.parse({
        defaultTarget: "mac",
        policyMode: "owner-approved",
        targets: { mac: { id: "mac", mode: "ssh", host: "127.0.0.1" } },
      }),
    );
    await expect(
      runCli(["ui", "--target", "mac", "--port", "0"], {
        stdoutIsTTY: false,
        waitForever: false,
        stdout: () => {},
        stderr: () => {},
      }),
    ).rejects.toThrow(/non-TTY stdout/i);

    // Non-TTY `ui` WITH --token-file writes token to file and NEVER leaks raw token to stdout
    const tokenFile = join(dir, "ui-owner.token");
    const uiStdout: string[] = [];
    await runCli(["ui", "--target", "mac", "--port", "0", "--token-file", tokenFile], {
      stdoutIsTTY: false,
      waitForever: false,
      stdout: (l) => uiStdout.push(l),
      stderr: () => {},
    });
    expect(existsSync(tokenFile)).toBe(true);
    const writtenToken = readFileSync(tokenFile, "utf8").trim();
    expect(writtenToken).toMatch(/^t3nokvm_owner_/);
    expect(uiStdout.join("\n")).not.toContain(writtenToken);
  });

  it("enforces asymmetric Ed25519 lease signing so an unprivileged verifier with only owner.pub can verify but never forge", () => {
    const dir = makeTempDir();
    const privPath = join(dir, "owner.key");
    const pubPath = join(dir, "owner.pub");
    const leasesFile = join(dir, "leases.json");
    const killFile = join(dir, "KILL");

    const { privateKey, publicKey } = generateKeyPairSync("ed25519", {
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    writeFileSync(privPath, privateKey, { mode: 0o400 });
    writeFileSync(pubPath, publicKey, { mode: 0o644 });

    // Owner process (has private key) grants a scoped Ed25519-signed lease
    const ownerEngine = new PolicyEngine("owner-approved", killFile, leasesFile, {
      ownerKeyFile: privPath,
      ownerPublicKeyFile: pubPath,
    });
    const lease = ownerEngine.grantLease({
      capabilities: ["protected-prompt"],
      target: "mac",
      durationSeconds: 300,
    });
    const envelope = JSON.parse(readFileSync(leasesFile, "utf8")) as { algorithm: string };
    expect(envelope.algorithm).toBe("ed25519");

    // Unprivileged agent MCP server ONLY has owner.pub (NO private key)
    const agentVerifier = new PolicyEngine("owner-approved", killFile, leasesFile, {
      ownerPublicKeyFile: pubPath,
    });
    expect(agentVerifier.verifyLeasesIntegrity().valid).toBe(true);
    expect(agentVerifier.evaluate("protected-prompt", "mac").allowed).toBe(true);
    expect(agentVerifier.evaluate("unlock-session", "mac").allowed).toBe(false);

    // Unprivileged verifier CANNOT mint a lease without the private key
    expect(() =>
      agentVerifier.grantLease({
        capabilities: ["unlock-session"],
        target: "mac",
        durationSeconds: 300,
      }),
    ).toThrow(/without owner private key/i);

    // Tampering with capabilities in leases.json MUST fail closed
    const tampered = JSON.parse(readFileSync(leasesFile, "utf8")) as {
      leases: Array<{ capabilities: string[]; id: string }>;
    };
    tampered.leases[0]!.capabilities.push("unlock-session");
    expect(tampered.leases[0]!.id).toBe(lease.id);
    writeFileSync(leasesFile, JSON.stringify(tampered, null, 2));
    expect(agentVerifier.verifyLeasesIntegrity().valid).toBe(false);
    expect(agentVerifier.evaluate("protected-prompt", "mac").allowed).toBe(false);

    // Refusing to overwrite a tampered leases.json preserves tamper evidence
    expect(() =>
      ownerEngine.grantLease({
        capabilities: ["protected-prompt"],
        target: "mac",
        durationSeconds: 300,
      }),
    ).toThrow(/failed integrity verification/i);

    // Forging with an attacker's own Ed25519 keypair in a fresh file MUST still fail closed against owner.pub
    const attackerKeys = generateKeyPairSync("ed25519", {
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    const attackerPrivPath = join(dir, "attacker.key");
    writeFileSync(attackerPrivPath, attackerKeys.privateKey, { mode: 0o600 });
    rmSync(leasesFile, { force: true });
    const attackerEngine = new PolicyEngine("owner-approved", killFile, leasesFile, {
      ownerKeyFile: attackerPrivPath,
    });
    attackerEngine.grantLease({
      capabilities: ["unlock-session"],
      target: "mac",
      durationSeconds: 300,
    });
    expect(agentVerifier.verifyLeasesIntegrity().valid).toBe(false);
    expect(agentVerifier.evaluate("unlock-session", "mac").allowed).toBe(false);
  });
});
