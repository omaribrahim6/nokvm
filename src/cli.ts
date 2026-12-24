#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import {
  AppLoginNameSchema,
  PolicyModeSchema,
  T3NoKVMConfigSchema,
  type PolicyMode,
  type SecretRef,
  type T3NoKVMConfig,
  type TargetConfig,
} from "./config/schema.js";
import {
  getAuditLogPath,
  getConfigDir,
  getConfigPath,
  getKillSwitchPath,
  getLeasesPath,
  getOwnerAuthTokenPath,
  getOwnerKeyPath,
  getOwnerPublicKeyPath,
  getSystemKillSwitchPath,
  loadConfig,
  loadSystemPolicy,
  policyModeFor,
  resolveTarget,
  saveConfig,
  SYSTEM_POLICY_PATH,
} from "./config/store.js";
import {
  captureScreenshot,
  manageVirtualDisplay,
  performBrokeredUnlock,
  performClick,
  performDrag,
  performKeyShortcut,
  performTypeText,
} from "./macos/backends.js";
import { formatDoctorChecklist } from "./doctor.js";
import { performAppLogin, readAppRequirement } from "./macos/app-login.js";
import { getFileVaultStatus, unlockPrebootFileVaultOverSsh } from "./macos/filevault.js";
import { inspectMacHealth, recoverMacServices } from "./macos/health.js";
import { getKeychainStatus, hardenHeadlessKeychain, unlockKeychain } from "./macos/keychain.js";
import { inspectMacPowerCapabilities } from "./macos/power.js";
import { startStdioMcpServer } from "./mcp/server.js";
import { sendWakeOnLan } from "./power/wol.js";
import { AuditLogger } from "./security/audit.js";
import { enforceInputGuard, type InputGuardContext } from "./security/input-guard.js";
import {
  ALL_CAPABILITIES,
  MAX_LEASE_MINUTES,
  PolicyEngine,
  parseScopedCapabilities,
  type Capability,
} from "./security/policy.js";
import { inspectTargetSecretWarnings, readSecretFile } from "./security/secrets.js";
import { RfbPool } from "./transport/rfb-pool.js";
import { defaultLocalUsername, shellQuote, TargetExecutor } from "./transport/target.js";
import { startWebUiServer } from "./ui/server.js";
import {
  comparePermissionReports,
  PERMISSION_TEST_WAIT_SECONDS,
  runPermissionTest,
  type PermissionTestReport,
} from "./verify/permission-test.js";
import { runMacVerificationSuite } from "./verify/runner.js";
import {
  requiredVerifyCapabilities,
  resolveVerificationScenarioIds,
  VERIFICATION_SCENARIOS,
} from "./verify/scenarios.js";

const OWNER_AUTH_HELPER_PATH = "/usr/local/bin/t3nokvm-macos";

export interface CliRuntimeIo {
  stdinIsTTY?: boolean;
  stdoutIsTTY?: boolean;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  runBiometricAuth?: (helperPath: string, reason: string) => boolean;
  /** Asks the owner a question in the terminal and returns the answer. */
  ask?: (question: string) => Promise<string>;
  waitForever?: boolean;
  inspectPrompts?: InputGuardContext["inspectPrompts"];
  inspectFocus?: InputGuardContext["inspectFocus"];
}

/** Works in sh, bash and zsh, whose `read` options differ. */
export function savePasswordCommand(path: string, label = "Mac password"): string {
  return `(umask 077; trap 'stty echo' EXIT; printf '${label}: '; stty -echo; IFS= read -r pw; echo; printf '%s\\n' "$pw" > ${shellQuote(path)})`;
}

/** Where a password is stored, from the --password-* flags or the platform's default place. */
function secretRefFromFlags(
  flags: Map<string, string>,
  defaults: { platform: NodeJS.Platform; account: string; fileName: string },
  stderr: (line: string) => void,
): SecretRef {
  if (flags.has("password-file")) {
    return { source: "file", path: flags.get("password-file")! };
  }
  if (flags.has("password-op")) {
    return { source: "op", reference: flags.get("password-op")! };
  }
  if (flags.has("password-keychain")) {
    const rawKc = flags.get("password-keychain")!;
    const idx = rawKc.indexOf(":");
    return {
      source: "keychain",
      service: idx > 0 ? rawKc.slice(0, idx) : rawKc,
      account: idx > 0 ? rawKc.slice(idx + 1) : defaults.account,
    };
  }
  if (flags.has("password-env")) {
    const varName = flags.get("password-env")!;
    stderr(
      `Warning: "env" secret ref (${varName}) exposes credentials to child processes sharing the environment. Prefer macOS "keychain" or a mode 0600 "file" ref.`,
    );
    return { source: "env", varName };
  }
  return defaults.platform === "darwin"
    ? { source: "keychain", service: "t3nokvm", account: defaults.account }
    : { source: "file", path: join(getConfigDir(), defaults.fileName) };
}

/** Tells the owner how to save the password itself, which t3nokvm never asks for. */
function describeSecretRef(ref: SecretRef, label: string, platform: NodeJS.Platform): string {
  switch (ref.source) {
    case "keychain":
      return `Secret ref: keychain:${ref.service}/${ref.account} (store with \`security add-generic-password -U -s ${ref.service} -a ${ref.account} -w\`)`;
    case "env":
      return `Secret ref: env:${ref.varName} (not recommended; prefer keychain or 0600 file)`;
    case "op":
      return `Secret ref: ${ref.reference} (read with the 1Password CLI)`;
    case "file": {
      if (platform !== "win32") {
        return `Save the ${label} for t3nokvm (typed hidden, readable only by you):\n  ${savePasswordCommand(ref.path, label)}`;
      }
      const p = ref.path.replace(/'/g, "''");
      return `Secret ref: file:${ref.path} (write it from PowerShell with hidden input, then restrict it to your account: $pw = Read-Host -AsSecureString '${label}'; [IO.File]::WriteAllText('${p}', [Net.NetworkCredential]::new('', $pw).Password); icacls '${p}' /inheritance:r /grant:r "$($env:USERNAME):R")`;
    }
  }
}

export function parseFlags(args: string[]): { positional: string[]; flags: Map<string, string> } {
  const positional: string[] = [];
  const flags = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > 0) {
        flags.set(a.slice(2, eq), a.slice(eq + 1));
      } else {
        const next = args[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          flags.set(a.slice(2), next);
          i++;
        } else {
          flags.set(a.slice(2), "true");
        }
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

function isExecutableFile(filePath: string): boolean {
  try {
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isPemAuthMaterial(raw: string): boolean {
  return /-----BEGIN [A-Z0-9 ]*(PRIVATE|PUBLIC) KEY-----/.test(raw);
}

function verifyOwnerAuthToken(token: string | undefined, ownerAuthTokenFile: string | undefined): boolean {
  if (!token || !ownerAuthTokenFile) return false;
  let expected: string;
  try {
    expected = readSecretFile(ownerAuthTokenFile, "owner auth token").trim();
  } catch {
    return false;
  }
  if (!expected) return false;
  if (isPemAuthMaterial(expected)) return false;
  const a = Buffer.from(token.trim(), "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function defaultRunBiometricAuth(helperPath: string, reason: string): boolean {
  try {
    const childEnv = { ...process.env };
    delete childEnv["T3NOKVM_OWNER_AUTH_TOKEN"];
    delete childEnv["T3NOKVM_OWNER_AUTH_TOKEN_FILE"];
    const out = execFileSync(helperPath, ["authorize-owner", "--reason", reason], {
      encoding: "utf8",
      stdio: ["inherit", "pipe", "pipe"],
      env: childEnv,
    });
    const parsed = JSON.parse(out.trim()) as { authorized?: boolean };
    return parsed.authorized === true;
  } catch {
    return false;
  }
}

type OwnerSettingChange = "policy full-access" | "app-login add";

export function verifyOwnerCliAuthorization(opts: {
  action: "grant" | "unkill" | OwnerSettingChange;
  stdinIsTTY: boolean;
  stdoutIsTTY: boolean;
  env: NodeJS.ProcessEnv;
  ownerAuthTokenFile?: string;
  platform: NodeJS.Platform;
  macosHelperPath?: string;
  reason: string;
  runBiometricAuth?: (helperPath: string, reason: string) => boolean;
  /** Accepts the terminal alone on a Mac where the Touch ID helper is not installed yet. */
  helperOptional?: boolean;
}): void {
  const interactiveTty = opts.stdinIsTTY && opts.stdoutIsTTY;
  const tokenValid = verifyOwnerAuthToken(
    opts.env["T3NOKVM_OWNER_AUTH_TOKEN"],
    opts.ownerAuthTokenFile,
  );

  if (!interactiveTty && !tokenValid) {
    throw new Error(
      `Refusing non-interactive \`t3nokvm ${opts.action}\`: owner commands require an interactive TTY ` +
        `(or a valid T3NOKVM_OWNER_AUTH_TOKEN matching the dedicated owner auth token file).`,
    );
  }

  if (opts.platform === "darwin") {
    const helperPath = opts.macosHelperPath ?? OWNER_AUTH_HELPER_PATH;
    const runner = opts.runBiometricAuth ?? defaultRunBiometricAuth;
    if (!opts.runBiometricAuth && !isExecutableFile(helperPath)) {
      if (opts.helperOptional) return;
      throw new Error(
        `macOS owner authentication helper is missing or not executable at ${helperPath} (fail-closed).`,
      );
    }
    const ok = runner(helperPath, opts.reason);
    if (!ok) {
      throw new Error(
        `macOS owner authentication (${helperPath} authorize-owner) denied or failed for \`t3nokvm ${opts.action}\`.`,
      );
    }
  }
}

function assertNewFilePath(filePath: string): void {
  try {
    const stat = lstatSync(filePath);
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing to write owner token: ${filePath} is a symlink.`);
    }
    throw new Error(`Refusing to overwrite existing owner token file: ${filePath}.`);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    throw err;
  }
}

function tryWriteSystemKillSwitchFile(filePath: string, reason: string): boolean {
  try {
    try {
      const stat = lstatSync(filePath);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        return false;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        return false;
      }
    }
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(
      filePath,
      JSON.stringify({ killedAt: new Date().toISOString(), reason }) + "\n",
      { mode: 0o644 },
    );
    return true;
  } catch {
    return false;
  }
}

function parsePolicyMode(value: string | undefined): PolicyMode {
  const parsed = PolicyModeSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error(
      `Unknown policy mode "${value ?? ""}". Use full-access, owner-approved, standard or observe.`,
    );
  }
  return parsed.data;
}

async function askInTerminal(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

function buildPrintT3ConfigPayload(cliEntryPath: string): Record<string, unknown> {
  return {
    name: "t3nokvm",
    server: {
      enabled: true,
      command: "node",
      args: [cliEntryPath, "mcp"],
    },
  };
}

function readPackageVersion(): string {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    version: string;
  };
  return pkg.version;
}

function formatHelp(): string {
  return `t3nokvm - Software-first macOS KVM & Control Plane for AI Agents (T3 Code MCP)

Usage:
  t3nokvm mcp                                Start stdio MCP server for T3 Code
  t3nokvm ui [--target <id>] [--host <ip>] [--port <n>] [--token-file <path>] [--unsafe-allow-non-loopback]
                                             Start live Web KVM + Owner Approval Console (loopback-only by default)
  t3nokvm init [--target <id>] [--host <ip>] [--user <macuser>] [--policy <mode>]
               [--password-file <path> | --password-keychain <service:account> | --password-env <VAR>]
                                             Create or update ~/.config/t3nokvm/config.json
  t3nokvm policy [full-access | owner-approved | standard | observe] [--target <id>]
                                             Show or set how much agents may do on one Mac without asking
  t3nokvm status [--target <id>]             Inspect target and policy status (observe capability)
  t3nokvm doctor [--target <id>] [--json]    Checklist of macOS RFB, pboard, Keychain, FileVault, helper, and secret safety (exit 1 on failures)
  t3nokvm grant --cap <cap1,cap2> [--target <id>] [--minutes <1..60>] [--reason <text>]
                                             Grant a scoped, time-boxed owner authorization lease (TTY + Touch ID gated)
  t3nokvm revoke                             Revoke all active owner leases
  t3nokvm kill [--reason <text>]             Engage instant local and system kill switch (blocks all agent control)
  t3nokvm unkill                             Disengage local kill switch (TTY + Touch ID gated)
  t3nokvm screenshot [--target <id>] [--out <file.png>]
                                             Capture macOS screen over RFB (works at Lock Screen)
  t3nokvm click --x <n> --y <n> [--target <id>]
  t3nokvm drag --x <n> --y <n> --to-x <n> --to-y <n> [--duration <ms>] [--target <id>]
                                             Click on the macOS screen (policy gated)
  t3nokvm type --text <text> [--target <id>] Type text into the focused UI (policy gated)
  t3nokvm key --shortcut <chord> [--target <id>]
                                             Send a key or shortcut (policy gated)
  t3nokvm unlock [--target <id>]             Unlock macOS Lock Screen with the owner-brokered password (policy gated)
  t3nokvm app-login add --name <name> --app <path to the .app on the Mac> [--target <id>]
               [--password-file <path> | --password-keychain <service:account> | --password-op <op://...>]
                                             Save a password that is only typed into that app
  t3nokvm app-login fill --name <name> [--submit false] [--target <id>]
                                             Type it into the app's focused password field (policy gated)
  t3nokvm app-login [list | remove --name <name>] [--target <id>]
  t3nokvm keychain [--target <id>] [--status] [--harden]
                                             Unlock or inspect the macOS login keychain (policy gated)
  t3nokvm virtual-display [status|start|stop] [--target <id>]
                                             Manage the persistent virtual display (policy gated)
  t3nokvm recover [--target <id>] [--screensharing] [--restore-state]
                                             Heal hung pboard / Screen Sharing without rebooting
  t3nokvm wol [--target <id>] [--mac <aa:bb:...>]
                                             Send Wake-on-LAN magic packets to wake a sleeping Mac
  t3nokvm power [--target <id>]              Inspect macOS power, autorestart, WoL, and freeze settings
  t3nokvm unlock-filevault [--target <id>]   Unlock macOS 26+ Apple Silicon FileVault over strict-host-key SSH
  t3nokvm verify [--target <id>] [--out <dir>] [--scenarios <id,id>] [--include-destructive]
                                             Run empirical macOS prompt & capability verification suite
  t3nokvm test-permissions --app <path to the .app on the Mac> [--wait <seconds>] [--out <dir>] [--baseline <report.json>] [--target <id>]
                                             Press Don't Allow, then Allow, on every permission prompt the app opens;
                                             with --baseline, fail when something changed since that report
  t3nokvm scenarios                          List all verification scenarios
  t3nokvm print-t3-config                    Print T3 Code MCP server registration payload (no password env vars)
  t3nokvm --version                          Print the installed t3nokvm version
`;
}

export async function runCli(argv: string[], io: CliRuntimeIo = {}): Promise<void> {
  const stdout = io.stdout ?? ((line: string) => console.log(line));
  const stderr = io.stderr ?? ((line: string) => console.error(line));
  const stdinIsTTY = io.stdinIsTTY ?? Boolean(process.stdin.isTTY);
  const stdoutIsTTY = io.stdoutIsTTY ?? Boolean(process.stdout.isTTY);
  const platform = io.platform ?? process.platform;
  const env = io.env ?? process.env;

  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
    stdout(formatHelp());
    return;
  }
  if (cmd === "-v" || cmd === "--version" || cmd === "version") {
    stdout(readPackageVersion());
    return;
  }

  const { positional, flags } = parseFlags(rest);
  if (flags.has("help") || positional.includes("-h")) {
    stdout(formatHelp());
    return;
  }

  /** `grant` needs the owner, so settings that let agents do more need the owner too. */
  const authorizeOwner = (
    config: T3NoKVMConfig,
    targetId: string,
    action: OwnerSettingChange,
    reason: string,
  ): void => {
    const audit = new AuditLogger(getAuditLogPath(config));
    const record = (decision: "allow" | "deny", reason: string): void => {
      audit.record({
        actor: "owner-cli",
        target: targetId,
        action,
        capability: "policy-control",
        decision,
        reason,
      });
    };
    try {
      verifyOwnerCliAuthorization({
        action,
        stdinIsTTY,
        stdoutIsTTY,
        env,
        ownerAuthTokenFile: getOwnerAuthTokenPath(config),
        platform,
        macosHelperPath: OWNER_AUTH_HELPER_PATH,
        reason,
        runBiometricAuth: io.runBiometricAuth,
        helperOptional: true,
      });
    } catch (err) {
      record("deny", err instanceof Error ? err.message : String(err));
      throw err;
    }
    record("allow", reason);
  };

  if (cmd === "mcp") {
    await startStdioMcpServer();
    return;
  }

  if (cmd === "ui") {
    if (flags.has("token")) {
      throw new Error(
        "The --token flag has been removed: the owner UI token is always randomly generated. Use --token-file <path> to store it with mode 0600.",
      );
    }
    const tokenFile = flags.get("token-file");
    if (!tokenFile && !stdoutIsTTY) {
      throw new Error(
        "Refusing to print raw owner token to non-TTY stdout. Run `t3nokvm ui` in an interactive terminal or pass `--token-file <path>` (written with mode 0600).",
      );
    }
    if (tokenFile) {
      assertNewFilePath(resolve(tokenFile));
    }

    const ui = await startWebUiServer({
      targetId: flags.get("target"),
      host: flags.get("host") ?? "127.0.0.1",
      port: Number.parseInt(flags.get("port") ?? "4777", 10),
      unsafeAllowNonLoopback: flags.get("unsafe-allow-non-loopback") === "true",
    });

    if (tokenFile) {
      const resolvedTokenFile = resolve(tokenFile);
      mkdirSync(dirname(resolvedTokenFile), { recursive: true });
      try {
        writeFileSync(resolvedTokenFile, ui.ownerToken + "\n", {
          flag: "wx",
          mode: 0o600,
        });
        if (platform !== "win32") {
          chmodSync(resolvedTokenFile, 0o600);
        }
      } catch (err) {
        await ui.close();
        throw err;
      }
      stdout(`t3nokvm Web KVM & Owner Approval Console listening at ${ui.url}`);
      stdout(`Owner token written to ${resolvedTokenFile} (mode 0600).`);
    } else {
      stdout(`t3nokvm Web KVM & Owner Approval Console listening at ${ui.url}`);
      stdout(`Authenticated Owner URL (open in T3 Code preview or browser):`);
      stdout(`  ${ui.authUrl}`);
    }
    stdout("Press Ctrl+C to stop.");

    if (io.waitForever === false) {
      await ui.close();
      return;
    }
    await new Promise<void>((resolveStop) => {
      process.once("SIGINT", resolveStop);
      process.once("SIGTERM", resolveStop);
    });
    await ui.close();
    return;
  }

  if (cmd === "scenarios") {
    for (const s of VERIFICATION_SCENARIOS) {
      stdout(`- ${s.id} [${s.category}]: ${s.title}`);
      stdout(`  ${s.description}`);
    }
    return;
  }

  if (cmd === "print-t3-config") {
    const cliPath = resolve(process.argv[1] ?? "t3nokvm");
    const payload = buildPrintT3ConfigPayload(cliPath);
    stdout(JSON.stringify(payload, null, 2));
    stderr(
      "Note: Configure credentials in ~/.config/t3nokvm/config.json using a macOS Keychain secret ref or a chmod 0600 secret file instead of environment variables.",
    );
    return;
  }

  if (cmd === "init") {
    const existing = loadConfig();
    const targetId = flags.get("target") ?? "mac";
    const host = flags.get("host") ?? "127.0.0.1";
    const user = flags.get("user") ?? defaultLocalUsername(env);
    const mode = host === "127.0.0.1" || host === "localhost" ? "local" : "ssh";
    const existingTarget = existing.targets[targetId];
    let policyMode = flags.has("policy")
      ? parsePolicyMode(flags.get("policy"))
      : existingTarget?.policyMode;
    if (!policyMode && !existingTarget && stdinIsTTY && stdoutIsTTY) {
      const answer = await (io.ask ?? askInTerminal)(
        "Let your agent do everything on this Mac without asking you? You can change this later with `t3nokvm policy`. [y/N] ",
      );
      policyMode = /^y(es)?$/i.test(answer.trim()) ? "full-access" : "owner-approved";
    }
    if (policyMode === "full-access" && policyModeFor(existing, targetId) !== "full-access") {
      authorizeOwner(existing, targetId, "policy full-access", `Give agents full access to ${targetId}`);
    }

    const loginPasswordRef = secretRefFromFlags(
      flags,
      { platform, account: user ?? targetId, fileName: `${targetId}.secret` },
      stderr,
    );

    const sshHostKeyStrict = flags.get("ssh-host-key-strict") !== "false";
    const rfbAllowInsecureAuth = flags.get("rfb-allow-insecure-auth") === "true";

    const targetCfg: TargetConfig = {
      ...existingTarget,
      id: targetId,
      policyMode,
      mode,
      host,
      sshUser: user,
      sshPort: Number.parseInt(flags.get("ssh-port") ?? "22", 10),
      sshIdentityFile: flags.get("ssh-key"),
      sshHostKeyStrict,
      rfbHost: "127.0.0.1",
      rfbPort: Number.parseInt(flags.get("rfb-port") ?? "5900", 10),
      rfbTunnelOverSsh: mode === "ssh",
      rfbAllowInsecureAuth,
      rfbAllowPlaintextLan: false,
      rfbUsername: user,
      loginPasswordRef,
      appLogins: existingTarget?.appLogins ?? {},
      keychainPath: "~/Library/Keychains/login.keychain-db",
      preferredBackend: "auto",
    };

    const next = T3NoKVMConfigSchema.parse({
      ...existing,
      defaultTarget: targetId,
      targets: {
        ...existing.targets,
        [targetId]: targetCfg,
      },
    });
    saveConfig(next);
    stdout(`Saved t3nokvm config to ${getConfigPath()}`);
    stdout(
      `Default target: ${targetId} (${mode} -> ${host}), policyMode: ${policyModeFor(loadConfig(), targetId)}, sshHostKeyStrict: ${sshHostKeyStrict}`,
    );
    if (!flags.has("user")) {
      stdout(
        `Using local username "${user ?? "(unknown)"}" for the Mac login; pass --user <mac-user> if it differs.`,
      );
    }
    stdout(describeSecretRef(loginPasswordRef, "Mac password", platform));
    if (mode === "ssh") {
      stdout(
        `t3nokvm signs in with an SSH key. If you have not set one up, run \`ssh-copy-id ${user ? `${user}@` : ""}${host}\`. Then check everything with \`t3nokvm doctor\`.`,
      );
    }
    return;
  }

  if (cmd === "policy") {
    const config = loadConfig();
    const target = resolveTarget(config, flags.get("target"));
    const requested = positional[0];
    if (requested) {
      const mode = parsePolicyMode(requested);
      if (loadSystemPolicy()) {
        throw new Error(
          `The policy mode is set for every Mac by the root-owned ${SYSTEM_POLICY_PATH}. Change policyMode there as root.`,
        );
      }
      if (mode === "full-access" && policyModeFor(config, target.id) !== "full-access") {
        authorizeOwner(config, target.id, "policy full-access", `Give agents full access to ${target.id}`);
      }
      config.targets[target.id] = { ...target, policyMode: mode };
      saveConfig(config);
    }
    stdout(`${target.id}: ${policyModeFor(config, target.id)}`);
    return;
  }

  const config = loadConfig();
  const ownerKeyFile = getOwnerKeyPath(config);
  const ownerPublicKeyFile = getOwnerPublicKeyPath(config);
  const ownerAuthTokenFile = getOwnerAuthTokenPath(config);
  const systemKillSwitchFile = getSystemKillSwitchPath(config);
  const policy = new PolicyEngine(
    policyModeFor(config, flags.get("target") ?? config.defaultTarget),
    getKillSwitchPath(config),
    getLeasesPath(config),
    { systemKillSwitchFile, ownerKeyFile, ownerPublicKeyFile },
  );
  const audit = new AuditLogger(getAuditLogPath(config));

  if (cmd === "kill") {
    const reason = flags.get("reason") ?? "Owner invoked `t3nokvm kill`";
    policy.engageKillSwitch(reason);
    const systemEngaged =
      systemKillSwitchFile !== undefined &&
      tryWriteSystemKillSwitchFile(systemKillSwitchFile, reason);
    try {
      policy.revokeAllLeases();
    } catch {
      // The kill switch blocks every capability even if lease revocation cannot write.
    }
    audit.record({
      actor: "owner-cli",
      target: config.defaultTarget,
      action: "kill",
      capability: "policy-control",
      decision: "allow",
      reason,
      metadata: {
        localKillSwitchFile: getKillSwitchPath(config),
        systemKillSwitchFile: systemKillSwitchFile ?? null,
        systemEngaged,
      },
    });
    stdout(
      `Kill switch ENGAGED at ${getKillSwitchPath(config)}` +
        (systemEngaged && systemKillSwitchFile
          ? ` and system kill switch ${systemKillSwitchFile}`
          : "") +
        ". All agent control blocked.",
    );
    return;
  }

  if (cmd === "unkill") {
    try {
      verifyOwnerCliAuthorization({
        action: "unkill",
        stdinIsTTY,
        stdoutIsTTY,
        env,
        ownerAuthTokenFile,
        platform,
        macosHelperPath: OWNER_AUTH_HELPER_PATH,
        reason: "Disengage t3nokvm kill switch",
        runBiometricAuth: io.runBiometricAuth,
      });
    } catch (err) {
      audit.record({
        actor: "owner-cli",
        target: config.defaultTarget,
        action: "unkill",
        capability: "policy-control",
        decision: "deny",
        reason: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
    policy.disengageKillSwitch();
    if (systemKillSwitchFile) {
      try {
        unlinkSync(systemKillSwitchFile);
      } catch {
        // Not writable or already absent; the check below decides success.
      }
    }
    if (policy.isSystemKilled()) {
      const message = `System kill switch is still active at ${systemKillSwitchFile}. Remove it as root/owner to resume.`;
      audit.record({
        actor: "owner-cli",
        target: config.defaultTarget,
        action: "unkill",
        capability: "policy-control",
        decision: "error",
        reason: message,
      });
      throw new Error(message);
    }
    audit.record({
      actor: "owner-cli",
      target: config.defaultTarget,
      action: "unkill",
      capability: "policy-control",
      decision: "allow",
      reason: "Kill switch disengaged",
    });
    stdout(`Kill switch disengaged (${getKillSwitchPath(config)} removed).`);
    return;
  }

  if (cmd === "grant") {
    const targetId = (flags.get("target") ?? config.defaultTarget).trim();
    if (!targetId || targetId === "*") {
      throw new Error(
        `Invalid --target "${flags.get("target") ?? config.defaultTarget}". Wildcard "*" and empty targets are forbidden; specify a configured target.`,
      );
    }
    const targetCfg = config.targets[targetId];
    if (!targetCfg) {
      const known = Object.keys(config.targets).join(", ") || "(none)";
      throw new Error(`Unknown target "${targetId}". Configured targets: ${known}`);
    }
    const capArg = flags.get("cap");
    if (!capArg) {
      throw new Error(
        `Missing required --cap <cap1,cap2> flag. Wildcard "all" is forbidden. Valid capabilities: ${ALL_CAPABILITIES.join(", ")}`,
      );
    }
    const caps = parseScopedCapabilities(capArg);

    const rawMinutes = flags.get("minutes") ?? "15";
    const minutes = Number(rawMinutes);
    if (!Number.isFinite(minutes) || !Number.isInteger(minutes) || minutes <= 0) {
      throw new Error(
        `Invalid --minutes value "${rawMinutes}". Must be an integer between 1 and ${MAX_LEASE_MINUTES}.`,
      );
    }
    if (minutes > MAX_LEASE_MINUTES) {
      throw new Error(
        `Requested lease duration (${minutes}m) exceeds maximum allowed TTL of ${MAX_LEASE_MINUTES} minutes.`,
      );
    }

    try {
      verifyOwnerCliAuthorization({
        action: "grant",
        stdinIsTTY,
        stdoutIsTTY,
        env,
        ownerAuthTokenFile,
        platform,
        macosHelperPath: OWNER_AUTH_HELPER_PATH,
        reason: `Grant t3nokvm lease [${caps.join(", ")}] on ${targetId} for ${minutes}m`,
        runBiometricAuth: io.runBiometricAuth,
      });
    } catch (err) {
      audit.record({
        actor: "owner-cli",
        target: targetId,
        action: "grant",
        capability: caps.join(","),
        decision: "deny",
        reason: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }

    const lease = policy.grantLease({
      capabilities: caps,
      target: targetId,
      durationSeconds: Math.max(30, Math.round(minutes * 60)),
      reason: flags.get("reason") ?? "Owner CLI grant",
    });
    audit.record({
      actor: "owner-cli",
      target: targetId,
      action: "grant",
      capability: caps.join(","),
      decision: "allow",
      reason: lease.reason,
      metadata: { leaseId: lease.id, expiresAt: lease.expiresAt },
    });
    stdout(JSON.stringify(lease, null, 2));
    return;
  }

  if (cmd === "revoke") {
    policy.revokeAllLeases();
    audit.record({
      actor: "owner-cli",
      target: config.defaultTarget,
      action: "revoke",
      capability: "policy-control",
      decision: "allow",
      reason: "All active owner capability leases revoked",
    });
    stdout("All active owner capability leases revoked.");
    return;
  }

  const target = resolveTarget(config, flags.get("target"));
  const exec = new TargetExecutor(target);

  const enforcePolicy = (
    capability: Capability,
    action: string,
    metadata?: Record<string, unknown>,
  ): void => {
    const decision = policy.evaluate(capability, target.id);
    if (!decision.allowed) {
      audit.record({
        actor: "t3nokvm-cli",
        target: target.id,
        action,
        capability,
        decision: "deny",
        reason: decision.reason,
        metadata,
      });
      throw new Error(`Policy denied "${action}": ${decision.reason}`);
    }
    audit.record({
      actor: "t3nokvm-cli",
      target: target.id,
      action,
      capability,
      decision: "allow",
      reason: decision.reason,
      metadata,
    });
  };

  const enforceInputPolicy = (
    action: string,
    metadata?: Record<string, unknown>,
  ): Promise<{ protectedActive: boolean }> =>
    enforceInputGuard(
      {
        actor: "t3nokvm-cli",
        exec,
        policy,
        audit,
        inspectPrompts: io.inspectPrompts,
        inspectFocus: io.inspectFocus,
      },
      action,
      metadata,
    );

  if (cmd === "doctor" || cmd === "status") {
    enforcePolicy("observe", cmd);
    const [health, kc, fv] = await Promise.all([
      inspectMacHealth(exec),
      getKeychainStatus(exec).catch((e) => ({ error: String(e) })),
      getFileVaultStatus(exec).catch((e) => ({ error: String(e) })),
    ]);
    const screenSharingError =
      cmd === "doctor" && health.rfbListening && health.pboardHealthy
        ? await exec.withRfb(async () => null).catch((e: unknown) => (e instanceof Error ? e.message : String(e)))
        : undefined;
    const securityWarnings = inspectTargetSecretWarnings(target);
    if (!target.sshHostKeyStrict && target.mode === "ssh") {
      securityWarnings.push(
        `Security warning (${target.id}): sshHostKeyStrict is false. Enable sshHostKeyStrict: true for strict SSH host key verification.`,
      );
    }
    if (target.rfbAllowInsecureAuth) {
      securityWarnings.push(
        `Security warning (${target.id}): rfbAllowInsecureAuth is true. Disable it to enforce Apple DH (Type 30) RFB authentication.`,
      );
    }
    if (cmd === "doctor" && !flags.has("json")) {
      const { lines, failed } = formatDoctorChecklist({
        target: target.id,
        health,
        screenSharingError,
        overSsh: target.mode === "ssh",
        keychain: kc,
        filevault: fv,
        leasesIntegrity: policy.verifyLeasesIntegrity(),
        killSwitchActive: policy.isKilled(),
        securityWarnings,
      });
      for (const line of lines) stdout(line);
      if (failed) process.exitCode = 1;
      return;
    }
    stdout(
      JSON.stringify(
        {
          configPath: getConfigPath(),
          auditLogPath: getAuditLogPath(config),
          leasesPath: getLeasesPath(config),
          systemKillSwitchPath: systemKillSwitchFile ?? null,
          ownerKeyConfigured: Boolean(ownerKeyFile),
          ownerAuthTokenConfigured: Boolean(ownerAuthTokenFile),
          leasesIntegrity: policy.verifyLeasesIntegrity(),
          policyMode: policy.mode,
          killSwitchActive: policy.isKilled(),
          activeLeases: policy.listActiveLeases(),
          securityWarnings,
          target: target.id,
          health,
          screenSharingError,
          keychain: kc,
          filevault: fv,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (cmd === "screenshot") {
    enforcePolicy("observe", "screenshot");
    const cap = await captureScreenshot(exec, flags.get("sck") === "true");
    const outPath = flags.get("out") ?? `./t3nokvm-${target.id}.png`;
    writeFileSync(outPath, Buffer.from(cap.pngBase64, "base64"));
    stdout(
      `Saved ${cap.width}x${cap.height} screenshot (${cap.byteLength} bytes via ${cap.backendUsed}) to ${outPath}`,
    );
    return;
  }

  if (cmd === "click") {
    const x = Number(flags.get("x"));
    const y = Number(flags.get("y"));
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new Error("Invalid or missing --x/--y coordinates for click.");
    }
    const { protectedActive } = await enforceInputPolicy("click", { x, y });
    const res = await performClick(exec, {
      x,
      y,
      button: flags.get("button") === "right" ? "right" : flags.get("button") === "middle" ? "middle" : "left",
      clickCount: Number.parseInt(flags.get("count") ?? "1", 10),
      isProtectedContext: protectedActive,
    });
    stdout(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === "drag") {
    const [fromX, fromY, toX, toY] = ["x", "y", "to-x", "to-y"].map((name) =>
      Number.parseFloat(flags.get(name) ?? ""),
    ) as [number, number, number, number];
    if (![fromX, fromY, toX, toY].every(Number.isFinite)) {
      throw new Error("Invalid or missing --x/--y/--to-x/--to-y coordinates for drag.");
    }
    const duration = flags.get("duration");
    const drag = { fromX, fromY, toX, toY, ...(duration ? { durationMs: Number(duration) } : {}) };
    await enforceInputPolicy("drag", drag);
    stdout(JSON.stringify(await performDrag(exec, drag), null, 2));
    return;
  }

  if (cmd === "type") {
    const text = flags.get("text") ?? (positional.length > 0 ? positional.join(" ") : undefined);
    if (text === undefined) {
      throw new Error("Missing --text value for type.");
    }
    const pressEnter = flags.get("press-enter") === "true" || flags.get("enter") === "true";
    const { protectedActive } = await enforceInputPolicy("type", { length: text.length, pressEnter });
    const res = await performTypeText(exec, {
      text,
      pressEnter,
      isProtectedContext: protectedActive,
    });
    stdout(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === "key") {
    const shortcut = flags.get("shortcut") ?? positional[0];
    if (!shortcut) {
      throw new Error("Missing --shortcut value for key.");
    }
    const { protectedActive } = await enforceInputPolicy("key", { shortcut });
    const res = await performKeyShortcut(exec, {
      shortcut,
      isProtectedContext: protectedActive,
    });
    stdout(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === "unlock") {
    enforcePolicy("unlock-session", "unlock");
    const res = await performBrokeredUnlock(exec, {
      wakeDisplay: flags.get("wake") !== "false",
    });
    audit.recordPromptRequester("t3nokvm-cli", target.id, res.requestedBy);
    stdout(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === "app-login") {
    const action = positional[0] ?? "list";
    if (action === "list") {
      const names = Object.keys(target.appLogins);
      stdout(names.length > 0 ? names.join("\n") : `No app logins saved for ${target.id}.`);
      return;
    }
    const name = AppLoginNameSchema.safeParse(flags.get("name")).data;
    if (!name) {
      throw new Error("Missing or invalid --name. Use letters, digits, dots, dashes and underscores.");
    }
    if (action === "fill") {
      enforcePolicy("app-login", "app-login", { name });
      const res = await performAppLogin(exec, { name, submit: flags.get("submit") !== "false" });
      stdout(JSON.stringify(res, null, 2));
      return;
    }
    const { [name]: _replaced, ...others } = target.appLogins;
    if (action === "remove") {
      config.targets[target.id] = { ...target, appLogins: others };
      saveConfig(config);
      stdout(`Removed app login "${name}" from ${target.id}. The saved password itself was not deleted.`);
      return;
    }
    if (action !== "add") {
      throw new Error(`Unknown app-login action "${action}". Use add, fill, list or remove.`);
    }
    const appPath = flags.get("app");
    if (!appPath) {
      throw new Error("Missing --app. Pass the path of the app on the Mac, such as /Applications/Example.app.");
    }
    authorizeOwner(config, target.id, "app-login add", `Save an app login "${name}" for ${appPath} on ${target.id}`);
    const requirement = await readAppRequirement(exec, appPath);
    const passwordRef = secretRefFromFlags(
      flags,
      { platform, account: `${target.id}.${name}`, fileName: `${target.id}.${name}.secret` },
      stderr,
    );
    config.targets[target.id] = { ...target, appLogins: { ...others, [name]: { requirement, passwordRef } } };
    saveConfig(config);
    stdout(`Saved app login "${name}" for ${appPath} on ${target.id}. It is only typed into an app that matches:\n  ${requirement}`);
    stdout(describeSecretRef(passwordRef, `${name} password`, platform));
    return;
  }

  if (cmd === "keychain") {
    const statusOnly = flags.get("status") === "true" || positional[0] === "status";
    if (statusOnly) {
      enforcePolicy("observe", "keychain_status");
      const status = await getKeychainStatus(exec);
      stdout(JSON.stringify(status, null, 2));
      return;
    }
    enforcePolicy("keychain", "keychain_unlock");
    const unlocked = await unlockKeychain(exec);
    const hardened = flags.get("harden") === "true"
      ? await hardenHeadlessKeychain(exec, {
          configurePartitionList: flags.get("partition-list") === "true",
        })
      : null;
    stdout(JSON.stringify({ unlocked, hardened }, null, 2));
    return;
  }

  if (cmd === "virtual-display") {
    const actionRaw =
      positional[0] ??
      flags.get("action") ??
      (flags.get("stop") === "true" ? "stop" : flags.get("status") === "true" ? "status" : "start");
    if (actionRaw !== "status" && actionRaw !== "start" && actionRaw !== "stop") {
      throw new Error(`Invalid virtual-display action "${actionRaw}". Use status, start, or stop.`);
    }
    const action = actionRaw;
    enforcePolicy(action === "status" ? "observe" : "virtual-display", `virtual-display_${action}`, {
      action,
    });
    const res = await manageVirtualDisplay(exec, action, {
      width: flags.has("width") ? Number(flags.get("width")) : undefined,
      height: flags.has("height") ? Number(flags.get("height")) : undefined,
      hiDpi: flags.get("hidpi") === "true",
    });
    stdout(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === "recover") {
    enforcePolicy("service-recovery", "recover", {
      restartScreenSharing: flags.get("screensharing") === "true",
      disableRestoreMachineState: flags.get("restore-state") === "true",
    });
    const res = await recoverMacServices(exec, {
      restartPboard: true,
      restartScreenSharing: flags.get("screensharing") === "true",
      disableRestoreMachineState: flags.get("restore-state") === "true",
      keepAwakeSeconds: flags.has("keep-awake")
        ? Number.parseInt(flags.get("keep-awake")!, 10)
        : undefined,
    });
    stdout(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === "wol") {
    const mac = flags.get("mac") ?? target.macAddress;
    if (!mac) {
      throw new Error(`No MAC address provided (--mac) or configured on target "${target.id}".`);
    }
    enforcePolicy("service-recovery", "wol", {
      macAddress: mac,
      broadcastAddress: flags.get("broadcast") ?? target.wolBroadcastAddress,
    });
    const res = await sendWakeOnLan({
      macAddress: mac,
      broadcastAddress: flags.get("broadcast") ?? target.wolBroadcastAddress,
    });
    stdout(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === "power") {
    enforcePolicy("observe", "power");
    const res = await inspectMacPowerCapabilities(exec);
    stdout(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === "unlock-filevault" || cmd === "filevault") {
    enforcePolicy("filevault", cmd);
    const res = await unlockPrebootFileVaultOverSsh(target);
    stdout(JSON.stringify(res, null, 2));
    if (res.state === "failed" || res.state === "unreachable") {
      process.exitCode = 1;
    }
    return;
  }

  if (cmd === "verify") {
    const outDir = flags.get("out") ?? `./verify-reports/${target.id}-${Date.now()}`;
    const scenarioIds = resolveVerificationScenarioIds(
      flags.has("scenarios") ? flags.get("scenarios")!.split(",").map((s) => s.trim()) : undefined,
    );
    const includeDestructive = flags.get("include-destructive") === "true";
    const verifyMeta = { includeDestructive, scenarioIds };
    for (const cap of requiredVerifyCapabilities(
      scenarioIds,
      includeDestructive,
      Boolean(target.loginPasswordRef),
    )) {
      enforcePolicy(cap, "verify", verifyMeta);
    }
    const { report, jsonPath, markdownPath } = await runMacVerificationSuite(exec, {
      outputDir: outDir,
      includeDestructive,
      scenarioIds,
    });
    stdout(`Verification report written to:\n- ${markdownPath}\n- ${jsonPath}\n`);
    for (const r of report.results) {
      stdout(`[${r.status.toUpperCase()}] ${r.id}: ${r.evidence}`);
    }
    return;
  }

  if (cmd === "test-permissions") {
    const app = flags.get("app") ?? positional[0];
    if (!app) {
      throw new Error("Missing --app. Pass the path of the app on the Mac, such as /Applications/Example.app.");
    }
    const waitSeconds = Number(flags.get("wait") ?? PERMISSION_TEST_WAIT_SECONDS);
    if (!(waitSeconds >= 1 && waitSeconds <= 300)) {
      throw new Error("Invalid --wait. Use 1 to 300 seconds.");
    }
    const baselinePath = flags.get("baseline");
    const baseline = baselinePath
      ? (JSON.parse(readFileSync(baselinePath, "utf8")) as PermissionTestReport)
      : undefined;
    enforcePolicy("protected-prompt", "test-permissions", { app });
    // One connection for the whole test, which looks at the screen and clicks dozens of times.
    const connections = new RfbPool({ isKilled: () => policy.isKilled() });
    const { report, markdownPath } = await runPermissionTest(new TargetExecutor(target, connections), {
      app,
      outputDir: flags.get("out") ?? `./permission-reports/${target.id}-${Date.now()}`,
      waitSeconds,
    }).finally(() => connections.closeAll());
    stdout(readFileSync(markdownPath, "utf8"));
    stdout(`Report and screenshots: ${dirname(markdownPath)}`);
    if (!report.passed) process.exitCode = 1;
    if (baseline) {
      const changes = comparePermissionReports(baseline, report);
      stdout(`Changes since macOS ${baseline.macosVersion} (${baseline.generatedAt.slice(0, 10)}): ${changes.length || "none"}`);
      for (const change of changes) stdout(`- ${change}`);
      if (changes.length > 0) process.exitCode = 1;
    }
    return;
  }

  stderr(`Unknown command: ${cmd}`);
  stdout(formatHelp());
  process.exitCode = 1;
}

function isMainEntryPoint(): boolean {
  if (!process.argv[1]) return false;
  try {
    const entry = existsSync(process.argv[1])
      ? realpathSync(process.argv[1])
      : resolve(process.argv[1]);
    const self = realpathSync(fileURLToPath(import.meta.url));
    return entry === self;
  } catch {
    return resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isMainEntryPoint()) {
  runCli(process.argv.slice(2)).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
